import { describe, it, expect, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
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

describe("WebDataLayer.createRoom", () => {
  it("private → PrivateChat preset + Private visibility, qualifies invites, emits room.updated", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!new:agency.gov" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    const dto = await layer.createRoom({
      name: "Project X",
      visibility: "private",
      // a bare localpart, an already-qualified id, and a blank to drop
      invite: ["bob", "@carol:agency.gov", "  "],
    });

    expect(createRoom).toHaveBeenCalledWith({
      name: "Project X",
      preset: "private_chat",
      visibility: "private",
      invite: ["@bob:agency.gov", "@carol:agency.gov"],
    });
    expect(dto).toMatchObject({ id: "!new:agency.gov", isDm: false, name: "Project X" });
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe("!new:agency.gov");
  });

  it("public → PublicChat preset + Public visibility + hidden unique alias", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!pub:agency.gov" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });

    const dto = await layer.createRoom({ name: "Townsquare", visibility: "public", invite: [] });

    // createRoom's visibility:public is the (best-effort) directory request — no
    // separate setRoomDirectoryVisibility call that 403s on restrictive servers.
    const options = createRoom.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).toMatchObject({
      name: "Townsquare",
      preset: "public_chat",
      visibility: "public",
      invite: [],
    });
    expect(options.room_alias_name).toEqual(expect.stringMatching(/^Townsquare-[a-z0-9]{14}$/));
    expect(dto).toMatchObject({ id: "!pub:agency.gov", isDm: false });
  });

  it("uses the room name as a hidden unique alias prefix for PublicNew-style discovery", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!pub:agency.gov" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });

    await layer.createRoom({ name: "PublicNew", visibility: "public", invite: [] });

    const options = createRoom.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.name).toBe("PublicNew");
    expect(options.room_alias_name).toEqual(expect.stringMatching(/^PublicNew-[a-z0-9]{14}$/));
  });

  it("omits room_alias_name for private rooms", async () => {
    const createRoom = vi.fn().mockResolvedValue({ room_id: "!priv:agency.gov" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });

    await layer.createRoom({ name: "Secret", visibility: "private", invite: [] });

    const options = createRoom.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).not.toHaveProperty("room_alias_name");
  });

  it("regenerates the alias suffix and retries when the alias is already taken", async () => {
    const createRoom = vi
      .fn()
      .mockRejectedValueOnce({ errcode: "M_ROOM_IN_USE", httpStatus: 409 })
      .mockResolvedValueOnce({ room_id: "!pub:agency.gov" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });

    await layer.createRoom({ name: "Townsquare", visibility: "public", invite: [] });

    const first = createRoom.mock.calls[0]?.[0] as Record<string, unknown>;
    const second = createRoom.mock.calls[1]?.[0] as Record<string, unknown>;
    // The retry keeps an alias (with a fresh suffix), not drops it.
    expect(first.room_alias_name).toEqual(expect.stringMatching(/^Townsquare-[a-z0-9]{14}$/));
    expect(second.room_alias_name).toEqual(expect.stringMatching(/^Townsquare-[a-z0-9]{14}$/));
    expect(second.room_alias_name).not.toBe(first.room_alias_name);
  });

  it("creates the public room without an alias if the server refuses alias creation", async () => {
    const createRoom = vi
      .fn()
      .mockRejectedValueOnce({ errcode: "M_FORBIDDEN", httpStatus: 403 })
      .mockResolvedValueOnce({ room_id: "!pub:agency.gov" });
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });

    await layer.createRoom({ name: "Townsquare", visibility: "public", invite: [] });

    const first = createRoom.mock.calls[0]?.[0] as Record<string, unknown>;
    // Best-effort: alias attempted, then dropped (not retried) on a non-collision
    // failure so the create still succeeds.
    expect(first.room_alias_name).toEqual(expect.stringMatching(/^Townsquare-[a-z0-9]{14}$/));
    expect(createRoom).toHaveBeenNthCalledWith(2, {
      name: "Townsquare",
      preset: "public_chat",
      visibility: "public",
      invite: [],
    });
  });

  it("does not retry without an alias on an ambiguous failure (avoids a duplicate room)", async () => {
    // A network/unknown failure may mean the room WAS created server-side, so a
    // second create could duplicate it — surface the error, don't retry.
    const createRoom = vi.fn().mockRejectedValue(new Error("network down"));
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });

    await expect(
      layer.createRoom({ name: "Townsquare", visibility: "public", invite: [] }),
    ).rejects.toMatchObject({ code: "NetworkError" });
    expect(createRoom).toHaveBeenCalledTimes(1);
  });

  it("translates a createRoom failure into a clean DataLayerError", async () => {
    const createRoom = vi.fn().mockRejectedValue(
      Object.assign(new Error("[403] not allowed (http://…)"), {
        httpStatus: 403,
        errcode: "M_FORBIDDEN",
      }),
    );
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      createRoom,
      getRoom: () => null,
    });

    await expect(
      layer.createRoom({ name: "X", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({
      code: "Forbidden",
      message: "You don't have permission to create this room.",
    });
  });

  it("rejects a blank name with InvalidInput (before hitting the SDK)", async () => {
    const createRoom = vi.fn();
    const layer = loggedInLayer({ getUserId: () => SESSION.userId, createRoom });
    await expect(
      layer.createRoom({ name: "  ", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "InvalidInput" });
    expect(createRoom).not.toHaveBeenCalled();
  });

  it("rejects with NotAuthenticated when not signed in", async () => {
    const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
    await expect(
      layer.createRoom({ name: "X", visibility: "private", invite: [] }),
    ).rejects.toMatchObject({ code: "NotAuthenticated" });
  });
});
