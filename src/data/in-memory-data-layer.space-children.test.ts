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

describe("InMemoryDataLayer — space children", () => {
  it("adds a joined room (name resolved, kind room) and bumps the space childCount", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });
    const room = await layer.createRoom({ name: "Briefing", visibility: "private", invite: [] });
    // A new space already has its default channel — measure against that baseline.
    const before = (await layer.getSpaceTree(space.id)).children.length;

    await layer.addRoomToSpace(space.id, room.id, true);

    const child = (await layer.getSpaceTree(space.id)).children.find((c) => c.id === room.id);
    expect(child).toMatchObject({ id: room.id, name: "Briefing", kind: "room", suggested: true });
    const listed = (await layer.listSpaces()).find((s) => s.id === space.id);
    expect(listed?.childCount).toBe(before + 1);
  });

  it("removing a child drops it from the tree and decrements childCount", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });
    const room = await layer.createRoom({ name: "Briefing", visibility: "private", invite: [] });
    await layer.addRoomToSpace(space.id, room.id, false);
    const withRoom = (await layer.getSpaceTree(space.id)).children.length;

    await layer.removeRoomFromSpace(space.id, room.id);

    const tree = await layer.getSpaceTree(space.id);
    expect(tree.children.some((c) => c.id === room.id)).toBe(false);
    expect(tree.children.length).toBe(withRoom - 1);
    expect((await layer.listSpaces()).find((s) => s.id === space.id)?.childCount).toBe(
      withRoom - 1,
    );
  });

  it("reflects a child room rename in the space tree (name resolved live, not stale)", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });
    const room = await layer.createRoom({ name: "Old name", visibility: "private", invite: [] });
    await layer.addRoomToSpace(space.id, room.id, false);

    await layer.updateRoom(room.id, { name: "New name" });

    const child = (await layer.getSpaceTree(space.id)).children.find((c) => c.id === room.id);
    expect(child?.name).toBe("New name");
  });

  it("rejects an unknown space with NotFound", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await expect(layer.addRoomToSpace("!nope:mock", "!r:mock", false)).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotFound",
    );
  });

  it("rejects NotAuthenticated when signed out", async () => {
    const layer = new InMemoryDataLayer();
    await expect(layer.addRoomToSpace("!s:mock", "!r:mock", false)).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
    );
  });
});
