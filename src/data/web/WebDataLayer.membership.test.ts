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

function fakeRoom(roomId: string): Room {
  return {
    roomId,
    name: "Joined Room",
    getJoinedMemberCount: () => 3,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    getAvatarUrl: () => null,
  } as unknown as Room;
}

describe("WebDataLayer.joinRoom", () => {
  it("joins via the SDK, returns the room DTO, and emits room.updated", async () => {
    const room = fakeRoom("!joined:agency.gov");
    const joinRoom = vi.fn().mockResolvedValue(room);
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, joinRoom });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    const dto = await layer.joinRoom("#alias:agency.gov");

    expect(joinRoom).toHaveBeenCalledWith("#alias:agency.gov");
    expect(dto.id).toBe("!joined:agency.gov");
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe("!joined:agency.gov");
  });

  it("qualifies a bare room name into an alias on the home domain", async () => {
    const joinRoom = vi.fn().mockResolvedValue(fakeRoom("!joined:agency.gov"));
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, joinRoom });
    await layer.joinRoom("general");
    expect(joinRoom).toHaveBeenCalledWith("#general:agency.gov");
  });

  it("translates a 404 join failure into a friendly NotFound", async () => {
    const joinRoom = vi.fn().mockRejectedValue(
      Object.assign(new Error("[404] Room alias #x:agency.gov not found (http://…)"), {
        httpStatus: 404,
        errcode: "M_NOT_FOUND",
      }),
    );
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, joinRoom });
    await expect(layer.joinRoom("#x:agency.gov")).rejects.toMatchObject({
      code: "NotFound",
      message: 'No room found for "#x:agency.gov"',
    });
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.joinRoom("!r:agency.gov")).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });
});

describe("WebDataLayer.leaveRoom", () => {
  it("leaves a joined room and emits room.removed", async () => {
    const room = fakeRoom("!r:agency.gov");
    const leave = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      leave,
    });
    const received: EventByType<"room.removed">[] = [];
    layer.subscribe("room.removed", (e) => received.push(e));

    await layer.leaveRoom("!r:agency.gov");

    expect(leave).toHaveBeenCalledWith("!r:agency.gov");
    expect(received).toEqual([{ type: "room.removed", roomId: "!r:agency.gov" }]);
  });

  it("is a no-op for a room we're not in (no leave call, no emit)", async () => {
    const leave = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => null,
      leave,
    });
    const received: EventByType<"room.removed">[] = [];
    layer.subscribe("room.removed", (e) => received.push(e));

    await expect(layer.leaveRoom("!gone:agency.gov")).resolves.toBeUndefined();
    expect(leave).not.toHaveBeenCalled();
    expect(received).toEqual([]);
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.leaveRoom("!r:agency.gov")).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });

  it("translates an SDK leave failure into a clean NetworkError", async () => {
    const room = fakeRoom("!r:agency.gov");
    const leave = vi.fn().mockRejectedValue(new Error("connection reset"));
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
      leave,
    });
    await expect(layer.leaveRoom("!r:agency.gov")).rejects.toMatchObject({
      code: "NetworkError",
      message: "Couldn't leave this room.",
    });
  });

  it("self-heals a gone room: a 404 leave best-effort forgets and still emits room.removed", async () => {
    const room = fakeRoom("!dead:agency.gov");
    const leave = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("[404] not found"), { httpStatus: 404, errcode: "M_NOT_FOUND" }),
      );
    const forget = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!dead:agency.gov" ? room : null),
      leave,
      forget,
    });
    const received: EventByType<"room.removed">[] = [];
    layer.subscribe("room.removed", (e) => received.push(e));

    await expect(layer.leaveRoom("!dead:agency.gov")).resolves.toBeUndefined();

    expect(forget).toHaveBeenCalledWith("!dead:agency.gov");
    expect(received).toEqual([{ type: "room.removed", roomId: "!dead:agency.gov" }]);
  });

  it("still clears a gone room when forget also fails (best-effort)", async () => {
    const room = fakeRoom("!dead:agency.gov");
    const leave = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("404"), { errcode: "M_NOT_FOUND" }));
    const forget = vi.fn().mockRejectedValue(new Error("also gone"));
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: (id: string) => (id === "!dead:agency.gov" ? room : null),
      leave,
      forget,
    });
    const received: EventByType<"room.removed">[] = [];
    layer.subscribe("room.removed", (e) => received.push(e));

    await expect(layer.leaveRoom("!dead:agency.gov")).resolves.toBeUndefined();
    expect(received).toEqual([{ type: "room.removed", roomId: "!dead:agency.gov" }]);
  });
});
