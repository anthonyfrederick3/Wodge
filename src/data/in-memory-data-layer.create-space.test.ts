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

describe("InMemoryDataLayer — createSpace", () => {
  it("does not leak the space into the room list", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });
    const rooms = await layer.listRooms({});
    expect(rooms.some((r) => r.id === space.id)).toBe(false);
    const spaces = await layer.listSpaces();
    expect(spaces.some((s) => s.id === space.id)).toBe(true);
  });

  it("keeps a public space out of the room directory (can't be joined as a room)", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({ name: "Townsquare", visibility: "public", invite: [] });
    // Spaces must not surface in searchPublicRooms (the "Join room" flow) — that
    // would let a timeline-less space be opened as a RoomView.
    const page = await layer.searchPublicRooms("Townsquare", null, 50);
    expect(page.items.some((r) => r.id === space.id)).toBe(false);
  });

  it("makes the private default channel restricted to space members", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });

    const children = await layer.getSpaceRooms(space.id);

    expect(children).toHaveLength(1);
    const child = children.at(0);
    expect(child).toBeDefined();
    if (child === undefined) throw new Error("Expected createSpace to seed one default channel");
    const detail = await layer.getRoom(child.id);
    expect(child).toMatchObject({
      name: "Field Office",
      suggested: true,
    });
    expect(detail.joinRule).toBe("restricted");
  });

  it("rejects NotAuthenticated when signed out", async () => {
    const layer = new InMemoryDataLayer();
    await expect(
      layer.createSpace({ name: "X", visibility: "private", invite: [] }),
    ).rejects.toSatisfy((e) => DataLayerError.is(e) && e.code === "NotAuthenticated");
  });
});
