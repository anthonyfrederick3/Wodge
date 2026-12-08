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

function fakeRoom(id: string, name: string, canonicalAlias: string | null = null): Room {
  return {
    roomId: id,
    name,
    getJoinedMemberCount: () => 3,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    getAvatarUrl: () => null,
    getCanonicalAlias: () => canonicalAlias,
  } as unknown as Room;
}

function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

describe("WebDataLayer.updateRoom", () => {
  it("applies name + topic via the SDK and emits room.updated", async () => {
    const room = fakeRoom("!r:agency.gov", "Old");
    const setRoomName = vi.fn().mockResolvedValue({});
    const setRoomTopic = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      setRoomName,
      setRoomTopic,
    });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    await layer.updateRoom("!r:agency.gov", { name: "New", topic: "Now with a topic" });

    expect(setRoomName).toHaveBeenCalledWith("!r:agency.gov", "New");
    expect(setRoomTopic).toHaveBeenCalledWith("!r:agency.gov", "Now with a topic");
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe("!r:agency.gov");
  });

  it("public visibility sets a public join rule and requests directory listing", async () => {
    const room = fakeRoom("!r:agency.gov", "Open");
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const setRoomDirectoryVisibility = vi.fn().mockResolvedValue({});
    const createAlias = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      sendStateEvent,
      setRoomDirectoryVisibility,
      createAlias,
    });

    await layer.updateRoom("!r:agency.gov", { visibility: "public" });

    expect(sendStateEvent).toHaveBeenCalledWith(
      "!r:agency.gov",
      "m.room.join_rules",
      { join_rule: "public" },
      "",
    );
    expect(setRoomDirectoryVisibility).toHaveBeenCalledWith("!r:agency.gov", "public");
  });

  it("mints a hidden unique canonical alias when flipping a room with no alias to public", async () => {
    const room = fakeRoom("!r:agency.gov", "Townsquare", null);
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const createAlias = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      sendStateEvent,
      setRoomDirectoryVisibility: vi.fn().mockResolvedValue({}),
      createAlias,
    });

    await layer.updateRoom("!r:agency.gov", { visibility: "public" });

    expect(createAlias).toHaveBeenCalledTimes(1);
    const [alias, roomId] = createAlias.mock.calls[0] as [string, string];
    expect(alias).toMatch(/^#Townsquare-[a-z0-9]{14}:agency\.gov$/);
    expect(roomId).toBe("!r:agency.gov");
    // Promoted to canonical so it surfaces as the room's address.
    expect(sendStateEvent).toHaveBeenCalledWith(
      "!r:agency.gov",
      "m.room.canonical_alias",
      { alias },
      "",
    );
  });

  it("preserves an existing alias instead of minting a new one", async () => {
    const room = fakeRoom("!r:agency.gov", "Townsquare", "#existing:agency.gov");
    const createAlias = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      sendStateEvent: vi.fn().mockResolvedValue({ event_id: "$s" }),
      setRoomDirectoryVisibility: vi.fn().mockResolvedValue({}),
      createAlias,
    });

    await layer.updateRoom("!r:agency.gov", { visibility: "public" });

    expect(createAlias).not.toHaveBeenCalled();
  });

  it("regenerates the suffix and retries when the minted alias is already taken", async () => {
    const room = fakeRoom("!r:agency.gov", "Townsquare", null);
    const createAlias = vi
      .fn()
      .mockRejectedValueOnce({ errcode: "M_ROOM_IN_USE", httpStatus: 409 })
      .mockResolvedValueOnce({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      sendStateEvent: vi.fn().mockResolvedValue({ event_id: "$s" }),
      setRoomDirectoryVisibility: vi.fn().mockResolvedValue({}),
      createAlias,
    });

    await layer.updateRoom("!r:agency.gov", { visibility: "public" });

    expect(createAlias).toHaveBeenCalledTimes(2);
    const first = (createAlias.mock.calls[0] as [string, string])[0];
    const second = (createAlias.mock.calls[1] as [string, string])[0];
    expect(second).not.toBe(first);
  });

  it("does not fail the flip when alias creation is forbidden (best-effort)", async () => {
    const room = fakeRoom("!r:agency.gov", "Townsquare", null);
    const createAlias = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("forbidden"), { httpStatus: 403 }));
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      sendStateEvent: vi.fn().mockResolvedValue({ event_id: "$s" }),
      setRoomDirectoryVisibility: vi.fn().mockResolvedValue({}),
      createAlias,
    });

    await expect(
      layer.updateRoom("!r:agency.gov", { visibility: "public" }),
    ).resolves.toBeUndefined();
    expect(createAlias).toHaveBeenCalledTimes(1);
  });

  it("private visibility sets an invite join rule and unlists from the directory", async () => {
    const room = fakeRoom("!r:agency.gov", "Closed");
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const setRoomDirectoryVisibility = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      sendStateEvent,
      setRoomDirectoryVisibility,
    });

    await layer.updateRoom("!r:agency.gov", { visibility: "private" });

    expect(sendStateEvent).toHaveBeenCalledWith(
      "!r:agency.gov",
      "m.room.join_rules",
      { join_rule: "invite" },
      "",
    );
    expect(setRoomDirectoryVisibility).toHaveBeenCalledWith("!r:agency.gov", "private");
  });

  it("treats a directory-listing failure as best-effort (the join-rule change still succeeds)", async () => {
    const room = fakeRoom("!r:agency.gov", "Open");
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const setRoomDirectoryVisibility = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("forbidden"), { httpStatus: 403 }));
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      sendStateEvent,
      setRoomDirectoryVisibility,
      createAlias: vi.fn().mockResolvedValue({}),
    });

    await expect(
      layer.updateRoom("!r:agency.gov", { visibility: "public" }),
    ).resolves.toBeUndefined();
    // join_rules state event still sent (the meaningful change).
    expect(sendStateEvent).toHaveBeenCalledWith(
      "!r:agency.gov",
      "m.room.join_rules",
      { join_rule: "public" },
      "",
    );
  });

  it("makes a room flipped public searchable locally even before SDK state catches up", async () => {
    const room = fakeRoom("!r:agency.gov", "TestPublicRoom", null);
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const publicRooms = vi.fn().mockResolvedValue({ chunk: [] });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      sendStateEvent,
      setRoomDirectoryVisibility: vi.fn().mockResolvedValue({}),
      createAlias: vi.fn().mockResolvedValue({}),
      publicRooms,
    });

    await layer.updateRoom("!r:agency.gov", { visibility: "public" });
    const page = await layer.searchPublicRooms("TestPublicRoom", null, 20);

    expect(publicRooms).toHaveBeenCalledTimes(1);
    expect(page.items).toEqual([{ id: "!r:agency.gov", name: "TestPublicRoom", memberCount: 3 }]);
  });

  it("translates an SDK failure into a clean DataLayerError", async () => {
    const room = fakeRoom("!r:agency.gov", "Old");
    const setRoomName = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("[403] not allowed"), { httpStatus: 403, errcode: "M_FORBIDDEN" }),
      );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      setRoomName,
    });

    await expect(layer.updateRoom("!r:agency.gov", { name: "New" })).rejects.toMatchObject({
      code: "Forbidden",
    });
  });

  it("rejects a blank name with InvalidInput before hitting the SDK", async () => {
    const room = fakeRoom("!r:agency.gov", "Old");
    const setRoomName = vi.fn();
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      setRoomName,
    });

    await expect(layer.updateRoom("!r:agency.gov", { name: "   " })).rejects.toMatchObject({
      code: "InvalidInput",
    });
    expect(setRoomName).not.toHaveBeenCalled();
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null });
    await expect(layer.updateRoom("!missing:agency.gov", { name: "X" })).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.updateRoom("!r:agency.gov", { name: "X" })).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });
});
