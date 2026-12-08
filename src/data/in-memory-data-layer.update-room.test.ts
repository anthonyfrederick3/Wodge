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

describe("InMemoryDataLayer — updateRoom", () => {
  it("updates the topic in isolation, leaving the name untouched", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "Briefing", visibility: "private", invite: [] });

    await layer.updateRoom(room.id, { topic: "Daily standup notes" });

    const detail = await layer.getRoom(room.id);
    expect(detail.topic).toBe("Daily standup notes");
    expect(detail.name).toBe("Briefing");
  });

  it("flipping to public adds the room to the directory", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "Townhall", visibility: "private", invite: [] });
    expect((await layer.searchPublicRooms("Townhall", null, 50)).items).toEqual([]);

    await layer.updateRoom(room.id, { visibility: "public" });

    const detail = await layer.getRoom(room.id);
    expect(detail.joinRule).toBe("public");
    const page = await layer.searchPublicRooms("Townhall", null, 50);
    expect(page.items.some((r) => r.id === room.id)).toBe(true);
  });

  it("flipping a private room to public mints a hidden unique alias", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "Townhall", visibility: "private", invite: [] });
    expect((await layer.getRoom(room.id)).canonicalAlias).toBeUndefined();

    await layer.updateRoom(room.id, { visibility: "public" });

    const detail = await layer.getRoom(room.id);
    expect(detail.canonicalAlias).toMatch(/^#Townhall-[a-z0-9]{14}:agency\.gov$/);
    // The new alias is the directory entry's shareable handle.
    const page = await layer.searchPublicRooms("Townhall", null, 50);
    expect(page.items.find((r) => r.id === room.id)?.alias).toBe(detail.canonicalAlias);
  });

  it("renaming a public room updates its directory display name (no stale old name)", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "Townhall", visibility: "public", invite: [] });

    await layer.updateRoom(room.id, { name: "Plaza" });

    // Searching the new name finds it, displayed under the new name.
    const byNew = await layer.searchPublicRooms("Plaza", null, 50);
    expect(byNew.items.some((r) => r.id === room.id && r.name === "Plaza")).toBe(true);
    // The directory entry no longer carries the stale "Townhall" display name.
    // (It may still match an old-name search via its creation-time alias, which is
    // a stable handle by design — but the displayed name must be the new one.)
    const all = await layer.searchPublicRooms("", null, 50);
    const entry = all.items.find((r) => r.id === room.id);
    expect(entry?.name).toBe("Plaza");
  });

  it("flipping back to private removes the room from the directory", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "Townhall", visibility: "public", invite: [] });
    expect((await layer.searchPublicRooms("Townhall", null, 50)).items.length).toBe(1);

    await layer.updateRoom(room.id, { visibility: "private" });

    const detail = await layer.getRoom(room.id);
    expect(detail.joinRule).toBe("invite");
    expect((await layer.searchPublicRooms("Townhall", null, 50)).items).toEqual([]);
  });

  it("rejects a blank name with InvalidInput and leaves the name unchanged", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "Keep me", visibility: "private", invite: [] });

    await expect(layer.updateRoom(room.id, { name: "   " })).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "InvalidInput",
    );
    expect((await layer.getRoom(room.id)).name).toBe("Keep me");
  });

  it("edits a space's name + description (a Space is a room) and emits room.updated", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });
    const received: string[] = [];
    layer.subscribe("room.updated", (e) => received.push(e.roomId));

    await layer.updateRoom(space.id, { name: "HQ", topic: "Sub-org home" });

    const tree = await layer.getSpaceTree(space.id);
    expect(tree.space.name).toBe("HQ");
    expect(tree.space.topic).toBe("Sub-org home");
    expect(received).toContain(space.id);
  });

  it("flips a space's visibility (join rule round-trips via getRoom)", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });
    expect((await layer.getRoom(space.id)).joinRule).toBe("invite");

    await layer.updateRoom(space.id, { visibility: "public" });

    expect((await layer.getRoom(space.id)).joinRule).toBe("public");
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await expect(layer.updateRoom("!missing:agency.gov", { name: "X" })).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotFound",
    );
  });

  it("rejects NotAuthenticated when signed out", async () => {
    const layer = new InMemoryDataLayer();
    await expect(layer.updateRoom("!r:agency.gov", { name: "X" })).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
    );
  });
});
