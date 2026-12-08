import { describe, it, expect, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { spaceRoomFake } from "../../test-utils/sdk-room-fakes";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};
const SPACE = "!space:agency.gov";

function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

const HIERARCHY = {
  rooms: [
    {
      room_id: SPACE,
      name: "Space",
      num_joined_members: 1,
      room_type: "m.space",
      children_state: [
        {
          type: "m.space.child",
          state_key: "!a:agency.gov",
          sender: "@me:agency.gov",
          origin_server_ts: 0,
          content: { via: ["agency.gov"], suggested: false },
        },
        {
          type: "m.space.child",
          state_key: "!b:agency.gov",
          sender: "@me:agency.gov",
          origin_server_ts: 0,
          content: { via: ["agency.gov"], suggested: true },
        },
      ],
    },
    {
      room_id: "!a:agency.gov",
      name: "Alpha",
      num_joined_members: 3,
      avatar_url: "mxc://agency.gov/a",
      children_state: [],
    },
    {
      room_id: "!b:agency.gov",
      name: "Beta",
      topic: "Beta topic",
      num_joined_members: 5,
      children_state: [],
    },
  ],
};

function baseClient(over: Record<string, unknown> = {}) {
  const localRooms = new Map<string, Room>();
  localRooms.set(SPACE, spaceRoomFake(SPACE, "Space"));
  localRooms.set("!a:agency.gov", {
    roomId: "!a:agency.gov",
    getMyMembership: () => "join",
  } as unknown as Room);
  return {
    getUserId: () => SESSION.userId,
    baseUrl: "https://chat.agency.gov",
    getRoom: (id: string) => localRooms.get(id) ?? null,
    mxcUrlToHttp: (mxc: string) => `https://hs/${mxc}`,
    getRoomHierarchy: vi.fn().mockResolvedValue(HIERARCHY),
    ...over,
  };
}

describe("WebDataLayer.getSpaceRooms", () => {
  it("queries the hierarchy for direct children and maps metadata + flags", async () => {
    const client = baseClient();
    const layer = loggedInLayer(client);

    const rooms = await layer.getSpaceRooms(SPACE);

    expect(client.getRoomHierarchy).toHaveBeenCalledWith(SPACE, 50, 1, false, undefined);
    // The space itself is dropped.
    expect(rooms.some((r) => r.id === SPACE)).toBe(false);
    expect(rooms.find((r) => r.id === "!a:agency.gov")).toEqual({
      id: "!a:agency.gov",
      name: "Alpha",
      avatarUrl: "https://hs/mxc://agency.gov/a",
      avatarMxc: "mxc://agency.gov/a",
      memberCount: 3,
      suggested: false,
      joined: true,
      isSpace: false,
    });
    expect(rooms.find((r) => r.id === "!b:agency.gov")).toEqual({
      id: "!b:agency.gov",
      name: "Beta",
      topic: "Beta topic",
      memberCount: 5,
      suggested: true,
      joined: false,
      isSpace: false,
    });
  });

  it("pages through next_batch so children beyond the first page aren't dropped", async () => {
    const space = {
      room_id: SPACE,
      name: "Space",
      num_joined_members: 1,
      room_type: "m.space",
      children_state: [
        {
          type: "m.space.child",
          state_key: "!a:agency.gov",
          sender: SESSION.userId,
          origin_server_ts: 0,
          content: { via: ["agency.gov"], suggested: false },
        },
        {
          type: "m.space.child",
          state_key: "!b:agency.gov",
          sender: SESSION.userId,
          origin_server_ts: 0,
          content: { via: ["agency.gov"], suggested: false },
        },
      ],
    };
    const getRoomHierarchy = vi
      .fn()
      .mockImplementation(
        (_id: string, _limit: number, _depth: number, _only: boolean, from?: string) =>
          from === undefined
            ? Promise.resolve({
                rooms: [
                  space,
                  {
                    room_id: "!a:agency.gov",
                    name: "Alpha",
                    num_joined_members: 1,
                    children_state: [],
                  },
                ],
                next_batch: "tok",
              })
            : Promise.resolve({
                rooms: [
                  {
                    room_id: "!b:agency.gov",
                    name: "Beta",
                    num_joined_members: 1,
                    children_state: [],
                  },
                ],
              }),
      );
    const layer = loggedInLayer(baseClient({ getRoomHierarchy }));

    const rooms = await layer.getSpaceRooms(SPACE);

    expect(getRoomHierarchy).toHaveBeenCalledTimes(2);
    expect(getRoomHierarchy).toHaveBeenNthCalledWith(2, SPACE, 50, 1, false, "tok");
    expect(rooms.map((r) => r.id).sort()).toEqual(["!a:agency.gov", "!b:agency.gov"]);
  });

  it("translates a hierarchy failure into a clean DataLayerError", async () => {
    const layer = loggedInLayer(
      baseClient({
        getRoomHierarchy: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error("[403]"), { httpStatus: 403, errcode: "M_FORBIDDEN" }),
          ),
      }),
    );
    await expect(layer.getSpaceRooms(SPACE)).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("rejects a non-space room id with NotFound", async () => {
    const normal = {
      roomId: "!r:agency.gov",
      name: "Room",
      isSpaceRoom: () => false,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    } as unknown as Room;
    const getRoomHierarchy = vi.fn();
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => normal,
      getRoomHierarchy,
    });

    await expect(layer.getSpaceRooms("!r:agency.gov")).rejects.toMatchObject({ code: "NotFound" });
    expect(getRoomHierarchy).not.toHaveBeenCalled();
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.getSpaceRooms(SPACE)).rejects.toMatchObject({ code: "NotAuthenticated" });
  });
});
