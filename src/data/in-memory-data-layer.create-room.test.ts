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

describe("InMemoryDataLayer — createRoom", () => {
  it("private visibility maps to an invite-only join rule", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "Secret", visibility: "private", invite: [] });
    const detail = await layer.getRoom(room.id);
    expect(detail.joinRule).toBe("invite");
    expect(detail.isDm).toBe(false);
    expect(detail.powerLevel).toBe(100); // creator is admin
  });

  it("public visibility maps to a public join rule", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "Open", visibility: "public", invite: [] });
    const detail = await layer.getRoom(room.id);
    expect(detail.joinRule).toBe("public");
  });

  it("publishes a public room to the directory (searchable)", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await layer.createRoom({ name: "Townsquare", visibility: "public", invite: [] });
    const page = await layer.searchPublicRooms("Town", null, 50);
    expect(page.items.some((r) => r.name === "Townsquare")).toBe(true);
  });

  it("creates a hidden unique alias for public rooms while keeping the display name unchanged", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const created = await layer.createRoom({ name: "PublicNew", visibility: "public", invite: [] });
    const page = await layer.searchPublicRooms("PublicNew", null, 50);
    expect(page.items[0]).toMatchObject({ id: created.id, name: "PublicNew" });
    expect(page.items[0]?.alias).toMatch(/^#PublicNew-[a-z0-9]{14}:agency\.gov$/);

    const alias = page.items[0]?.alias;
    if (alias === undefined) throw new Error("expected public room alias");
    const joined = await layer.joinRoom(alias);

    expect(joined.id).toBe(created.id);
  });

  it("does not publish a private room to the directory", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await layer.createRoom({ name: "Secret", visibility: "private", invite: [] });
    const page = await layer.searchPublicRooms("Secret", null, 50);
    expect(page.items).toEqual([]);
  });

  it("the created room shows up in listRooms", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "New", visibility: "private", invite: [] });
    const rooms = await layer.listRooms({});
    expect(rooms.some((r) => r.id === room.id)).toBe(true);
  });

  it("rejects NotAuthenticated when signed out", async () => {
    const layer = new InMemoryDataLayer();
    await expect(
      layer.createRoom({ name: "X", visibility: "private", invite: [] }),
    ).rejects.toSatisfy((e) => DataLayerError.is(e) && e.code === "NotAuthenticated");
  });
});
