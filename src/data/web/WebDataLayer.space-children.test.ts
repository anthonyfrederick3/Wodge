import { describe, it, expect, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { EventByType } from "@chat/contracts/events";
import { spaceRoomFake } from "../../test-utils/sdk-room-fakes";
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

describe("WebDataLayer space children", () => {
  it("addRoomToSpace sends an m.space.child state event (via + suggested) and emits room.updated", async () => {
    const room = spaceRoomFake("!space:agency.gov", "Field Office");
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => room,
      sendStateEvent,
    });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    await layer.addRoomToSpace("!space:agency.gov", "!room:agency.gov", true);

    expect(sendStateEvent).toHaveBeenCalledWith(
      "!space:agency.gov",
      "m.space.child",
      { via: ["agency.gov"], suggested: true },
      "!room:agency.gov",
    );
    expect(received.some((e) => e.roomId === "!space:agency.gov")).toBe(true);
  });

  it("removeRoomFromSpace tombstones the child with empty content", async () => {
    const room = spaceRoomFake("!space:agency.gov", "Field Office");
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$s" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => room,
      sendStateEvent,
    });

    await layer.removeRoomFromSpace("!space:agency.gov", "!room:agency.gov");

    expect(sendStateEvent).toHaveBeenCalledWith(
      "!space:agency.gov",
      "m.space.child",
      {},
      "!room:agency.gov",
    );
  });

  it("translates an SDK failure into a clean DataLayerError", async () => {
    const room = spaceRoomFake("!space:agency.gov", "Field Office");
    const sendStateEvent = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("[403]"), { httpStatus: 403, errcode: "M_FORBIDDEN" }),
      );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => room,
      sendStateEvent,
    });

    await expect(
      layer.addRoomToSpace("!space:agency.gov", "!room:agency.gov", false),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("rejects an unknown space with NotFound", async () => {
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null });
    await expect(
      layer.addRoomToSpace("!missing:agency.gov", "!room:agency.gov", false),
    ).rejects.toMatchObject({ code: "NotFound" });
  });

  it("rejects a non-space room id with NotFound (parity with InMemory)", async () => {
    // A normal joined room: isSpaceRoom false → isSpace false → requireSpace rejects.
    const normal = {
      roomId: "!r:agency.gov",
      name: "Room",
      isSpaceRoom: () => false,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    } as unknown as Room;
    const sendStateEvent = vi.fn();
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => normal,
      sendStateEvent,
    });

    await expect(layer.getSpaceTree("!r:agency.gov")).rejects.toMatchObject({ code: "NotFound" });
    await expect(
      layer.addRoomToSpace("!r:agency.gov", "!x:agency.gov", false),
    ).rejects.toMatchObject({ code: "NotFound" });
    expect(sendStateEvent).not.toHaveBeenCalled();
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(
      layer.removeRoomFromSpace("!space:agency.gov", "!room:agency.gov"),
    ).rejects.toMatchObject({ code: "NotAuthenticated" });
  });
});
