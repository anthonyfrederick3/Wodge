import { describe, it, expect, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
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

function localRoom(opts: {
  id: string;
  name: string;
  joinRule: "public" | "invite";
  topic?: string;
  alias?: string | null;
  isSpace?: boolean;
}): Room {
  const state = new Map<string, { getContent: () => object }>();
  state.set("m.room.create|", {
    getContent: () => (opts.isSpace === true ? { type: "m.space" } : {}),
  });
  state.set("m.room.join_rules|", { getContent: () => ({ join_rule: opts.joinRule }) });
  if (opts.topic !== undefined) {
    state.set("m.room.topic|", { getContent: () => ({ topic: opts.topic }) });
  }
  return {
    roomId: opts.id,
    name: opts.name,
    getMyMembership: () => "join",
    getJoinedMemberCount: () => 3,
    getCanonicalAlias: () => opts.alias ?? null,
    getAvatarUrl: () => null,
    getLiveTimeline: () => ({
      getState: () => ({
        getStateEvents: (type: string, key = "") => state.get(`${type}|${key}`) ?? null,
      }),
    }),
    isSpaceRoom: () => opts.isSpace === true,
  } as unknown as Room;
}

const CHUNK = [
  {
    room_id: "!a:agency.gov",
    name: "Alpha",
    topic: "first room",
    canonical_alias: "#alpha:agency.gov",
    num_joined_members: 5,
    avatar_url: "mxc://agency.gov/a",
    world_readable: true,
    guest_can_join: false,
  },
  {
    room_id: "!b:agency.gov",
    canonical_alias: "#hidden-alpha:agency.gov",
    num_joined_members: 2,
    world_readable: false,
    guest_can_join: false,
  },
];

describe("WebDataLayer.searchPublicRooms", () => {
  it("queries the directory with the search term and maps the chunk", async () => {
    const publicRooms = vi.fn().mockResolvedValue({ chunk: CHUNK, next_batch: "tok2" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      publicRooms,
      mxcUrlToHttp: (mxc: string) => `https://hs/${mxc}`,
    });
    const page = await layer.searchPublicRooms("al", null, 20);
    expect(publicRooms).toHaveBeenCalledWith({
      limit: 20,
      filter: { room_types: [null], generic_search_term: "al" },
    });
    expect(page.items[0]).toEqual({
      id: "!a:agency.gov",
      name: "Alpha",
      topic: "first room",
      alias: "#alpha:agency.gov",
      memberCount: 5,
      avatarUrl: "https://hs/mxc://agency.gov/a",
    });
    // No name/topic/avatar → name falls back to the room id, not the alias.
    expect(page.items[1]).toEqual({
      id: "!b:agency.gov",
      name: "!b:agency.gov",
      alias: "#hidden-alpha:agency.gov",
      memberCount: 2,
    });
    expect(page.nextCursor).toBe("tok2");
  });

  it("requests rooms-only server-side (room_types: [null])", async () => {
    const publicRooms = vi.fn().mockResolvedValue({ chunk: [] });
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, publicRooms });
    await layer.searchPublicRooms("al", null, 20);
    const opts = publicRooms.mock.calls[0]?.[0] as { filter?: { room_types?: unknown } };
    expect(opts.filter?.room_types).toEqual([null]);
  });

  it("drops any m.space the homeserver returns anyway (client-side guard)", async () => {
    const publicRooms = vi.fn().mockResolvedValue({
      chunk: [
        { room_id: "!room:agency.gov", name: "Alpha", num_joined_members: 5 },
        {
          room_id: "!space:agency.gov",
          name: "Field Office",
          room_type: "m.space",
          num_joined_members: 3,
        },
      ],
    });
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, publicRooms });
    const page = await layer.searchPublicRooms("", null, 20);
    expect(page.items.map((r) => r.id)).toEqual(["!room:agency.gov"]);
  });

  it("falls back to a broad directory page when a named room search returns empty", async () => {
    const publicRooms = vi
      .fn()
      .mockResolvedValueOnce({ chunk: [] })
      .mockResolvedValueOnce({
        chunk: [
          { room_id: "!other:agency.gov", name: "Other", num_joined_members: 1 },
          { room_id: "!test:agency.gov", name: "TestPublicRoom", num_joined_members: 2 },
        ],
      });
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, publicRooms });

    const page = await layer.searchPublicRooms("TestPublicRoom", null, 20);

    expect(publicRooms).toHaveBeenNthCalledWith(1, {
      limit: 20,
      filter: { room_types: [null], generic_search_term: "TestPublicRoom" },
    });
    expect(publicRooms).toHaveBeenNthCalledWith(2, {
      limit: 100,
    });
    expect(page.items).toEqual([
      { id: "!test:agency.gov", name: "TestPublicRoom", memberCount: 2 },
    ]);
  });

  it("includes matching joined public rooms when the homeserver directory omits them", async () => {
    const publicRooms = vi.fn().mockResolvedValue({ chunk: [] });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      publicRooms,
      getRooms: () => [
        localRoom({
          id: "!test:agency.gov",
          name: "TestPublicRoom",
          joinRule: "public",
          topic: "Visible locally",
          alias: "#TestPublicRoom-abc123:agency.gov",
        }),
      ],
    });

    const page = await layer.searchPublicRooms("TestPublicRoom", null, 20);

    expect(publicRooms).toHaveBeenCalledTimes(1);
    expect(page.items).toEqual([
      {
        id: "!test:agency.gov",
        name: "TestPublicRoom",
        topic: "Visible locally",
        alias: "#TestPublicRoom-abc123:agency.gov",
        memberCount: 3,
      },
    ]);
  });

  it("includes matching joinable child rooms from joined spaces", async () => {
    const space = localRoom({
      id: "!space:agency.gov",
      name: "Project Space",
      joinRule: "invite",
      isSpace: true,
    });
    const publicRooms = vi.fn().mockResolvedValue({ chunk: [] });
    const getRoomHierarchy = vi.fn().mockResolvedValue({
      rooms: [
        {
          room_id: "!space:agency.gov",
          name: "Project Space",
          room_type: "m.space",
          num_joined_members: 1,
          children_state: [
            {
              state_key: "!test:agency.gov",
              content: { via: ["agency.gov"], suggested: true },
            },
          ],
        },
        {
          room_id: "!test:agency.gov",
          name: "TestPublicRoom",
          topic: "Space-scoped room",
          num_joined_members: 2,
        },
      ],
    });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      publicRooms,
      getRooms: () => [space],
      getRoom: (roomId: string) => (roomId === space.roomId ? space : null),
      getRoomHierarchy,
    });

    const page = await layer.searchPublicRooms("TestPublicRoom", null, 20);

    expect(getRoomHierarchy).toHaveBeenCalledWith("!space:agency.gov", 50, 1, false, undefined);
    expect(page.items).toEqual([
      {
        id: "!test:agency.gov",
        name: "TestPublicRoom",
        topic: "Space-scoped room",
        memberCount: 2,
      },
    ]);
  });

  it("does not fall back when paging a named directory search", async () => {
    const publicRooms = vi.fn().mockResolvedValue({ chunk: [] });
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, publicRooms });

    await layer.searchPublicRooms("TestPublicRoom", "cursor", 20);

    expect(publicRooms).toHaveBeenCalledTimes(1);
  });

  it("omits only the search term for an empty query (still filtering spaces) and passes the cursor", async () => {
    const publicRooms = vi.fn().mockResolvedValue({ chunk: [] });
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, publicRooms });
    const page = await layer.searchPublicRooms("  ", "cur1", 10);
    expect(publicRooms).toHaveBeenCalledWith({
      limit: 10,
      since: "cur1",
      filter: { room_types: [null] },
    });
    expect(page.nextCursor).toBeUndefined();
  });

  it("rejects a non-positive limit with InvalidInput", async () => {
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, publicRooms: vi.fn() });
    await expect(layer.searchPublicRooms("x", null, 0)).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.searchPublicRooms("x", null, 10)).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });
});
