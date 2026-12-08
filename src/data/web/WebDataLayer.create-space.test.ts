import { describe, it, expect, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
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

describe("WebDataLayer.createSpace", () => {
  it("private → m.space creation_content + PrivateChat, qualifies invites, returns SpaceDTO", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!s:agency.gov" });
    const room = spaceRoomFake("!s:agency.gov", "Field Office");
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      createRoom,
      getRoom: () => room,
    });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: ["bob", "@carol:agency.gov"],
    });

    expect(createRoom).toHaveBeenCalledWith({
      name: "Field Office",
      preset: "private_chat",
      visibility: "private",
      invite: ["@bob:agency.gov", "@carol:agency.gov"],
      creation_content: { type: "m.space" },
    });
    expect(space).toMatchObject({ id: "!s:agency.gov", name: "Field Office", childCount: 0 });
    expect(received.some((e) => e.roomId === "!s:agency.gov")).toBe(true);
  });

  it("creates the private landing channel without duplicate invites and restricts it to space members", async () => {
    const createRoom = vi
      .fn()
      .mockResolvedValueOnce({ room_id: "!s:agency.gov" })
      .mockResolvedValueOnce({ room_id: "!landing:agency.gov" });
    const sendStateEvent = vi.fn().mockResolvedValue({ event_id: "$state" });
    const room = spaceRoomFake("!s:agency.gov", "Field Office");
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      createRoom,
      sendStateEvent,
      getRoom: () => room,
    });

    await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: ["bob", "@carol:agency.gov"],
    });

    expect(createRoom).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        name: "Field Office",
        preset: "private_chat",
        visibility: "private",
        invite: ["@bob:agency.gov", "@carol:agency.gov"],
        creation_content: { type: "m.space" },
      }),
    );
    expect(createRoom).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        name: "Field Office",
        preset: "private_chat",
        visibility: "private",
        invite: [],
      }),
    );
    expect(sendStateEvent).toHaveBeenCalledWith(
      "!landing:agency.gov",
      "m.room.join_rules",
      {
        join_rule: "restricted",
        allow: [{ type: "m.room_membership", room_id: "!s:agency.gov" }],
      },
      "",
    );
    expect(sendStateEvent).toHaveBeenCalledWith(
      "!s:agency.gov",
      "m.space.child",
      { via: ["agency.gov"], suggested: true },
      "!landing:agency.gov",
    );
  });

  it("public → PublicChat + Public visibility + a hidden unique alias", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!s:agency.gov" });
    const room = spaceRoomFake("!s:agency.gov", "Townsquare");
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      baseUrl: "https://chat.agency.gov",
      createRoom,
      getRoom: () => room,
    });

    await layer.createSpace({ name: "Townsquare", visibility: "public", invite: [] });

    const options = createRoom.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).toMatchObject({
      name: "Townsquare",
      preset: "public_chat",
      visibility: "public",
      invite: [],
      creation_content: { type: "m.space" },
    });
    expect(options.room_alias_name).toEqual(expect.stringMatching(/^Townsquare-[a-z0-9]{14}$/));
  });

  it("translates a createRoom failure into a clean DataLayerError", async () => {
    const createRoom = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("[403] not allowed"), { httpStatus: 403, errcode: "M_FORBIDDEN" }),
      );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });

    await expect(
      layer.createSpace({ name: "X", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });

  it("rejects a blank name with InvalidInput (before hitting the SDK)", async () => {
    const createRoom = vi.fn();
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, createRoom });
    await expect(
      layer.createSpace({ name: "  ", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "InvalidInput" });
    expect(createRoom).not.toHaveBeenCalled();
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(
      layer.createSpace({ name: "X", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "NotAuthenticated" });
  });
});
