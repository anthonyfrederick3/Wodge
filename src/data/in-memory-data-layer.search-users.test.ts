import { describe, it, expect } from "vitest";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "./in-memory-data-layer";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

async function layerWithPeople() {
  const layer = new InMemoryDataLayer({ session: SESSION });
  const room = await layer.createRoom({ name: "Ops", visibility: "private", invite: [] });
  await layer.inviteUser(room.id, "bob");
  await layer.inviteUser(room.id, "carol");
  return layer;
}

describe("InMemoryDataLayer — searchUsers", () => {
  it("finds people from rooms by part of their user id", async () => {
    const layer = await layerWithPeople();
    const found = await layer.searchUsers("bo", 10);
    expect(found.map((p) => p.userId)).toEqual(["@bob:agency.gov"]);
  });

  it("never suggests the signed-in user", async () => {
    const layer = await layerWithPeople();
    const found = await layer.searchUsers("agency", 10);
    expect(found.map((p) => p.userId)).not.toContain(SESSION.userId);
    expect(found).toHaveLength(2);
  });

  it("returns nothing for a blank term and honours the limit", async () => {
    const layer = await layerWithPeople();
    expect(await layer.searchUsers("   ", 10)).toEqual([]);
    expect(await layer.searchUsers("agency", 1)).toHaveLength(1);
  });
});
