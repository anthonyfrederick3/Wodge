import { describe, it, expect, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "../errors";
import { spaceRoomFake } from "../../test-utils/sdk-room-fakes";
import { WebDataLayer } from "./WebDataLayer";
import { AuditRecorder, verifyAuditChain } from "./audit-recorder";
import { at } from "../../test-utils/at";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const ROOM = "!r:agency.gov";

interface Internal {
  client: MatrixClient | null;
  session: SessionDTO | null;
  auditRecorder: AuditRecorder | null;
}

function loggedInLayer(client: object): WebDataLayer {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as Internal;
  internal.client = sdk;
  internal.session = SESSION;
  internal.auditRecorder = new AuditRecorder(
    { userId: SESSION.userId, deviceId: SESSION.deviceId },
    "sess-1",
  );
  return layer;
}

function clientWithRoom(extra: Record<string, unknown> = {}) {
  // Full enough for roomToDto (inviteUser / updateRoom emit it on success).
  const room = {
    roomId: ROOM,
    name: "Room",
    getJoinedMemberCount: () => 1,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    getAvatarUrl: () => null,
    getMxcAvatarUrl: () => undefined,
  };
  return {
    getUserId: () => SESSION.userId,
    baseUrl: "https://chat.agency.gov",
    getRoom: (id: string) => (id === ROOM ? room : null),
    ...extra,
  };
}

describe("WebDataLayer audit", () => {
  it("records a ban_member entry retrievable via getAuditLog", async () => {
    const layer = loggedInLayer(clientWithRoom({ ban: vi.fn().mockResolvedValue({}) }));
    await layer.banMember(ROOM, "@bob:agency.gov", "abuse");

    const page = await layer.getAuditLog(ROOM, null, 50);
    expect(page.items).toHaveLength(1);
    const entry = at(page.items, 0);
    expect(entry.action).toBe("ban_member");
    expect(entry.target).toEqual({ roomId: ROOM, userId: "@bob:agency.gov" });
    expect(entry.context).toEqual({ reason: "abuse" });
    expect(entry.actor).toEqual({ userId: SESSION.userId, deviceId: SESSION.deviceId });
    expect(entry.result).toBe("success");
    expect(entry.prevHash).toBe("sha256:0"); // genesis entry
  });

  it("emits audit.emitted when an action is recorded", async () => {
    const layer = loggedInLayer(clientWithRoom({ kick: vi.fn().mockResolvedValue({}) }));
    const received: EventByType<"audit.emitted">[] = [];
    layer.subscribe("audit.emitted", (e) => received.push(e));

    await layer.kickMember(ROOM, "@bob:agency.gov", null);

    expect(received).toHaveLength(1);
    expect(received[0]?.entry.action).toBe("kick_member");
  });

  it("filters by roomId and returns newest-first", async () => {
    const layer = loggedInLayer(
      clientWithRoom({
        ban: vi.fn().mockResolvedValue({}),
        unban: vi.fn().mockResolvedValue({}),
      }),
    );
    await layer.banMember(ROOM, "@a:agency.gov", null);
    await layer.unbanMember(ROOM, "@a:agency.gov");

    const page = await layer.getAuditLog(ROOM, null, 50);
    expect(page.items.map((e) => e.action)).toEqual(["unban_member", "ban_member"]);
    // A different room sees none of these.
    expect((await layer.getAuditLog("!other:agency.gov", null, 50)).items).toHaveLength(0);
  });

  it("records a denied entry when an action is forbidden, and still rejects", async () => {
    const ban = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] M_FORBIDDEN: nope"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer(clientWithRoom({ ban }));

    await expect(layer.banMember(ROOM, "@bob:agency.gov", null)).rejects.toMatchObject({
      code: "Forbidden",
    });
    const page = await layer.getAuditLog(ROOM, null, 50);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.action).toBe("ban_member");
    expect(page.items[0]?.result).toBe("denied");
  });

  it("records a failed entry for a non-policy error", async () => {
    const unban = vi.fn().mockRejectedValue(new Error("network down"));
    const layer = loggedInLayer(clientWithRoom({ unban }));

    await expect(layer.unbanMember(ROOM, "@bob:agency.gov")).rejects.toBeDefined();
    const page = await layer.getAuditLog(ROOM, null, 50);
    expect(page.items[0]?.result).toBe("failed");
  });

  it("records invite_member with the qualified target", async () => {
    const layer = loggedInLayer(clientWithRoom({ invite: vi.fn().mockResolvedValue({}) }));
    await layer.inviteUser(ROOM, "@bob:agency.gov");
    const page = await layer.getAuditLog(ROOM, null, 50);
    expect(page.items[0]?.action).toBe("invite_member");
    expect(page.items[0]?.target).toEqual({ roomId: ROOM, userId: "@bob:agency.gov" });
  });

  it("records room_setting_changed with the changed field names", async () => {
    const layer = loggedInLayer(clientWithRoom({ setRoomName: vi.fn().mockResolvedValue({}) }));
    await layer.updateRoom(ROOM, { name: "Renamed" });
    const page = await layer.getAuditLog(ROOM, null, 50);
    expect(page.items[0]?.action).toBe("room_setting_changed");
    expect(page.items[0]?.context).toEqual({ fields: ["name"] });
  });

  it("records room_created (success) with the new room id as target", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!new:agency.gov" });
    const layer = loggedInLayer(clientWithRoom({ createRoom }));
    await layer.createRoom({ name: "New Room", visibility: "private", invite: [] });

    const page = await layer.getAuditLog(null, null, 50);
    expect(page.items[0]?.action).toBe("room_created");
    expect(page.items[0]?.result).toBe("success");
    expect(page.items[0]?.target).toEqual({ roomId: "!new:agency.gov" });
  });

  it("records a denied room_created when creation is forbidden, and still rejects", async () => {
    const createRoom = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] M_FORBIDDEN: nope"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer(clientWithRoom({ createRoom }));

    await expect(
      layer.createRoom({ name: "New Room", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    const page = await layer.getAuditLog(null, null, 50);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.action).toBe("room_created");
    expect(page.items[0]?.result).toBe("denied");
  });

  it("audits the space, its landing channel, and the child link on space create", async () => {
    // createMatrixRoom runs twice: first the space, then its default channel.
    const createRoom = vi
      .fn()
      .mockResolvedValueOnce({ room_id: "!space:agency.gov" })
      .mockResolvedValueOnce({ room_id: "!landing:agency.gov" });
    const layer = loggedInLayer(
      clientWithRoom({ createRoom, sendStateEvent: vi.fn().mockResolvedValue({}) }),
    );
    await layer.createSpace({ name: "New Space", visibility: "private", invite: [] });

    const items = (await layer.getAuditLog(null, null, 50)).items;
    // The space itself: room_created targeting the space id.
    const space = items.find((e) => e.action === "room_created" && e.target?.roomId === undefined);
    expect(space?.result).toBe("success");
    expect(space?.target).toEqual({ spaceId: "!space:agency.gov" });
    // The landing channel is a real room creation, tied to its parent space.
    const channel = items.find(
      (e) => e.action === "room_created" && e.target?.roomId !== undefined,
    );
    expect(channel?.result).toBe("success");
    expect(channel?.target).toEqual({ roomId: "!landing:agency.gov" });
    expect(channel?.context).toEqual({ spaceId: "!space:agency.gov", role: "landing_channel" });
    // The child link.
    const added = items.find((e) => e.action === "space_room_added");
    expect(added?.target).toEqual({ spaceId: "!space:agency.gov", roomId: "!landing:agency.gov" });
  });

  it("does not audit the landing channel when its creation fails (best-effort)", async () => {
    // The space create succeeds; the landing-channel create then fails and is
    // swallowed — only the space is audited, no orphan channel entry.
    const createRoom = vi
      .fn()
      .mockResolvedValueOnce({ room_id: "!space:agency.gov" })
      .mockRejectedValueOnce(new Error("channel boom"));
    const layer = loggedInLayer(clientWithRoom({ createRoom }));
    await layer.createSpace({ name: "New Space", visibility: "private", invite: [] });

    const items = (await layer.getAuditLog(null, null, 50)).items;
    expect(items).toHaveLength(1);
    expect(items[0]?.action).toBe("room_created");
    expect(items[0]?.target).toEqual({ spaceId: "!space:agency.gov" });
  });

  it("records a denied room_created when space creation is forbidden, and still rejects", async () => {
    const createRoom = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] M_FORBIDDEN: nope"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer(clientWithRoom({ createRoom }));

    await expect(
      layer.createSpace({ name: "New Space", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "Forbidden" });
    const page = await layer.getAuditLog(null, null, 50);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.result).toBe("denied");
  });

  it("does not audit a blank-name create (InvalidInput is not denied/failed)", async () => {
    const createRoom = vi.fn();
    const layer = loggedInLayer(clientWithRoom({ createRoom }));
    await expect(
      layer.createRoom({ name: "   ", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "InvalidInput" });
    // Validation rejects before the server is touched, so nothing is audited.
    expect(createRoom).not.toHaveBeenCalled();
    expect((await layer.getAuditLog(null, null, 50)).items).toHaveLength(0);
  });

  it("does not audit a blank-name space create", async () => {
    const createRoom = vi.fn();
    const layer = loggedInLayer(clientWithRoom({ createRoom }));
    await expect(
      layer.createSpace({ name: "", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "InvalidInput" });
    expect(createRoom).not.toHaveBeenCalled();
    expect((await layer.getAuditLog(null, null, 50)).items).toHaveLength(0);
  });

  it("records space_room_added when a room is added to a space", async () => {
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => spaceRoomFake("!space:agency.gov", "Space"),
      sendStateEvent,
    });
    await layer.addRoomToSpace("!space:agency.gov", "!room:agency.gov", true);

    const entry = at((await layer.getAuditLog(null, null, 50)).items, 0);
    expect(entry.action).toBe("space_room_added");
    expect(entry.result).toBe("success");
    expect(entry.target).toEqual({ spaceId: "!space:agency.gov", roomId: "!room:agency.gov" });
    expect(entry.context).toEqual({ suggested: true });
  });

  it("records a denied space_room_added when adding is forbidden, and still rejects", async () => {
    const sendStateEvent = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] M_FORBIDDEN"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => spaceRoomFake("!space:agency.gov", "Space"),
      sendStateEvent,
    });
    await expect(
      layer.addRoomToSpace("!space:agency.gov", "!room:agency.gov", false),
    ).rejects.toMatchObject({ code: "Forbidden" });
    expect((await layer.getAuditLog(null, null, 50)).items[0]?.result).toBe("denied");
  });

  it("records space_room_removed when a room is removed from a space", async () => {
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => spaceRoomFake("!space:agency.gov", "Space"),
      sendStateEvent,
    });
    await layer.removeRoomFromSpace("!space:agency.gov", "!room:agency.gov");

    const entry = at((await layer.getAuditLog(null, null, 50)).items, 0);
    expect(entry.action).toBe("space_room_removed");
    expect(entry.result).toBe("success");
    expect(entry.target).toEqual({ spaceId: "!space:agency.gov", roomId: "!room:agency.gov" });
  });

  it("records join_room with the joined room id as target", async () => {
    const joined = {
      roomId: "!joined:agency.gov",
      name: "Joined",
      getJoinedMemberCount: () => 2,
      isSpaceRoom: () => false,
      getLastActiveTimestamp: () => 1,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
    };
    const layer = loggedInLayer(clientWithRoom({ joinRoom: vi.fn().mockResolvedValue(joined) }));
    await layer.joinRoom("#general:agency.gov");

    const entry = at((await layer.getAuditLog(null, null, 50)).items, 0);
    expect(entry.action).toBe("join_room");
    expect(entry.result).toBe("success");
    // The canonical room id, not the requested alias.
    expect(entry.target).toEqual({ roomId: "!joined:agency.gov" });
    expect(entry.context).toEqual({ requested: "#general:agency.gov" });
  });

  it("records a denied join_room when joining is forbidden, and still rejects", async () => {
    const joinRoom = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] M_FORBIDDEN"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer(clientWithRoom({ joinRoom }));
    await expect(layer.joinRoom("#secret:agency.gov")).rejects.toMatchObject({ code: "Forbidden" });

    const entry = at((await layer.getAuditLog(null, null, 50)).items, 0);
    expect(entry.action).toBe("join_room");
    expect(entry.result).toBe("denied");
    expect(entry.context).toEqual({ requested: "#secret:agency.gov" });
  });

  it("records leave_room on a successful leave", async () => {
    const layer = loggedInLayer(clientWithRoom({ leave: vi.fn().mockResolvedValue({}) }));
    await layer.leaveRoom(ROOM);

    const entry = at((await layer.getAuditLog(null, null, 50)).items, 0);
    expect(entry.action).toBe("leave_room");
    expect(entry.result).toBe("success");
    expect(entry.target).toEqual({ roomId: ROOM });
  });

  it("records a denied leave_room when leaving is forbidden, and still rejects", async () => {
    const leave = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] M_FORBIDDEN"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer(clientWithRoom({ leave }));
    await expect(layer.leaveRoom(ROOM)).rejects.toMatchObject({ code: "Forbidden" });
    expect((await layer.getAuditLog(null, null, 50)).items[0]?.result).toBe("denied");
  });

  it("does not audit a no-op leave (not in the room)", async () => {
    const leave = vi.fn();
    const layer = loggedInLayer(clientWithRoom({ leave }));
    await layer.leaveRoom("!notjoined:agency.gov");

    expect(leave).not.toHaveBeenCalled();
    expect((await layer.getAuditLog(null, null, 50)).items).toHaveLength(0);
  });

  it("records leave_room success when a 404 self-heals (declining a dead invite)", async () => {
    const leave = vi.fn().mockRejectedValue(
      Object.assign(new Error("[404] M_NOT_FOUND"), {
        httpStatus: 404,
        errcode: "M_NOT_FOUND",
      }),
    );
    const forget = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer(clientWithRoom({ leave, forget }));
    await layer.leaveRoom(ROOM);

    const entry = at((await layer.getAuditLog(null, null, 50)).items, 0);
    expect(entry.action).toBe("leave_room");
    expect(entry.result).toBe("success");
  });

  it("getAuditLog rejects with NotAuthenticated when not signed in", async () => {
    const sdk = clientWithRoom() as unknown as MatrixClient;
    const layer = new WebDataLayer({ createClient: () => sdk });
    (layer as unknown as Internal).client = sdk; // client set, but no session/recorder
    await expect(layer.getAuditLog(null, null, 50)).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
    );
  });
});

