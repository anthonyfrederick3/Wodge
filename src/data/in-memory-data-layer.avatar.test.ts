import { describe, it, expect } from "vitest";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { DataLayerError } from "./errors";
import { InMemoryDataLayer } from "./in-memory-data-layer";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

describe("InMemoryDataLayer — avatar / media", () => {
  it("sets a room avatar (getRoom exposes the mxc) and resolveMedia returns the bytes", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "R", visibility: "private", invite: [] });
    const image = new Blob(["png-bytes"], { type: "image/png" });

    await layer.setRoomAvatar(room.id, image);

    const mxc = (await layer.getRoom(room.id)).avatarMxc;
    if (mxc === undefined) throw new Error("expected avatarMxc to be set");
    expect(await layer.resolveMedia(mxc)).toBe(image);
  });

  it("sets a space avatar (surfaces on the SpaceDTO)", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });

    await layer.setRoomAvatar(space.id, new Blob(["x"], { type: "image/png" }));

    const listed = (await layer.listSpaces()).find((s) => s.id === space.id);
    expect(listed?.avatarMxc).toBeDefined();
  });

  it("resolveMedia rejects NotFound for unknown media", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await expect(layer.resolveMedia("mxc://mock/nope")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotFound",
    );
  });

  it("setRoomAvatar rejects NotAuthenticated when signed out", async () => {
    const layer = new InMemoryDataLayer();
    await expect(layer.setRoomAvatar("!r:agency.gov", new Blob(["x"]))).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
    );
  });
});
