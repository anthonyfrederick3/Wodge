import { describe, it, expect } from "vitest";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { DataLayerError } from "./errors";
import { InMemoryDataLayer } from "./in-memory-data-layer";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

/** A pre-seeded room, for the cases that need power levels the creator path doesn't set. */
const ROOM: RoomDetailDTO = {
  id: "!r:agency.gov",
  name: "Ops",
  memberCount: 1,
  unread: { total: 0, highlight: 0, notification: 0 },
  isDm: false,
  isSpace: false,
  encryption: { kind: "off" },
  powerLevel: 0,
  lastActivityTs: 1,
  joinRule: "invite",
  historyVisibility: "shared",
  spaceIds: [],
};

describe("InMemoryDataLayer — inviteUser", () => {
  it("invites a user (appears in listMembers) qualifying a bare localpart", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "R", visibility: "private", invite: [] });

    await layer.inviteUser(room.id, "bob");

    const members = await layer.listMembers(room.id, null, 50);
    expect(members.items.some((m) => m.userId === "@bob:agency.gov")).toBe(true);
  });

  it("invites into a space too (appears in its member list)", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });

    await layer.inviteUser(space.id, "@carol:agency.gov");

    const members = await layer.listMembers(space.id, null, 50);
    expect(members.items.some((m) => m.userId === "@carol:agency.gov")).toBe(true);
  });

  it("does not duplicate a repeat invite", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "R", visibility: "private", invite: [] });

    await layer.inviteUser(room.id, "@bob:agency.gov");
    await layer.inviteUser(room.id, "@bob:agency.gov");

    const members = await layer.listMembers(room.id, null, 50);
    expect(members.items.filter((m) => m.userId === "@bob:agency.gov")).toHaveLength(1);
  });

  it("emits room.updated when a space member is moderated (People list refreshes)", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });
    await layer.inviteUser(space.id, "@bob:agency.gov");
    const updated: string[] = [];
    layer.subscribe("room.updated", (e) => updated.push(e.roomId));

    await layer.setPowerLevel(space.id, "@bob:agency.gov", 50);

    expect(updated).toContain(space.id);
    const bob = (await layer.listMembers(space.id, null, 50)).items.find(
      (m) => m.userId === "@bob:agency.gov",
    );
    expect(bob?.role).toBe("moderator");
  });

  it("rejects a blank user id with InvalidInput", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "R", visibility: "private", invite: [] });
    await expect(layer.inviteUser(room.id, "  ")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "InvalidInput",
    );
  });

  it("rejects an unknown room with NotFound", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await expect(layer.inviteUser("!missing:agency.gov", "@bob:agency.gov")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotFound",
    );
  });

  it("rejects NotAuthenticated when signed out", async () => {
    const layer = new InMemoryDataLayer();
    await expect(layer.inviteUser("!r:agency.gov", "@bob:agency.gov")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
    );
  });

  it("refuses an invite from below the room's invite level, and changes nothing", async () => {
    // The homeserver enforces m.room.power_levels.invite, so this fake has to —
    // otherwise every UI test would pass against a layer that accepts what the
    // real thing refuses.
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({
      rooms: [ROOM],
      powerLevels: {
        [ROOM.id]: {
          defaultUserLevel: 0,
          events: {},
          users: {},
          redact: 50,
          invite: 100,
          stateDefault: 50,
          ownLevel: 0,
        },
      },
    });

    await expect(layer.inviteUser(ROOM.id, "@bob:agency.gov")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "Forbidden",
    );
    // A refused invite must leave no trace — a member list that grew anyway
    // would show a user the room never heard about.
    const members = await layer.listMembers(ROOM.id, null, 50);
    expect(members.items.some((m) => m.userId === "@bob:agency.gov")).toBe(false);
  });

  it("allows an invite from a level that meets the room's bar", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({
      rooms: [ROOM],
      powerLevels: {
        [ROOM.id]: {
          defaultUserLevel: 0,
          events: {},
          users: { [SESSION.userId]: 50 },
          redact: 50,
          invite: 50,
          stateDefault: 50,
          ownLevel: 50,
        },
      },
    });

    await layer.inviteUser(ROOM.id, "@bob:agency.gov");

    const members = await layer.listMembers(ROOM.id, null, 50);
    expect(members.items.some((m) => m.userId === "@bob:agency.gov")).toBe(true);
  });
});
