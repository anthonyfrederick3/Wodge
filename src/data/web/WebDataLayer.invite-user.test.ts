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

function roomFake(id: string): Room {
  return {
    roomId: id,
    name: "Room",
    getJoinedMemberCount: () => 1,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    getAvatarUrl: () => null,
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

describe("WebDataLayer.inviteUser", () => {
  it("invites via the SDK (qualifying a bare localpart) and emits room.updated", async () => {
    const invite = vi.fn().mockResolvedValue({});
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => roomFake("!r:agency.gov"),
      invite,
    });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    await layer.inviteUser("!r:agency.gov", "bob");

    expect(invite).toHaveBeenCalledWith("!r:agency.gov", "@bob:agency.gov");
    expect(received.some((e) => e.roomId === "!r:agency.gov")).toBe(true);
  });

  it("translates an SDK failure into a clean DataLayerError", async () => {
    const invite = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("[403]"), { httpStatus: 403, errcode: "M_FORBIDDEN" }),
      );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      getRoom: () => roomFake("!r:agency.gov"),
      invite,
    });
    await expect(layer.inviteUser("!r:agency.gov", "@bob:agency.gov")).rejects.toMatchObject({
      code: "Forbidden",
    });
  });

  it("rejects a blank user id with InvalidInput (before hitting the SDK)", async () => {
    const invite = vi.fn();
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      getRoom: () => roomFake("!r:agency.gov"),
      invite,
    });
    await expect(layer.inviteUser("!r:agency.gov", "   ")).rejects.toMatchObject({
      code: "InvalidInput",
    });
    expect(invite).not.toHaveBeenCalled();
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, getRoom: () => null });
    await expect(layer.inviteUser("!missing:agency.gov", "@bob:agency.gov")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(layer.inviteUser("!r:agency.gov", "@bob:agency.gov")).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });
});
