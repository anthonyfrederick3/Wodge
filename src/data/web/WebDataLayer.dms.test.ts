import { describe, it, expect, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { EventByType } from "@chat/contracts/events";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

function roomFake(roomId: string, membership = "join", dmInviter?: string): Room {
  return {
    roomId,
    name: roomId,
    getJoinedMemberCount: () => 2,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    getAvatarUrl: () => null,
    getMyMembership: () => membership,
    getDMInviter: () => dmInviter,
  } as unknown as Room;
}

function directAccountData(map: Record<string, string[]>) {
  return (type: string) => (type === "m.direct" ? { getContent: () => map } : undefined);
}

describe("WebDataLayer.listDms", () => {
  it("returns only rooms recorded in m.direct", async () => {
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRooms: () => [roomFake("!dm:agency.gov"), roomFake("!normal:agency.gov")],
      getAccountData: directAccountData({ "@bob:agency.gov": ["!dm:agency.gov"] }),
    });
    const dms = await layer.listDms();
    expect(dms.map((r) => r.id)).toEqual(["!dm:agency.gov"]);
    expect(dms[0]?.isDm).toBe(true);
  });
});

describe("WebDataLayer.createDm", () => {
  it("creates a direct room, records it in m.direct, returns isDm, and emits room.updated", async () => {
    const direct: Record<string, string[]> = {};
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!newdm:agency.gov" });
    const setAccountData = vi
      .fn()
      .mockImplementation((_t: string, content: Record<string, string[]>) => {
        Object.assign(direct, content);
        return Promise.resolve({});
      });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getAccountData: directAccountData(direct),
      setAccountData,
      getRoom: () => null, // exercise the minimal-DTO fallback
      getRooms: () => [], // no joined room to reconcile against
    });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    const dto = await layer.createDm("@bob:agency.gov");

    expect(createRoom).toHaveBeenCalledWith({
      is_direct: true,
      invite: ["@bob:agency.gov"],
      preset: "trusted_private_chat",
    });
    expect(setAccountData).toHaveBeenCalledWith("m.direct", {
      "@bob:agency.gov": ["!newdm:agency.gov"],
    });
    expect(dto).toMatchObject({ id: "!newdm:agency.gov", isDm: true, name: "@bob:agency.gov" });
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe("!newdm:agency.gov");
  });

  it("appends to an existing m.direct entry for the same user", async () => {
    const direct: Record<string, string[]> = { "@bob:agency.gov": ["!old:agency.gov"] };
    const setAccountData = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom: vi.fn().mockResolvedValue({ room_id: "!new:agency.gov" }),
      getAccountData: directAccountData(direct),
      setAccountData,
      getRoom: () => null,
      getRooms: () => [],
    });
    await layer.createDm("@bob:agency.gov");
    expect(setAccountData).toHaveBeenCalledWith("m.direct", {
      "@bob:agency.gov": ["!old:agency.gov", "!new:agency.gov"],
    });
  });

  it("qualifies a bare localpart with the home domain", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!x:agency.gov" });
    const setAccountData = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId, // @me:agency.gov → domain agency.gov
      createRoom,
      getAccountData: directAccountData({}),
      setAccountData,
      getRoom: () => null,
      getRooms: () => [],
    });
    await layer.createDm("bob");
    expect(createRoom).toHaveBeenCalledWith({
      is_direct: true,
      invite: ["@bob:agency.gov"],
      preset: "trusted_private_chat",
    });
    expect(setAccountData).toHaveBeenCalledWith("m.direct", {
      "@bob:agency.gov": ["!x:agency.gov"],
    });
  });

  it("reuses an existing joined DM instead of creating a new room", async () => {
    const existing = roomFake("!existing:agency.gov");
    const createRoom = vi.fn();
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getAccountData: directAccountData({ "@bob:agency.gov": ["!existing:agency.gov"] }),
      getRoom: (id: string) => (id === "!existing:agency.gov" ? existing : null),
      createRoom,
    });
    const dto = await layer.createDm("@bob:agency.gov");
    expect(createRoom).not.toHaveBeenCalled();
    expect(dto.id).toBe("!existing:agency.gov");
    expect(dto.isDm).toBe(true);
  });

  it("does not reuse a left DM in m.direct; creates a fresh room instead", async () => {
    // The SDK store still holds the left room, so getRoom() returns it — but it
    // must NOT be reused (we'd land in a room we can't post in).
    const left = roomFake("!left:agency.gov", "leave");
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!fresh:agency.gov" });
    const setAccountData = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getAccountData: directAccountData({ "@bob:agency.gov": ["!left:agency.gov"] }),
      getRoom: (id: string) => (id === "!left:agency.gov" ? left : null),
      getRooms: () => [left], // store still holds it, but it's not joined
      createRoom,
      setAccountData,
    });
    const dto = await layer.createDm("@bob:agency.gov");
    expect(createRoom).toHaveBeenCalled();
    expect(dto.id).toBe("!fresh:agency.gov");
    expect(dto.isDm).toBe(true);
  });

  it("reuses a joined DM not recorded in m.direct by matching the inviter (no duplicate)", async () => {
    // The user joined this DM (admin invited them) but m.direct never recorded
    // it — e.g. the write failed after auto-accept. createDm must reconcile via
    // the DM inviter rather than creating a duplicate.
    const joined = roomFake("!joined:agency.gov", "join", "@bob:agency.gov");
    const createRoom = vi.fn();
    const setAccountData = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getAccountData: directAccountData({}), // empty m.direct
      getRoom: () => null,
      getRooms: () => [joined],
      createRoom,
      setAccountData,
    });
    const dto = await layer.createDm("@bob:agency.gov");
    expect(createRoom).not.toHaveBeenCalled();
    expect(dto.id).toBe("!joined:agency.gov");
    expect(dto.isDm).toBe(true);
    // It heals m.direct so the DM is recorded going forward.
    expect(setAccountData).toHaveBeenCalledWith("m.direct", {
      "@bob:agency.gov": ["!joined:agency.gov"],
    });
  });

  it("translates a createRoom failure into a clean DataLayerError (no raw SDK string)", async () => {
    const createRoom = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] You can't invite this user (http://hs/_matrix/…)"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getAccountData: directAccountData({}),
      getRoom: () => null,
      getRooms: () => [],
      createRoom,
      setAccountData: vi.fn().mockResolvedValue({}),
    });
    await expect(layer.createDm("@bob:agency.gov")).rejects.toMatchObject({
      code: "Forbidden",
      message: "You don't have permission to start this DM.",
    });
  });

  it("still returns the DM when the m.direct write fails (best-effort bookkeeping)", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!newdm:agency.gov" });
    const setAccountData = vi.fn().mockRejectedValue(new Error("offline"));
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getAccountData: directAccountData({}),
      getRoom: () => null,
      getRooms: () => [],
      createRoom,
      setAccountData,
    });
    const dto = await layer.createDm("@bob:agency.gov");
    // The room was created, so don't fail the whole op over the bookkeeping write.
    expect(dto).toMatchObject({ id: "!newdm:agency.gov", isDm: true });
  });

  it("rejects empty userId with InvalidInput", async () => {
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, createRoom: vi.fn() });
    await expect(layer.createDm("")).rejects.toMatchObject({ code: "InvalidInput" });
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.createDm("@bob:agency.gov")).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });
});
