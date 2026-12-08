import { describe, it, expect, vi } from "vitest";
import type { MatrixClient, Room, RoomMember } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { DataLayerEvent } from "@chat/contracts/events";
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

function member(userId: string, name: string, powerLevel: number): RoomMember {
  return {
    userId,
    name,
    rawDisplayName: name,
    powerLevel,
    getAvatarUrl: () => null,
    getMxcAvatarUrl: () => undefined,
  } as unknown as RoomMember;
}

function roomWith(members: RoomMember[], powerLevels?: object): Room {
  const state = {
    getStateEvents: (type: string) =>
      type === "m.room.power_levels" && powerLevels ? { getContent: () => powerLevels } : null,
  };
  return {
    roomId: "!r:agency.gov",
    getJoinedMembers: () => members,
    getLiveTimeline: () => ({ getState: () => state }),
  } as unknown as Room;
}

function clientWith(room: Room | null) {
  return {
    baseUrl: "https://hs.example",
    getUserId: () => SESSION.userId,
    getUser: () => null,
    getRoom: (id: string) => (id === room?.roomId ? room : null),
  };
}

describe("WebDataLayer.listMembers", () => {
  it("returns members sorted by power level then name", async () => {
    const room = roomWith([
      member("@bob:agency.gov", "Bob", 0),
      member("@alice:agency.gov", "Alice", 100),
    ]);
    const layer = loggedInLayer(clientWith(room));
    const page = await layer.listMembers("!r:agency.gov", null, 50);
    expect(page.items.map((m) => m.displayName)).toEqual(["Alice", "Bob"]);
    expect(page.nextCursor).toBeUndefined();
  });

  it("paginates via cursor", async () => {
    const room = roomWith([
      member("@a:agency.gov", "A", 100),
      member("@b:agency.gov", "B", 50),
      member("@c:agency.gov", "C", 0),
    ]);
    const layer = loggedInLayer(clientWith(room));
    const first = await layer.listMembers("!r:agency.gov", null, 2);
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeDefined();
    const second = await layer.listMembers("!r:agency.gov", first.nextCursor ?? null, 2);
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer(clientWith(null));
    await expect(layer.listMembers("!missing:agency.gov", null, 50)).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("rejects a non-positive limit with InvalidInput", async () => {
    const room = roomWith([member("@a:agency.gov", "A", 0)]);
    const layer = loggedInLayer(clientWith(room));
    await expect(layer.listMembers("!r:agency.gov", null, 0)).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });
});

describe("WebDataLayer.getPowerLevels", () => {
  it("returns the room's power levels with ownLevel", async () => {
    const room = roomWith([], {
      users_default: 0,
      events: { "m.room.name": 50 },
      users: { "@me:agency.gov": 100 },
    });
    const layer = loggedInLayer(clientWith(room));
    const pl = await layer.getPowerLevels("!r:agency.gov");
    expect(pl).toEqual({
      defaultUserLevel: 0,
      events: { "m.room.name": 50 },
      users: { "@me:agency.gov": 100 },
      redact: 50,
      invite: 0,
      stateDefault: 50,
      ownLevel: 100,
    });
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer(clientWith(null));
    await expect(layer.getPowerLevels("!missing:agency.gov")).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});

describe("WebDataLayer.setInvitePowerLevel", () => {
  it("merges the invite level into the existing power-levels event", async () => {
    // The whole moderation model rides in this one event. A write that rebuilt
    // it from the invite level alone would strip every per-user grant and
    // threshold — so the assertion is on what SURVIVES, not just what changed.
    const existing = {
      users_default: 0,
      state_default: 50,
      events: { "m.room.name": 100 },
      users: { "@me:agency.gov": 100, "@bob:agency.gov": 50 },
      redact: 50,
      ban: 50,
    };
    const room = roomWith([], existing);
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$e" });
    const layer = loggedInLayer({ ...clientWith(room), sendStateEvent });

    await layer.setInvitePowerLevel("!r:agency.gov", 50);

    expect(sendStateEvent).toHaveBeenCalledWith(
      "!r:agency.gov",
      "m.room.power_levels",
      { ...existing, invite: 50 },
      "",
    );
  });

  it("emits room.updated classified as a permission change", async () => {
    const room = roomWith([], { users: { "@me:agency.gov": 100 } });
    const layer = loggedInLayer({
      ...clientWith(room),
      sendStateEvent: vi.fn().mockResolvedValue({ event_id: "$e" }),
    });
    const seen: DataLayerEvent[] = [];
    layer.subscribe("room.updated", (e) => seen.push(e));

    await layer.setInvitePowerLevel("!r:agency.gov", 100);

    // Classified, so a consumer gating on invite power re-reads on the click
    // rather than a sync round-trip later.
    expect(seen).toContainEqual({
      type: "room.updated",
      roomId: "!r:agency.gov",
      changed: "permissions",
    });
  });

  it("surfaces a homeserver refusal as Forbidden", async () => {
    const room = roomWith([], { users: { "@me:agency.gov": 0 } });
    const layer = loggedInLayer({
      ...clientWith(room),
      // MatrixError-shaped, as the SDK throws it.
      sendStateEvent: vi.fn().mockRejectedValue(
        Object.assign(new Error("M_FORBIDDEN"), {
          errcode: "M_FORBIDDEN",
          httpStatus: 403,
        }),
      ),
    });

    await expect(layer.setInvitePowerLevel("!r:agency.gov", 0)).rejects.toMatchObject({
      code: "Forbidden",
    });
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer(clientWith(null));
    await expect(layer.setInvitePowerLevel("!missing:agency.gov", 50)).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});

describe("WebDataLayer.listBannedMembers", () => {
  function roomWithBanned(banned: RoomMember[]): Room {
    return {
      roomId: "!r:agency.gov",
      getMembersWithMembership: (membership: string) => (membership === "ban" ? banned : []),
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    } as unknown as Room;
  }

  it("returns banned members (sorted by display name)", async () => {
    const room = roomWithBanned([
      member("@z:agency.gov", "Zara", 0),
      member("@a:agency.gov", "Ann", 0),
    ]);
    const layer = loggedInLayer(clientWith(room));
    const page = await layer.listBannedMembers("!r:agency.gov", null, 50);
    expect(page.items.map((m) => m.displayName)).toEqual(["Ann", "Zara"]);
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer(clientWith(null));
    await expect(layer.listBannedMembers("!missing:agency.gov", null, 50)).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});
