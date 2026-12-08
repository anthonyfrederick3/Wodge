import { describe, it, expect } from "vitest";
import type { PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { canInvite, canManageRoom, canSetInvitePolicy, levelFor, roleForLevel } from "./rbac";

describe("roleForLevel", () => {
  it("maps power-level bands to roles (rounding down)", () => {
    expect(roleForLevel(0)).toBe("member");
    expect(roleForLevel(49)).toBe("member");
    expect(roleForLevel(50)).toBe("moderator");
    expect(roleForLevel(99)).toBe("moderator");
    expect(roleForLevel(100)).toBe("admin");
    expect(roleForLevel(150)).toBe("admin");
  });
});

function roomWithLevel(powerLevel: number): RoomDTO {
  return {
    id: "!r:hs",
    name: "Room",
    memberCount: 1,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    joinRule: "invite",
    encryption: { kind: "off" },
    powerLevel,
    lastActivityTs: 0,
  };
}

describe("canManageRoom", () => {
  it("is true only at or above the moderator threshold", () => {
    expect(canManageRoom(roomWithLevel(0))).toBe(false);
    expect(canManageRoom(roomWithLevel(49))).toBe(false);
    expect(canManageRoom(roomWithLevel(50))).toBe(true);
    expect(canManageRoom(roomWithLevel(100))).toBe(true);
  });
});

function levels(over: Partial<PowerLevelsDTO> = {}): PowerLevelsDTO {
  return {
    defaultUserLevel: 0,
    events: {},
    users: {},
    redact: 50,
    invite: 0,
    stateDefault: 50,
    ownLevel: 0,
    ...over,
  };
}

describe("levelFor", () => {
  it("prefers an explicit events entry, else the room's state_default", () => {
    const pl = levels({ stateDefault: 25, events: { "m.room.name": 70 } });
    expect(levelFor(pl, "m.room.name")).toBe(70);
    expect(levelFor(pl, "m.room.topic")).toBe(25);
  });
});

describe("canInvite", () => {
  it("compares the viewer's level against the room's invite floor", () => {
    expect(canInvite(levels({ invite: 0, stateDefault: 50, ownLevel: 0 }))).toBe(true);
    expect(canInvite(levels({ invite: 50, ownLevel: 0 }))).toBe(false);
    expect(canInvite(levels({ invite: 50, ownLevel: 50 }))).toBe(true);
    expect(canInvite(levels({ invite: 100, ownLevel: 50 }))).toBe(false);
  });

  it("is false while the power levels are still loading", () => {
    expect(canInvite(undefined)).toBe(false);
  });
});

describe("canSetInvitePolicy", () => {
  it("judges against the room's OWN state_default, not a hardcoded 50", () => {
    // The case that made this gate disagree with the homeserver in both
    // directions: an open room whose members may write state, and a locked one
    // where only admins may.
    expect(canSetInvitePolicy(levels({ ownLevel: 0, stateDefault: 0 }))).toBe(true);
    expect(canSetInvitePolicy(levels({ ownLevel: 50, stateDefault: 100 }))).toBe(false);
    expect(canSetInvitePolicy(levels({ ownLevel: 100, stateDefault: 100 }))).toBe(true);
  });

  it("requires the power to SEND m.room.power_levels", () => {
    // state_default (50) applies when the room names no level for the event.
    expect(canSetInvitePolicy(levels({ ownLevel: 49 }))).toBe(false);
    expect(canSetInvitePolicy(levels({ ownLevel: 50 }))).toBe(true);
    // …and an explicit entry wins over that default, in both directions.
    expect(canSetInvitePolicy(levels({ ownLevel: 0, events: { "m.room.power_levels": 0 } }))).toBe(
      true,
    );
    expect(
      canSetInvitePolicy(levels({ ownLevel: 50, events: { "m.room.power_levels": 100 } })),
    ).toBe(false);
  });

  it("also requires the CURRENT invite level to be within the viewer's own", () => {
    // The check a single "can I send it?" test misses: a moderator may send the
    // event and still not be allowed to open an admins-only room to everyone.
    expect(canSetInvitePolicy(levels({ ownLevel: 50, invite: 100 }))).toBe(false);
    expect(canSetInvitePolicy(levels({ ownLevel: 100, invite: 100 }))).toBe(true);
  });

  it("is false while the power levels are still loading", () => {
    expect(canSetInvitePolicy(undefined)).toBe(false);
  });
});