describe("verifyAuditChain", () => {
  /** Record three entries and return them newest-first (as getAuditLog does). */
  async function seed() {
    const rec = new AuditRecorder({ userId: "@a:hs", deviceId: "D" }, "sess");
    await rec.record({ action: "ban_member", result: "success", target: { roomId: "!r:hs" } });
    await rec.record({ action: "kick_member", result: "success", target: { roomId: "!r:hs" } });
    await rec.record({
      action: "power_level_changed",
      result: "denied",
      target: { roomId: "!r:hs" },
    });
    return rec.list(null, null, 50).items;
  }

  it("accepts an untampered chain", async () => {
    expect(await verifyAuditChain(await seed())).toBe(true);
  });

  it("rejects a tampered entry body (its hash no longer matches the next prevHash)", async () => {
    const items = await seed();
    // Flip the oldest entry's result; the next entry's prevHash was computed over
    // the original bytes, so the recomputed hash won't match.
    const tampered = items.map((e, i) =>
      i === items.length - 1 ? { ...e, result: "failed" as const } : e,
    );
    expect(await verifyAuditChain(tampered)).toBe(false);
  });

  it("rejects a forged prevHash", async () => {
    const items = await seed();
    const tampered = items.map((e, i) => (i === 0 ? { ...e, prevHash: "sha256:forged" } : e));
    expect(await verifyAuditChain(tampered)).toBe(false);
  });

  it("treats empty and single-entry slices as valid", async () => {
    expect(await verifyAuditChain([])).toBe(true);
    const one = (await seed()).slice(0, 1);
    expect(await verifyAuditChain(one)).toBe(true);
  });
});

