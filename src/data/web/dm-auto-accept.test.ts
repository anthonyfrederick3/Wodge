import { describe, it, expect, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { acceptDmInvite, wireDmAutoAccept } from "./dm-auto-accept";

/** A fake Room with just the membership APIs the auto-accept reads. */
function fakeRoom(opts: { roomId: string; membership: string; dmInviter?: string }): Room {
  return {
    roomId: opts.roomId,
    getMyMembership: () => opts.membership,
    getDMInviter: () => opts.dmInviter,
  } as unknown as Room;
}

/** A fake client with a mutable m.direct account-data store. */
function fakeClient(over: Partial<Record<string, unknown>> = {}) {
  let direct: Record<string, string[]> = {};
  const joinRoom = vi.fn().mockResolvedValue(undefined);
  const setAccountData = vi.fn((_type: string, content: Record<string, string[]>) => {
    direct = content;
    return Promise.resolve(undefined);
  });
  const getAccountData = vi.fn(() => ({ getContent: () => direct }));
  const leave = vi.fn().mockResolvedValue(undefined);
  const forget = vi.fn().mockResolvedValue(undefined);
  const client = {
    getRooms: () => [],
    on: vi.fn(),
    off: vi.fn(),
    joinRoom,
    leave,
    forget,
    getAccountData,
    setAccountData,
    ...over,
  };
  return {
    client: client as unknown as MatrixClient,
    joinRoom,
    leave,
    forget,
    setAccountData,
    seedDirect: (d: Record<string, string[]>) => {
      direct = d;
    },
  };
}

describe("acceptDmInvite", () => {
  it("joins a DM invite and records the room in m.direct", async () => {
    const { client, joinRoom, setAccountData } = fakeClient();
    await acceptDmInvite(
      client,
      fakeRoom({ roomId: "!r:hs", membership: "invite", dmInviter: "@admin:hs" }),
    );
    expect(joinRoom).toHaveBeenCalledWith("!r:hs");
    expect(setAccountData).toHaveBeenCalledWith("m.direct", { "@admin:hs": ["!r:hs"] });
  });

  it("ignores a plain (non-DM) room invite", async () => {
    const { client, joinRoom, setAccountData } = fakeClient();
    await acceptDmInvite(client, fakeRoom({ roomId: "!r:hs", membership: "invite" }));
    expect(joinRoom).not.toHaveBeenCalled();
    expect(setAccountData).not.toHaveBeenCalled();
  });

  it("ignores a room we're already joined to", async () => {
    const { client, joinRoom } = fakeClient();
    await acceptDmInvite(
      client,
      fakeRoom({ roomId: "!r:hs", membership: "join", dmInviter: "@admin:hs" }),
    );
    expect(joinRoom).not.toHaveBeenCalled();
  });

  it("appends to an existing m.direct entry without dropping prior rooms", async () => {
    const { client, setAccountData, seedDirect } = fakeClient();
    seedDirect({ "@admin:hs": ["!old:hs"] });
    await acceptDmInvite(
      client,
      fakeRoom({ roomId: "!new:hs", membership: "invite", dmInviter: "@admin:hs" }),
    );
    expect(setAccountData).toHaveBeenCalledWith("m.direct", {
      "@admin:hs": ["!old:hs", "!new:hs"],
    });
  });

  it("does not rewrite m.direct when the room is already recorded", async () => {
    const { client, joinRoom, setAccountData, seedDirect } = fakeClient();
    seedDirect({ "@admin:hs": ["!r:hs"] });
    await acceptDmInvite(
      client,
      fakeRoom({ roomId: "!r:hs", membership: "invite", dmInviter: "@admin:hs" }),
    );
    expect(joinRoom).toHaveBeenCalledWith("!r:hs");
    expect(setAccountData).not.toHaveBeenCalled();
  });

  it("does not record m.direct when the join fails", async () => {
    const { client, setAccountData } = fakeClient({
      joinRoom: vi.fn().mockRejectedValue(new Error("offline")),
    });
    await acceptDmInvite(
      client,
      fakeRoom({ roomId: "!r:hs", membership: "invite", dmInviter: "@admin:hs" }),
    );
    expect(setAccountData).not.toHaveBeenCalled();
  });

  it("rejects and forgets a dead invite (M_NOT_FOUND) so it stops recurring", async () => {
    const { client, leave, forget } = fakeClient({
      joinRoom: vi.fn().mockRejectedValue({ errcode: "M_NOT_FOUND", httpStatus: 404 }),
    });
    await acceptDmInvite(
      client,
      fakeRoom({ roomId: "!dead:hs", membership: "invite", dmInviter: "@admin:hs" }),
    );
    expect(leave).toHaveBeenCalledWith("!dead:hs");
    expect(forget).toHaveBeenCalledWith("!dead:hs");
  });

  it("keeps the invite (no leave/forget) on a transient join error", async () => {
    const { client, leave, forget } = fakeClient({
      joinRoom: vi.fn().mockRejectedValue(new Error("offline")),
    });
    await acceptDmInvite(
      client,
      fakeRoom({ roomId: "!r:hs", membership: "invite", dmInviter: "@admin:hs" }),
    );
    expect(leave).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  it("swallows an m.direct write failure after a successful join (no rejection)", async () => {
    const { client, joinRoom } = fakeClient({
      setAccountData: vi.fn().mockRejectedValue(new Error("offline")),
    });
    // Joined successfully, but recording m.direct rejects — must not propagate
    // (the caller fire-and-forgets this).
    await expect(
      acceptDmInvite(
        client,
        fakeRoom({ roomId: "!r:hs", membership: "invite", dmInviter: "@admin:hs" }),
      ),
    ).resolves.toBeUndefined();
    expect(joinRoom).toHaveBeenCalledWith("!r:hs");
  });
});

describe("wireDmAutoAccept", () => {
  it("accepts DM invites already present at attach", async () => {
    const room = fakeRoom({ roomId: "!r:hs", membership: "invite", dmInviter: "@admin:hs" });
    const { client, joinRoom } = fakeClient({ getRooms: () => [room] });
    wireDmAutoAccept(client);
    // The handler is fire-and-forget; let the microtask settle.
    await Promise.resolve();
    expect(joinRoom).toHaveBeenCalledWith("!r:hs");
  });

  it("subscribes to ClientEvent.Room / RoomEvent.MyMembership and detaches them", () => {
    const on = vi.fn();
    const off = vi.fn();
    const { client } = fakeClient({ on, off });
    const detach = wireDmAutoAccept(client);
    expect(on).toHaveBeenCalledTimes(2);
    detach();
    expect(off).toHaveBeenCalledTimes(2);
  });

  it("attempts each invite at most once across repeated events", async () => {
    const room = fakeRoom({ roomId: "!r:hs", membership: "invite", dmInviter: "@admin:hs" });
    const handlers: ((r: Room) => void)[] = [];
    const on = vi.fn((_event: string, h: (r: Room) => void) => {
      handlers.push(h);
    });
    const { client, joinRoom } = fakeClient({ getRooms: () => [], on });
    wireDmAutoAccept(client);

    // Both listeners (Room + MyMembership) fire for the same invite, twice over.
    for (const h of handlers) h(room);
    for (const h of handlers) h(room);
    await Promise.resolve();

    expect(joinRoom).toHaveBeenCalledTimes(1);
  });
});