describe("WebDataLayer server-admin audit (M8; review A1/A3)", () => {
  /** A logged-in server-admin layer whose /_synapse/admin surface is stubbed. */
  function adminLayer(handler: (method: string, path: string, body?: unknown) => Promise<unknown>) {
    return loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => null,
      http: {
        authedRequest: (method: string, path: string, _q: unknown, body: unknown) =>
          handler(method, path, body),
      },
    });
  }

  it("records user_deactivated on a successful deactivation", async () => {
    const layer = adminLayer(() => Promise.resolve({}));
    await layer.deactivateUser("@target:agency.gov");
    const page = await layer.getAuditLog(null, null, 50);
    const entry = page.items.find((e) => e.action === "user_deactivated");
    expect(entry?.result).toBe("success");
    expect(entry?.target).toEqual({ userId: "@target:agency.gov" });
    // Never any password material anywhere in the log.
    expect(JSON.stringify(page.items)).not.toContain("password");
  });

  it("records user_password_reset with no password material", async () => {
    const layer = adminLayer(() => Promise.resolve({}));
    await layer.resetUserPassword("@target:agency.gov", "s3cret-Pa55");
    const page = await layer.getAuditLog(null, null, 50);
    expect(
      page.items.some((e) => e.action === "user_password_reset" && e.result === "success"),
    ).toBe(true);
    expect(JSON.stringify(page.items)).not.toContain("s3cret-Pa55");
  });

  it("records room_destroyed on a successful destroy", async () => {
    const layer = adminLayer(() => Promise.resolve({}));
    await layer.destroyRoom("!doomed:agency.gov");
    const page = await layer.getAuditLog(null, null, 50);
    const entry = page.items.find((e) => e.action === "room_destroyed");
    expect(entry).toMatchObject({ result: "success", target: { roomId: "!doomed:agency.gov" } });
  });

  it("records user_created on a successful create (existence-probed)", async () => {
    const notFound = Object.assign(new Error("[404]"), { httpStatus: 404, errcode: "M_NOT_FOUND" });
    const layer = adminLayer((method, path) => {
      if (method === "GET" && path.startsWith("/v2/users/")) return Promise.reject(notFound);
      return Promise.resolve({});
    });
    await layer.createUser("newbie", "n3w-Pa55word");
    const page = await layer.getAuditLog(null, null, 50);
    expect(page.items.some((e) => e.action === "user_created" && e.result === "success")).toBe(
      true,
    );
  });

  it("records a denied entry when the homeserver forbids the action", async () => {
    const forbidden = Object.assign(new Error("[403]"), {
      httpStatus: 403,
      errcode: "M_FORBIDDEN",
    });
    const layer = adminLayer(() => Promise.reject(forbidden));
    await expect(layer.deactivateUser("@target:agency.gov")).rejects.toMatchObject({
      code: "Forbidden",
    });
    const page = await layer.getAuditLog(null, null, 50);
    expect(page.items.some((e) => e.action === "user_deactivated" && e.result === "denied")).toBe(
      true,
    );
  });

  it("attributes an audited action to the session that started it, not a successor (A3)", async () => {
    // A moderation action whose server call resolves after a re-login must not
    // land in the NEW session's audit log.
    const layer = loggedInLayer(
      clientWithRoom({
        ban: vi.fn().mockImplementation(() => {
          // Simulate a re-login mid-action: swap in a fresh recorder.
          (layer as unknown as Internal).auditRecorder = new AuditRecorder(
            { userId: "@someone-else:agency.gov", deviceId: "DEV2" },
            "sess-2",
          );
          return Promise.resolve({});
        }),
      }),
    );
    await layer.banMember(ROOM, "@bob:agency.gov", null);
    // getAuditLog reads the CURRENT (successor) recorder — it must be empty.
    const page = await layer.getAuditLog(null, null, 50);
    expect(page.items).toHaveLength(0);
  });
});
