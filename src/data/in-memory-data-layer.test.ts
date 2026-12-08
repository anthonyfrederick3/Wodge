import { describe, it, expect } from "vitest";
import type { MemberDTO, PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import type { SpaceDTO } from "@chat/contracts/dtos/spaces";
import type { AuditEntryDTO } from "@chat/contracts/audit";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "./errors";
import { InMemoryDataLayer } from "./in-memory-data-layer";
import { at } from "../test-utils/at";

/**
 * Direct unit tests for the InMemoryDataLayer. The cross-implementation
 * behaviors are covered by `__contract__/contract.test.ts`; this file fills
 * in coverage for methods the contract suite does not exercise and for the
 * mock's own test helpers.
 */

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function room(id: string, overrides: Partial<RoomDetailDTO> = {}): RoomDetailDTO {
  return {
    id,
    name: id.replace(/^!/, "").split(":")[0] ?? id,
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 100,
    lastActivityTs: Date.now(),
    joinRule: "public",
    historyVisibility: "shared",
    spaceIds: [],
    ...overrides,
  };
}

function powerLevels(overrides: Partial<PowerLevelsDTO> = {}): PowerLevelsDTO {
  return {
    defaultUserLevel: 0,
    events: {},
    users: { [SESSION.userId]: 100 },
    redact: 50,
    invite: 0,
    stateDefault: 50,
    ownLevel: 100,
    ...overrides,
  };
}

function signedIn(): InMemoryDataLayer {
  return new InMemoryDataLayer({ session: SESSION });
}

function isCode(err: unknown, code: DataLayerError["code"]): boolean {
  return DataLayerError.is(err) && err.code === code;
}

describe("InMemoryDataLayer — auth methods not in contract suite", () => {
  it("discoverHomeserver returns the seeded serverInfo", async () => {
    const layer = new InMemoryDataLayer({
      serverInfo: {
        url: "https://discovered.example",
        supportsPassword: true,
        supportsSso: true,
        supportsSlidingSync: true,
        ssoIdentityProviders: [{ id: "agency-sso", name: "Agency SSO" }],
      },
    });
    const info = await layer.discoverHomeserver("agency.example");
    expect(info.url).toBe("https://discovered.example");
    expect(info.ssoIdentityProviders).toHaveLength(1);
  });

  it("loginSsoStart returns an authorize URL and a fresh state token", async () => {
    const layer = new InMemoryDataLayer();
    const a = await layer.loginSsoStart("https://example.org");
    const b = await layer.loginSsoStart("https://example.org");
    expect(a.authorizeUrl).toContain("authorize");
    expect(a.state).not.toBe(b.state);
  });

  it("loginSsoComplete establishes a session for the started state", async () => {
    const layer = new InMemoryDataLayer();
    const { state } = await layer.loginSsoStart("https://example.org");
    const session = await layer.loginSsoComplete(state, "code-y");
    expect(session.userId).toMatch(/^@/);
    await expect(layer.currentSession()).resolves.not.toBeNull();
  });

  it("loginSsoComplete rejects a state that doesn't match the start nonce", async () => {
    const layer = new InMemoryDataLayer();
    await layer.loginSsoStart("https://example.org");
    await expect(layer.loginSsoComplete("wrong-state", "code-y")).rejects.toSatisfy((err) =>
      isCode(err, "InvalidInput"),
    );
  });
});

// The passphrase-derived bootstrap/rotation cross-layer behaviors live in the
// contract suite (weak-reject, rotation supersedes the old key, restore accepts
// the new one). These fill in the branches that suite doesn't reach.
describe("InMemoryDataLayer — recovery passphrase (branches outside the contract)", () => {
  const STRONG = "correct horse battery staple vault 7";

  it("bootstrapEncryption checks the session before the passphrase (weak + signed out → Unsupported)", async () => {
    const layer = new InMemoryDataLayer(); // signed out
    await expect(layer.bootstrapEncryption("weak")).rejects.toSatisfy((err) =>
      isCode(err, "Unsupported"),
    );
  });

  it("changeRecoveryPassphrase rejects Unsupported when signed out", async () => {
    const layer = new InMemoryDataLayer(); // signed out
    await expect(layer.changeRecoveryPassphrase(STRONG)).rejects.toSatisfy((err) =>
      isCode(err, "Unsupported"),
    );
  });

  it("changeRecoveryPassphrase rejects Unsupported before the account is set up (rotation, not fresh setup)", async () => {
    const layer = signedIn(); // signed in, but never bootstrapped
    await expect(layer.changeRecoveryPassphrase(STRONG)).rejects.toSatisfy((err) =>
      isCode(err, "Unsupported"),
    );
  });

  it("changeRecoveryPassphrase mints a NEW escrow distinct from the bootstrap key", async () => {
    const layer = signedIn();
    const boot = await layer.bootstrapEncryption(STRONG);
    const rotated = await layer.changeRecoveryPassphrase(
      "trombone giraffe velvet harbor lantern 9",
    );
    expect(rotated.recoveryKey).toBeTruthy();
    expect(rotated.recoveryKey).not.toBe(boot.recoveryKey);
  });

  it("logout clears superseded-key tracking so a later session can reuse a key string", async () => {
    const layer = signedIn();
    const boot = await layer.bootstrapEncryption(STRONG);
    await layer.changeRecoveryPassphrase("trombone giraffe velvet harbor lantern 9");
    // The bootstrap key is now superseded and no longer restores.
    await expect(layer.restoreEncryption(boot.recoveryKey ?? "")).rejects.toSatisfy((err) =>
      isCode(err, "InvalidInput"),
    );
    // A fresh login must not inherit that superseded set.
    await layer.logout();
    await layer.loginPassword("https://chat.agency.gov", "@alice:agency.gov", "pw");
    await expect(layer.restoreEncryption(boot.recoveryKey ?? "")).resolves.toBeUndefined();
  });
});

describe("InMemoryDataLayer — spaces", () => {
  it("listSpaces rejects without a session", async () => {
    await expect(new InMemoryDataLayer().listSpaces()).rejects.toSatisfy((err) =>
      isCode(err, "NotAuthenticated"),
    );
  });

  it("listSpaces returns all seeded spaces", async () => {
    const layer = signedIn();
    const spaces: SpaceDTO[] = Array.from({ length: 3 }, (_, i) => ({
      id: `!s${String(i)}:server`,
      name: `space-${String(i)}`,
      childCount: 0,
      canManage: false,
    }));
    layer.seed({ spaces });
    const listed = await layer.listSpaces();
    expect(listed).toHaveLength(3);
    expect(listed.map((s) => s.id)).toEqual(["!s0:server", "!s1:server", "!s2:server"]);
  });

  it("createSpace marks the creator as able to manage it in listSpaces", async () => {
    const layer = signedIn();
    await layer.createSpace({ name: "HQ", visibility: "private", invite: [] });
    const spaces = await layer.listSpaces();
    expect(spaces.find((s) => s.name === "HQ")?.canManage).toBe(true);
  });

  it("getSpaceTree returns space + seeded children", async () => {
    const layer = signedIn();
    layer.seed({
      spaces: [{ id: "!s:server", name: "Ops", childCount: 1 }],
      spaceChildren: {
        "!s:server": [{ id: "!r:server", name: "planning", kind: "room", suggested: true }],
      },
    });
    const tree = await layer.getSpaceTree("!s:server");
    expect(tree.space.id).toBe("!s:server");
    expect(tree.children).toHaveLength(1);
    expect(tree.children[0]?.kind).toBe("room");
  });

  it("getSpaceTree returns space with empty children when none seeded", async () => {
    const layer = signedIn();
    layer.seed({ spaces: [{ id: "!s:server", name: "Ops", childCount: 0 }] });
    const tree = await layer.getSpaceTree("!s:server");
    expect(tree.children).toEqual([]);
  });

  it("getSpaceTree rejects with NotFound for unknown space", async () => {
    await expect(signedIn().getSpaceTree("!missing:server")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });
});

describe("InMemoryDataLayer — listRooms filters", () => {
  it("filters rooms by spaceId", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [
        room("!a:server", { spaceIds: ["!space-x:server"] }),
        room("!b:server", { spaceIds: ["!space-y:server"] }),
      ],
    });
    const rooms = await layer.listRooms({ spaceId: "!space-x:server" });
    expect(rooms.map((r) => r.id)).toEqual(["!a:server"]);
  });

  it("filters rooms by case-insensitive name substring", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [
        room("!a:server", { name: "Ops Planning" }),
        room("!b:server", { name: "Engineering" }),
      ],
    });
    const rooms = await layer.listRooms({ search: "ops" });
    expect(rooms.map((r) => r.id)).toEqual(["!a:server"]);
  });
});

describe("InMemoryDataLayer — enableRoomEncryption readiness guard", () => {
  it("rejects (Unsupported) when the account's E2EE isn't fully set up", async () => {
    const layer = signedIn(); // default encryption state: not ready
    layer.seed({ rooms: [room("!a:server")] });
    await expect(layer.enableRoomEncryption("!a:server")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "Unsupported",
    );
  });

  it("succeeds once E2EE is ready", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      encryption: { available: true, crossSigningReady: true, keyBackupEnabled: true },
    });
    await layer.enableRoomEncryption("!a:server");
    expect((await layer.getRoom("!a:server")).encryption).toEqual({
      kind: "e2ee",
      algorithm: "m.megolm.v1.aes-sha2",
    });
  });
});

describe("InMemoryDataLayer — DMs and joins", () => {
  it("listDms returns only DMs", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server", { isDm: false }), room("!b:server", { isDm: true })],
    });
    const dms = await layer.listDms();
    expect(dms.every((r) => r.isDm)).toBe(true);
    expect(dms).toHaveLength(1);
  });

  it("createDm rejects without userId", async () => {
    await expect(signedIn().createDm("")).rejects.toSatisfy((err) => isCode(err, "InvalidInput"));
  });

  it("createDm registers a new DM room flagged isDm", async () => {
    const dm = await signedIn().createDm("@bob:server");
    expect(dm.isDm).toBe(true);
    expect(dm.name).toBe("@bob:server");
  });

  it("createDm emits room.updated so the list refreshes", async () => {
    const layer = signedIn();
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));
    const dm = await layer.createDm("@bob:server");
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe(dm.id);
    expect(dm.isDm).toBe(true);
  });

  it("createDm qualifies a bare localpart with the home domain", async () => {
    // signedIn() session is @alice:agency.gov → domain agency.gov.
    const dm = await signedIn().createDm("bob");
    expect(dm.name).toBe("@bob:agency.gov");
  });

  it("createDm reuses an existing DM with the same user", async () => {
    const layer = signedIn();
    const first = await layer.createDm("@bob:agency.gov");
    const second = await layer.createDm("@bob:agency.gov");
    expect(second.id).toBe(first.id);
  });

  it("joinRoom qualifies a bare name into an alias", async () => {
    const r = await signedIn().joinRoom("general");
    expect(r.id).toBe("#general:agency.gov");
  });

  it("searchPublicRooms filters the seeded directory by term", async () => {
    const layer = signedIn();
    layer.seed({
      publicRooms: [
        { id: "!a:server", name: "Random Chat", memberCount: 9 },
        { id: "!b:server", name: "Engineering", topic: "builds", memberCount: 3 },
      ],
    });
    const hit = await layer.searchPublicRooms("random", null, 50);
    expect(hit.items.map((r) => r.id)).toEqual(["!a:server"]);
    // Empty term returns the whole directory.
    const all = await layer.searchPublicRooms("", null, 50);
    expect(all.items).toHaveLength(2);
  });

  it("joinRoom returns existing room when already known", async () => {
    const layer = signedIn();
    layer.seed({ rooms: [room("!a:server")] });
    const r = await layer.joinRoom("!a:server");
    expect(r.id).toBe("!a:server");
  });

  it("joinRoom synthesizes a fresh room for unknown ids", async () => {
    const r = await signedIn().joinRoom("!new:server");
    expect(r.id).toBe("!new:server");
    expect(r.memberCount).toBe(1);
  });

  it("joinRoom promotes a public-space directory entry into a space", async () => {
    const layer = signedIn();
    layer.seed({ publicSpaces: [{ id: "!field:server", name: "Field Office", memberCount: 3 }] });

    const joined = await layer.joinRoom("!field:server");
    expect(joined).toMatchObject({ id: "!field:server", name: "Field Office", isSpace: true });

    // It now shows in the rail's space list, not as a chat room.
    const spaces = await layer.listSpaces();
    expect(spaces.map((s) => s.id)).toContain("!field:server");
  });

  it("leaveRoom drops the room, timeline, members, and power levels", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      timelines: { "!a:server": [] },
      members: { "!a:server": [] },
      powerLevels: { "!a:server": powerLevels() },
    });
    await layer.leaveRoom("!a:server");
    await expect(layer.getRoom("!a:server")).rejects.toSatisfy((err) => isCode(err, "NotFound"));
  });

  it("joinRoom emits room.updated so the list refreshes", async () => {
    const layer = signedIn();
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));
    const joined = await layer.joinRoom("!new:server");
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe(joined.id);
  });

  it("leaveRoom emits room.removed when the room existed", async () => {
    const layer = signedIn();
    layer.seed({ rooms: [room("!a:server")] });
    const received: EventByType<"room.removed">[] = [];
    layer.subscribe("room.removed", (e) => received.push(e));
    await layer.leaveRoom("!a:server");
    expect(received).toEqual([{ type: "room.removed", roomId: "!a:server" }]);
  });

  it("leaveRoom on an unknown room is a silent no-op (no event)", async () => {
    const layer = signedIn();
    const received: EventByType<"room.removed">[] = [];
    layer.subscribe("room.removed", (e) => received.push(e));
    await expect(layer.leaveRoom("!gone:server")).resolves.toBeUndefined();
    expect(received).toEqual([]);
  });
});

describe("InMemoryDataLayer — getTimeline", () => {
  function evt(id: string, ts: number, plain = "msg"): EventDTO {
    return {
      id,
      roomId: "!a:server",
      senderId: SESSION.userId,
      senderDisplayName: SESSION.displayName,
      ts,
      content: { kind: "text", plain },
      reactions: [],
      status: "sent",
    };
  }

  it("rejects with NotAuthenticated when no session", async () => {
    await expect(new InMemoryDataLayer().getTimeline("!a", null, 10)).rejects.toSatisfy((err) =>
      isCode(err, "NotAuthenticated"),
    );
  });

  it("rejects with InvalidInput when limit <= 0", async () => {
    const layer = signedIn();
    layer.seed({ rooms: [room("!a:server")] });
    await expect(layer.getTimeline("!a:server", null, 0)).rejects.toSatisfy((err) =>
      isCode(err, "InvalidInput"),
    );
  });

  it("rejects with NotFound for unknown room", async () => {
    await expect(signedIn().getTimeline("!missing:server", null, 10)).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("returns most recent N events when before is null", async () => {
    const layer = signedIn();
    const events = [evt("$1", 1), evt("$2", 2), evt("$3", 3), evt("$4", 4)];
    layer.seed({ rooms: [room("!a:server")], timelines: { "!a:server": events } });
    const tl = await layer.getTimeline("!a:server", null, 2);
    expect(tl.events.map((e) => e.id)).toEqual(["$3", "$4"]);
    expect(tl.prevCursor).toBe("$2");
    expect(tl.nextCursor).toBeNull();
  });

  it("pages backward when before is set", async () => {
    const layer = signedIn();
    const events = [evt("$1", 1), evt("$2", 2), evt("$3", 3), evt("$4", 4)];
    layer.seed({ rooms: [room("!a:server")], timelines: { "!a:server": events } });
    const tl = await layer.getTimeline("!a:server", "$3", 2);
    expect(tl.events.map((e) => e.id)).toEqual(["$1", "$2"]);
    expect(tl.prevCursor).toBeNull();
    expect(tl.nextCursor).toBe("$3");
  });

  it("getReadMarker is null until read, then the marked event after markRead", async () => {
    const layer = signedIn();
    const events = [evt("$1", 1), evt("$2", 2), evt("$3", 3)];
    layer.seed({ rooms: [room("!a:server")], timelines: { "!a:server": events } });

    expect(await layer.getReadMarker("!a:server")).toBeNull();
    await layer.markRead("!a:server", "$2");
    expect(await layer.getReadMarker("!a:server")).toBe("$2");
  });

  it("getReadMarker rejects an unknown room with NotFound", async () => {
    await expect(signedIn().getReadMarker("!missing:server")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("treats an unknown 'before' as page from tip", async () => {
    const layer = signedIn();
    const events = [evt("$1", 1), evt("$2", 2)];
    layer.seed({ rooms: [room("!a:server")], timelines: { "!a:server": events } });
    const tl = await layer.getTimeline("!a:server", "$bogus", 10);
    expect(tl.events.map((e) => e.id)).toEqual(["$1", "$2"]);
  });
});

describe("InMemoryDataLayer — edits, redactions, reactions", () => {
  function seedRoomWithMessage(): { layer: InMemoryDataLayer; message: EventDTO } {
    const layer = signedIn();
    const message: EventDTO = {
      id: "$m1",
      roomId: "!a:server",
      senderId: SESSION.userId,
      senderDisplayName: SESSION.displayName,
      ts: 100,
      content: { kind: "text", plain: "hi" },
      reactions: [],
      status: "sent",
    };
    layer.seed({ rooms: [room("!a:server")], timelines: { "!a:server": [message] } });
    return { layer, message };
  }

  it("editMessage rewrites content and stamps editedAt", async () => {
    const { layer } = seedRoomWithMessage();
    const updated = await layer.editMessage("!a:server", "$m1", {
      kind: "text",
      plain: "hello",
    });
    expect((updated.content as { kind: "text"; plain: string }).plain).toBe("hello");
    expect(updated.edit?.editedAt).toBeGreaterThan(0);
    // Pre-edit content is preserved for a future "view original" affordance.
    expect(updated.edit?.original).toEqual({ kind: "text", plain: "hi" });
  });

  it("editMessage emits timeline.edit so the timeline refetches", async () => {
    const { layer } = seedRoomWithMessage();
    const received: EventByType<"timeline.edit">[] = [];
    layer.subscribe("timeline.edit", (e) => received.push(e));
    await layer.editMessage("!a:server", "$m1", { kind: "text", plain: "hello" });
    expect(received).toEqual([
      {
        type: "timeline.edit",
        roomId: "!a:server",
        eventId: "$m1",
        newContent: { kind: "text", plain: "hello" },
      },
    ]);
  });

  it("editMessage rejects unknown event with NotFound", async () => {
    await expect(
      signedIn().editMessage("!a:server", "$bogus", { kind: "text", plain: "x" }),
    ).rejects.toSatisfy((err) => isCode(err, "NotFound"));
  });

  it("redactMessage with reason swaps content to redacted with reason", async () => {
    const { layer } = seedRoomWithMessage();
    await layer.redactMessage("!a:server", "$m1", "policy");
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.content).toEqual({ kind: "redacted", reason: "policy" });
  });

  it("redactMessage emits timeline.redaction so the timeline refetches", async () => {
    const { layer } = seedRoomWithMessage();
    const received: EventByType<"timeline.redaction">[] = [];
    layer.subscribe("timeline.redaction", (e) => received.push(e));
    await layer.redactMessage("!a:server", "$m1", null);
    expect(received).toEqual([{ type: "timeline.redaction", roomId: "!a:server", eventId: "$m1" }]);
  });

  it("redactMessage without reason omits the reason field", async () => {
    const { layer } = seedRoomWithMessage();
    await layer.redactMessage("!a:server", "$m1", null);
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.content).toEqual({ kind: "redacted" });
  });

  it("redactMessage rejects unknown event with NotFound", async () => {
    await expect(signedIn().redactMessage("!a:server", "$bogus", null)).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("addReaction inserts a new emoji reaction", async () => {
    const { layer } = seedRoomWithMessage();
    await layer.addReaction("!a:server", "$m1", "👍");
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.reactions[0]).toMatchObject({ emoji: "👍", count: 1, reactedByMe: true });
  });

  it("addReaction is idempotent when already reacted by me", async () => {
    const { layer } = seedRoomWithMessage();
    await layer.addReaction("!a:server", "$m1", "👍");
    await layer.addReaction("!a:server", "$m1", "👍");
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.reactions[0]?.count).toBe(1);
  });

  it("addReaction joins an existing emoji reaction from another user", async () => {
    const { layer } = seedRoomWithMessage();
    const tl = await layer.getTimeline("!a:server", null, 10);
    tl.events[0]?.reactions.push({
      emoji: "🎉",
      count: 1,
      userIds: ["@bob:server"],
      reactedByMe: false,
    });
    await layer.addReaction("!a:server", "$m1", "🎉");
    const after = await layer.getTimeline("!a:server", null, 10);
    expect(after.events[0]?.reactions[0]?.count).toBe(2);
    expect(after.events[0]?.reactions[0]?.reactedByMe).toBe(true);
  });

  it("addReaction rejects unknown event with NotFound", async () => {
    await expect(signedIn().addReaction("!a:server", "$bogus", "👍")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("removeReaction decrements count and drops at zero", async () => {
    const { layer } = seedRoomWithMessage();
    await layer.addReaction("!a:server", "$m1", "👍");
    await layer.removeReaction("!a:server", "$m1", "👍");
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.reactions).toEqual([]);
  });

  it("removeReaction with no matching emoji is a no-op", async () => {
    const { layer } = seedRoomWithMessage();
    await layer.removeReaction("!a:server", "$m1", "👍");
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.reactions).toEqual([]);
  });

  it("removeReaction rejects unknown event with NotFound", async () => {
    await expect(signedIn().removeReaction("!a:server", "$bogus", "👍")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("addReaction rejects empty emoji with InvalidInput", async () => {
    const { layer } = seedRoomWithMessage();
    await expect(layer.addReaction("!a:server", "$m1", "")).rejects.toSatisfy((err) =>
      isCode(err, "InvalidInput"),
    );
  });

  it("removeReaction rejects empty emoji with InvalidInput", async () => {
    const { layer } = seedRoomWithMessage();
    await expect(layer.removeReaction("!a:server", "$m1", "")).rejects.toSatisfy((err) =>
      isCode(err, "InvalidInput"),
    );
  });

  it("addReaction emits timeline.reaction with the aggregated DTO", async () => {
    const { layer } = seedRoomWithMessage();
    const received: EventByType<"timeline.reaction">[] = [];
    layer.subscribe("timeline.reaction", (e) => received.push(e));
    await layer.addReaction("!a:server", "$m1", "👍");
    expect(received).toEqual([
      {
        type: "timeline.reaction",
        roomId: "!a:server",
        eventId: "$m1",
        reaction: { emoji: "👍", count: 1, userIds: [SESSION.userId], reactedByMe: true },
      },
    ]);
  });

  it("removeReaction emits timeline.reaction with count 0 when the last reaction is removed", async () => {
    const { layer } = seedRoomWithMessage();
    await layer.addReaction("!a:server", "$m1", "👍");
    const received: EventByType<"timeline.reaction">[] = [];
    layer.subscribe("timeline.reaction", (e) => received.push(e));
    await layer.removeReaction("!a:server", "$m1", "👍");
    expect(received).toEqual([
      {
        type: "timeline.reaction",
        roomId: "!a:server",
        eventId: "$m1",
        reaction: { emoji: "👍", count: 0, userIds: [], reactedByMe: false },
      },
    ]);
  });

  const readEvent = (id: string): EventDTO => ({
    id,
    roomId: "!a:server",
    senderId: "@bob:agency.gov",
    senderDisplayName: "Bob",
    ts: 1,
    content: { kind: "text", plain: "hi" },
    reactions: [],
    status: "sent",
  });

  it("markRead clears unread counts on the room", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server", { unread: { total: 5, highlight: 1, notification: 3 } })],
      timelines: { "!a:server": [readEvent("$ev")] },
    });
    await layer.markRead("!a:server", "$ev");
    const r = await layer.getRoom("!a:server");
    expect(r.unread).toEqual({ total: 0, highlight: 0, notification: 0 });
  });

  it("markRead rejects unknown room with NotFound", async () => {
    await expect(signedIn().markRead("!missing", "$ev")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("markRead rejects an unknown event in a known room with NotFound", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      timelines: { "!a:server": [readEvent("$ev")] },
    });
    await expect(layer.markRead("!a:server", "$nope")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("markRead emits room.updated so the list badge refreshes", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server", { unread: { total: 5, highlight: 1, notification: 3 } })],
      timelines: { "!a:server": [readEvent("$ev")] },
    });
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));
    await layer.markRead("!a:server", "$ev");
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe("!a:server");
    expect((await layer.getRoom("!a:server")).unread.total).toBe(0);
  });
});

describe("InMemoryDataLayer — resend / cancel", () => {
  function seedFailed(): InMemoryDataLayer {
    const layer = signedIn();
    const failed: EventDTO = {
      id: "local:t1",
      roomId: "!a:server",
      senderId: SESSION.userId,
      senderDisplayName: SESSION.displayName,
      ts: 100,
      content: { kind: "text", plain: "hi" },
      reactions: [],
      status: "failed",
      txnId: "t1",
      failure: { reason: "offline" },
    };
    layer.seed({ rooms: [room("!a:server")], timelines: { "!a:server": [failed] } });
    return layer;
  }

  it("resendMessage flips the echo to sent and emits timeline.event", async () => {
    const layer = seedFailed();
    const received: EventByType<"timeline.event">[] = [];
    layer.subscribe("timeline.event", (e) => received.push(e));
    await layer.resendMessage("!a:server", "t1");
    expect(received[0]?.event.status).toBe("sent");
    expect(received[0]?.event.failure).toBeUndefined();
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.status).toBe("sent");
  });

  it("cancelMessage removes the echo and emits timeline.event", async () => {
    const layer = seedFailed();
    const received: EventByType<"timeline.event">[] = [];
    layer.subscribe("timeline.event", (e) => received.push(e));
    await layer.cancelMessage("!a:server", "t1");
    expect(received).toHaveLength(1);
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events).toEqual([]);
  });

  it("resendMessage rejects an unknown txn with NotFound", async () => {
    await expect(seedFailed().resendMessage("!a:server", "nope")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("cancelMessage rejects an unknown txn with NotFound", async () => {
    await expect(seedFailed().cancelMessage("!a:server", "nope")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  // A locally-originated *delivered* message keeps its txnId (EventDTO.txnId),
  // so resend/cancel must not match it — that would "resend" or discard a
  // message that already landed.
  function seedSent(): InMemoryDataLayer {
    const layer = signedIn();
    const sent: EventDTO = {
      id: "$server-id",
      roomId: "!a:server",
      senderId: SESSION.userId,
      senderDisplayName: SESSION.displayName,
      ts: 100,
      content: { kind: "text", plain: "delivered" },
      reactions: [],
      status: "sent",
      txnId: "t1",
    };
    layer.seed({ rooms: [room("!a:server")], timelines: { "!a:server": [sent] } });
    return layer;
  }

  it("resendMessage does not match a delivered echo that retains its txnId", async () => {
    const layer = seedSent();
    await expect(layer.resendMessage("!a:server", "t1")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.status).toBe("sent");
  });

  it("cancelMessage does not remove a delivered echo that retains its txnId", async () => {
    const layer = seedSent();
    await expect(layer.cancelMessage("!a:server", "t1")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events).toHaveLength(1);
  });
});

describe("InMemoryDataLayer — search", () => {
  it("returns empty page on empty query", async () => {
    const page = await signedIn().search(
      { raw: "  ", scope: { kind: "global" }, sort: "recent" },
      null,
      10,
    );
    expect(page.items).toEqual([]);
  });

  it("rejects with InvalidInput on bad limit", async () => {
    await expect(
      signedIn().search({ raw: "hello", scope: { kind: "global" }, sort: "recent" }, null, 0),
    ).rejects.toSatisfy((err) => isCode(err, "InvalidInput"));
  });

  it("matches plain text contents", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server", { name: "Ops" })],
      timelines: {
        "!a:server": [
          {
            id: "$1",
            roomId: "!a:server",
            senderId: SESSION.userId,
            senderDisplayName: SESSION.displayName,
            ts: 1,
            content: { kind: "text", plain: "hello world" },
            reactions: [],
            status: "sent",
          },
          {
            id: "$2",
            roomId: "!a:server",
            senderId: SESSION.userId,
            senderDisplayName: SESSION.displayName,
            ts: 2,
            content: { kind: "text", plain: "different" },
            reactions: [],
            status: "sent",
          },
        ],
      },
    });
    const page = await layer.search(
      { raw: "hello", scope: { kind: "global" }, sort: "recent" },
      null,
      10,
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.eventId).toBe("$1");
  });

  it("searches ENCRYPTED rooms' content like any other (Web parity, M5 slice 7)", async () => {
    // The Web layer serves encrypted-room content from its client-side index
    // (the server only sees ciphertext); the mock's plain scan must make the
    // same promise so UI built against it behaves like production.
    const layer = signedIn();
    layer.seed({
      rooms: [
        room("!enc:server", {
          name: "Vault",
          encryption: { kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" },
        }),
      ],
      timelines: {
        "!enc:server": [
          {
            id: "$sec",
            roomId: "!enc:server",
            senderId: SESSION.userId,
            senderDisplayName: SESSION.displayName,
            ts: 1,
            content: { kind: "text", plain: "the secret plan" },
            reactions: [],
            status: "sent",
          },
        ],
      },
    });
    const page = await layer.search(
      { raw: "secret", scope: { kind: "room", id: "!enc:server" }, sort: "recent" },
      null,
      10,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$sec"]);
  });

  it("narrows a space-kind scope to the space's direct children (Web parity)", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!in:server", { name: "Inside" }), room("!out:server", { name: "Outside" })],
      spaces: [{ id: "!space:server", name: "Ops", childCount: 1 }],
      spaceChildren: {
        "!space:server": [{ id: "!in:server", name: "Inside", kind: "room", suggested: false }],
      },
      timelines: {
        "!in:server": [
          {
            id: "$in",
            roomId: "!in:server",
            senderId: SESSION.userId,
            senderDisplayName: SESSION.displayName,
            ts: 1,
            content: { kind: "text", plain: "budget inside" },
            reactions: [],
            status: "sent",
          },
        ],
        "!out:server": [
          {
            id: "$out",
            roomId: "!out:server",
            senderId: SESSION.userId,
            senderDisplayName: SESSION.displayName,
            ts: 2,
            content: { kind: "text", plain: "budget outside" },
            reactions: [],
            status: "sent",
          },
        ],
      },
    });

    const scoped = await layer.search(
      { raw: "budget", scope: { kind: "space", id: "!space:server" }, sort: "recent" },
      null,
      10,
    );
    expect(scoped.items.map((h) => h.eventId)).toEqual(["$in"]);

    // An unknown space names nothing we know → no results, never a match-all.
    const unknown = await layer.search(
      { raw: "budget", scope: { kind: "space", id: "!missing:server" }, sort: "recent" },
      null,
      10,
    );
    expect(unknown.items).toEqual([]);
  });

  it("filters by room scope", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server"), room("!b:server")],
      timelines: {
        "!a:server": [
          {
            id: "$a",
            roomId: "!a:server",
            senderId: SESSION.userId,
            senderDisplayName: SESSION.displayName,
            ts: 1,
            content: { kind: "text", plain: "hello a" },
            reactions: [],
            status: "sent",
          },
        ],
        "!b:server": [
          {
            id: "$b",
            roomId: "!b:server",
            senderId: SESSION.userId,
            senderDisplayName: SESSION.displayName,
            ts: 2,
            content: { kind: "text", plain: "hello b" },
            reactions: [],
            status: "sent",
          },
        ],
      },
    });
    const page = await layer.search(
      { raw: "hello", scope: { kind: "room", id: "!a:server" }, sort: "recent" },
      null,
      10,
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.roomId).toBe("!a:server");
  });

  function searchLayer(): InMemoryDataLayer {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server", { name: "Ops" })],
      timelines: {
        "!a:server": [
          {
            id: "$alice",
            roomId: "!a:server",
            senderId: "@alice:server",
            senderDisplayName: "Alice",
            ts: Date.parse("2026-05-10T00:00:00Z"),
            content: { kind: "text", plain: "deploy rolled back cleanly" },
            reactions: [],
            status: "sent",
          },
          {
            id: "$bob",
            roomId: "!a:server",
            senderId: "@bob:server",
            senderDisplayName: "Bob",
            ts: Date.parse("2026-06-10T00:00:00Z"),
            content: { kind: "text", plain: "see https://runbook.example/deploy" },
            reactions: [],
            status: "sent",
          },
        ],
      },
    });
    return layer;
  }

  const GLOBAL = { kind: "global" as const };

  it("filters by sender (from:)", async () => {
    const page = await searchLayer().search(
      { raw: "from:alice deploy", scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$alice"]);
  });

  it("filters by date range (after:/before:)", async () => {
    const page = await searchLayer().search(
      { raw: "deploy after:2026-06-01", scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$bob"]);
  });

  it("matches a quoted phrase but not the scattered words", async () => {
    const hit = await searchLayer().search(
      { raw: '"rolled back"', scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(hit.items.map((h) => h.eventId)).toEqual(["$alice"]);
    const miss = await searchLayer().search(
      { raw: '"back rolled"', scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(miss.items).toEqual([]);
  });

  it("falls back to typo-tolerant matches when an exact search finds nothing", async () => {
    // "deploi" has no exact hit, but it's one edit from "deploy" in both rows.
    const page = await searchLayer().search(
      { raw: "deploi", scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(page.items.map((h) => h.eventId).sort()).toEqual(["$alice", "$bob"]);
    expect(page.items.every((h) => h.fuzzy === true)).toBe(true);
  });

  it("does not fall back to fuzzy when the exact search has hits", async () => {
    const page = await searchLayer().search(
      { raw: "deploy", scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((h) => h.fuzzy === undefined)).toBe(true);
  });

  it("filters by has:link", async () => {
    const page = await searchLayer().search(
      { raw: "has:link", scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$bob"]);
  });

  it("returns nothing (not match-all) when in:/in-space names no known room/space", async () => {
    const layer = searchLayer();
    // The filter resolves to no rooms — never a silent match-all.
    expect(
      (await layer.search({ raw: "in:#wrong", scope: GLOBAL, sort: "recent" }, null, 10)).items,
    ).toEqual([]);
    expect(
      (await layer.search({ raw: "deploy in:#wrong", scope: GLOBAL, sort: "recent" }, null, 10))
        .items,
    ).toEqual([]);
    expect(
      (await layer.search({ raw: 'in-space:"Nope"', scope: GLOBAL, sort: "recent" }, null, 10))
        .items,
    ).toEqual([]);
  });

  function textEvent(id: string, roomId: string, plain: string): EventDTO {
    return {
      id,
      roomId,
      senderId: "@alice:server",
      senderDisplayName: "Alice",
      ts: 1,
      content: { kind: "text", plain },
      reactions: [],
      status: "sent",
    };
  }

  it("scopes results to a room named by in:", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!ops:server", { name: "Ops" }), room("!hr:server", { name: "HR" })],
      timelines: {
        "!ops:server": [textEvent("$o", "!ops:server", "deploy plan")],
        "!hr:server": [textEvent("$h", "!hr:server", "deploy plan")],
      },
    });
    const page = await layer.search(
      { raw: "deploy in:Ops", scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$o"]);
  });

  it("scopes results to a space's rooms named by in-space:", async () => {
    const layer = signedIn();
    layer.seed({
      spaces: [{ id: "!eng:server", name: "Engineering", childCount: 1 }],
      spaceChildren: {
        "!eng:server": [{ id: "!ops:server", name: "Ops", kind: "room", suggested: false }],
      },
      rooms: [room("!ops:server", { name: "Ops" }), room("!hr:server", { name: "HR" })],
      timelines: {
        "!ops:server": [textEvent("$o", "!ops:server", "deploy plan")],
        "!hr:server": [textEvent("$h", "!hr:server", "deploy plan")],
      },
    });
    const page = await layer.search(
      { raw: "deploy in-space:Engineering", scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(page.items.map((h) => h.eventId)).toEqual(["$o"]);
  });

  it("ANDs in: and in-space: — a room outside the named space is excluded", async () => {
    const layer = signedIn();
    layer.seed({
      spaces: [{ id: "!eng:server", name: "Engineering", childCount: 1 }],
      // Engineering contains Ops, but NOT HR.
      spaceChildren: {
        "!eng:server": [{ id: "!ops:server", name: "Ops", kind: "room", suggested: false }],
      },
      rooms: [room("!ops:server", { name: "Ops" }), room("!hr:server", { name: "HR" })],
      timelines: {
        "!ops:server": [textEvent("$o", "!ops:server", "deploy plan")],
        "!hr:server": [textEvent("$h", "!hr:server", "deploy plan")],
      },
    });
    // HR is a real room but not inside Engineering → the AND yields nothing.
    const page = await layer.search(
      { raw: "deploy in:HR in-space:Engineering", scope: GLOBAL, sort: "recent" },
      null,
      10,
    );
    expect(page.items).toEqual([]);
  });
});

describe("InMemoryDataLayer — admin", () => {
  function adminLayer(): InMemoryDataLayer {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: {
        "!a:server": [
          {
            userId: "@bob:server",
            displayName: "Bob",
            powerLevel: 0,
            role: "member",
            presence: "online",
          } satisfies MemberDTO,
        ],
      },
    });
    return layer;
  }

  it("listMembers rejects with NotFound for unknown room", async () => {
    await expect(signedIn().listMembers("!missing", null, 50)).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("listMembers returns seeded members", async () => {
    const page = await adminLayer().listMembers("!a:server", null, 50);
    expect(page.items[0]?.userId).toBe("@bob:server");
  });

  it("getPowerLevels rejects with NotFound for unknown room", async () => {
    await expect(signedIn().getPowerLevels("!missing")).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("getPowerLevels returns seeded levels", async () => {
    const pl = await adminLayer().getPowerLevels("!a:server");
    expect(pl.ownLevel).toBe(100);
  });

  it("setPowerLevel updates the member's role/power in listMembers and emits room.updated", async () => {
    const layer = adminLayer();
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    await layer.setPowerLevel("!a:server", "@bob:server", 50);

    const page = await layer.listMembers("!a:server", null, 50);
    const bob = page.items.find((m) => m.userId === "@bob:server");
    expect(bob?.powerLevel).toBe(50);
    expect(bob?.role).toBe("moderator");
    expect(await layer.getPowerLevels("!a:server")).toMatchObject({
      users: { "@bob:server": 50 },
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe("!a:server");
  });

  it("setInvitePowerLevel round-trips through getPowerLevels and emits a permission change", async () => {
    const layer = adminLayer();
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));

    await layer.setInvitePowerLevel("!a:server", 50);

    expect((await layer.getPowerLevels("!a:server")).invite).toBe(50);
    expect(received[0]?.changed).toBe("permissions");
  });

  it("setInvitePowerLevel leaves the rest of the power levels intact", async () => {
    // Same discipline the real adapters owe: this record is the room's whole
    // moderation model, not a bag holding one setting.
    const layer = adminLayer();
    await layer.setInvitePowerLevel("!a:server", 100);
    expect(await layer.getPowerLevels("!a:server")).toMatchObject({
      users: { [SESSION.userId]: 100 },
      redact: 50,
      ownLevel: 100,
    });
  });

  it("setInvitePowerLevel refuses a caller who cannot rewrite power levels", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!b:server")],
      // A plain member: below the state_default bar for m.room.power_levels.
      powerLevels: { "!b:server": powerLevels({ users: {}, ownLevel: 0 }) },
    });
    await expect(layer.setInvitePowerLevel("!b:server", 100)).rejects.toSatisfy((err) =>
      isCode(err, "Forbidden"),
    );
  });

  it("setInvitePowerLevel refuses a level above the caller's own", async () => {
    // The second of the two room-version checks: a moderator who may send
    // m.room.power_levels still cannot set a floor that outranks them.
    const layer = signedIn();
    layer.seed({
      rooms: [room("!c:server")],
      powerLevels: {
        "!c:server": powerLevels({ users: { [SESSION.userId]: 50 }, ownLevel: 50 }),
      },
    });
    await expect(layer.setInvitePowerLevel("!c:server", 100)).rejects.toSatisfy((err) =>
      isCode(err, "Forbidden"),
    );
    // …but the levels within reach still go through.
    await layer.setInvitePowerLevel("!c:server", 50);
    expect((await layer.getPowerLevels("!c:server")).invite).toBe(50);
  });

  it("setInvitePowerLevel rejects an unknown room with NotFound", async () => {
    await expect(signedIn().setInvitePowerLevel("!missing", 50)).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("kickMember removes the member when authorized", async () => {
    const layer = adminLayer();
    await layer.kickMember("!a:server", "@bob:server", "spam");
    const page = await layer.listMembers("!a:server", null, 50);
    expect(page.items.find((m) => m.userId === "@bob:server")).toBeUndefined();
  });

  it("banMember moves the user into listBannedMembers; unban removes them", async () => {
    const layer = adminLayer();
    await layer.banMember("!a:server", "@bob:server", null);
    // No longer a joined member…
    const joined = await layer.listMembers("!a:server", null, 50);
    expect(joined.items.find((m) => m.userId === "@bob:server")).toBeUndefined();
    // …and now appears in the banned list with its display name.
    let banned = await layer.listBannedMembers("!a:server", null, 50);
    expect(banned.items.map((m) => m.userId)).toEqual(["@bob:server"]);
    expect(banned.items[0]?.displayName).toBe("Bob");

    await layer.unbanMember("!a:server", "@bob:server");
    banned = await layer.listBannedMembers("!a:server", null, 50);
    expect(banned.items).toEqual([]);
  });

  it("unbanMember emits room.updated so the banned list refreshes", async () => {
    const layer = adminLayer();
    await layer.banMember("!a:server", "@bob:server", null);
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));
    await layer.unbanMember("!a:server", "@bob:server");
    expect(received).toHaveLength(1);
  });

  it("banMember emits room.updated only after the banned list is updated", async () => {
    // Regression: the router refetches listBannedMembers on room.updated, so the
    // banned user must already be present when the event fires. Snapshot the
    // banned list at emit time (listBannedMembers reads state synchronously).
    const layer = adminLayer();
    const snapshots: Promise<{ items: MemberDTO[] }>[] = [];
    layer.subscribe("room.updated", () => {
      snapshots.push(layer.listBannedMembers("!a:server", null, 50));
    });
    await layer.banMember("!a:server", "@bob:server", null);
    expect(snapshots).toHaveLength(1);
    const page = await at(snapshots);
    expect(page.items.map((m) => m.userId)).toContain("@bob:server");
  });

  it("listBannedMembers rejects an unknown room with NotFound", async () => {
    await expect(signedIn().listBannedMembers("!missing", null, 50)).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("kickMember emits room.updated so the member panel refreshes", async () => {
    const layer = adminLayer();
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));
    await layer.kickMember("!a:server", "@bob:server", null);
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe("!a:server");
  });

  it("banMember emits room.updated so the member panel refreshes", async () => {
    const layer = adminLayer();
    const received: EventByType<"room.updated">[] = [];
    layer.subscribe("room.updated", (e) => received.push(e));
    await layer.banMember("!a:server", "@bob:server", null);
    expect(received).toHaveLength(1);
    expect(received[0]?.roomId).toBe("!a:server");
  });

  it("kickMember rejects with Forbidden when ownLevel < 50", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels({ ownLevel: 0 }) },
    });
    await expect(layer.kickMember("!a:server", "@bob:server", null)).rejects.toSatisfy((err) =>
      isCode(err, "Forbidden"),
    );
  });

  it("banMember requires power level 100", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels({ ownLevel: 50 }) },
    });
    await expect(layer.banMember("!a:server", "@bob:server", null)).rejects.toSatisfy((err) =>
      isCode(err, "Forbidden"),
    );
  });

  it("unbanMember requires power level 100", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels({ ownLevel: 50 }) },
    });
    await expect(layer.unbanMember("!a:server", "@bob:server")).rejects.toSatisfy((err) =>
      isCode(err, "Forbidden"),
    );
  });

  it("redactEvent rejects with NotFound when room is unknown", async () => {
    await expect(signedIn().redactEvent("!missing", "$1", null)).rejects.toSatisfy((err) =>
      isCode(err, "NotFound"),
    );
  });

  it("redactEvent redacts the underlying message", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      timelines: {
        "!a:server": [
          {
            id: "$m1",
            roomId: "!a:server",
            senderId: SESSION.userId,
            senderDisplayName: SESSION.displayName,
            ts: 1,
            content: { kind: "text", plain: "x" },
            reactions: [],
            status: "sent",
          },
        ],
      },
    });
    await layer.redactEvent("!a:server", "$m1", "policy");
    const tl = await layer.getTimeline("!a:server", null, 10);
    expect(tl.events[0]?.content).toEqual({ kind: "redacted", reason: "policy" });
  });

  it("getAuditLog returns all entries when roomId is null", async () => {
    const layer = signedIn();
    const entries: AuditEntryDTO[] = [
      {
        ts: "2026-06-25T00:00:00.000Z",
        version: 1,
        requestId: "r1",
        actor: { userId: SESSION.userId, deviceId: SESSION.deviceId },
        action: "ban_member",
        result: "success",
        sessionId: "s1",
        prevHash: "sha256:0",
        target: { roomId: "!a:server" },
      },
      {
        ts: "2026-06-25T00:00:01.000Z",
        version: 1,
        requestId: "r2",
        actor: { userId: SESSION.userId, deviceId: SESSION.deviceId },
        action: "login",
        result: "success",
        sessionId: "s1",
        prevHash: "sha256:0",
      },
    ];
    layer.seed({ auditLog: entries });
    const all = await layer.getAuditLog(null, null, 50);
    expect(all.items).toHaveLength(2);
  });

  it("getAuditLog filters by roomId via the target field", async () => {
    const layer = signedIn();
    layer.seed({
      auditLog: [
        {
          ts: "2026-06-25T00:00:00.000Z",
          version: 1,
          requestId: "r1",
          actor: { userId: SESSION.userId, deviceId: SESSION.deviceId },
          action: "ban_member",
          result: "success",
          sessionId: "s1",
          prevHash: "sha256:0",
          target: { roomId: "!a:server" },
        },
        {
          ts: "2026-06-25T00:00:01.000Z",
          version: 1,
          requestId: "r2",
          actor: { userId: SESSION.userId, deviceId: SESSION.deviceId },
          action: "login",
          result: "success",
          sessionId: "s1",
          prevHash: "sha256:0",
        },
      ],
    });
    const filtered = await layer.getAuditLog("!a:server", null, 50);
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]?.action).toBe("ban_member");
  });
});

describe("InMemoryDataLayer — seed branches", () => {
  it("seeds capabilities incrementally", () => {
    const layer = new InMemoryDataLayer();
    layer.seed({ capabilities: { tantivySearch: true } });
    expect(layer.capabilities().tantivySearch).toBe(true);
    expect(layer.capabilities().nativePush).toBe(false);
  });

  it("replaces session when explicitly seeded to null", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({ session: null });
    await expect(layer.currentSession()).resolves.toBeNull();
  });

  it("seeds pushStatus", async () => {
    const layer = new InMemoryDataLayer();
    layer.seed({
      pushStatus: { enabled: true, platform: "android", lastRegisteredAt: 123 },
    });
    await expect(layer.pushStatus()).resolves.toMatchObject({ enabled: true, platform: "android" });
  });
});

describe("InMemoryDataLayer global account data", () => {
  it("round-trips per user and answers null before anything was written", async () => {
    const layer = signedIn();
    await expect(layer.getGlobalAccountData("us.example.thing")).resolves.toBeNull();

    await layer.setGlobalAccountData("us.example.thing", { mxc: "mxc://x/1", itemCount: 3 });
    await expect(layer.getGlobalAccountData("us.example.thing")).resolves.toEqual({
      mxc: "mxc://x/1",
      itemCount: 3,
    });

    // Replaced whole, never merged: Matrix account data has no merge.
    await layer.setGlobalAccountData("us.example.thing", { mxc: "mxc://x/2" });
    await expect(layer.getGlobalAccountData("us.example.thing")).resolves.toEqual({
      mxc: "mxc://x/2",
    });
  });

  it("emits account_data.updated when global account data is written", async () => {
    const layer = signedIn();
    const seen: string[] = [];
    layer.subscribe("account_data.updated", (e) => seen.push(e.eventType));
    await layer.setGlobalAccountData("us.teambespin.chat.channel_sections", { version: 1 });
    expect(seen).toEqual(["us.teambespin.chat.channel_sections"]);
  });
});

describe("InMemoryDataLayer.boardSyncTicket", () => {
  it("returns a deterministic ticket for a board in a known room", async () => {
    // Deterministic so a contract test can assert a VALUE rather than a shape.
    const layer = signedIn();
    layer.seed({ rooms: [room("!a:server")] });
    expect(await layer.boardSyncTicket("!a:server|abc")).toBe("in-memory-ticket:!a:server|abc");
  });

  it("rejects an id that is not a board id", async () => {
    // The board id names the room whose access control applies, so a boundary
    // that cannot be determined is refused rather than guessed at.
    const layer = signedIn();
    layer.seed({ rooms: [room("!a:server")] });
    for (const bad of ["no-separator", "|abc", "!a:server|", "!a:server|a|b"]) {
      await expect(layer.boardSyncTicket(bad)).rejects.toSatisfy((e: unknown) =>
        isCode(e, "InvalidInput"),
      );
    }
  });

  it("rejects for a board in a room the user is not in", async () => {
    // The mint is the first authorisation point: this rejection is how a user
    // finds out, rather than through a socket that closes mid-handshake.
    const layer = signedIn();
    await expect(layer.boardSyncTicket("!unknown:server|abc")).rejects.toSatisfy((e: unknown) =>
      isCode(e, "NotFound"),
    );
  });

  it("rejects without a session", async () => {
    const layer = new InMemoryDataLayer();
    await expect(layer.boardSyncTicket("!a:server|abc")).rejects.toSatisfy((e: unknown) =>
      isCode(e, "NotAuthenticated"),
    );
  });
});

const member = (userId: string): MemberDTO => ({
  userId,
  displayName: userId,
  powerLevel: 0,
  role: "member",
  presence: "offline",
});

describe("InMemoryDataLayer.getMembership stays coherent with its own mutations", () => {
  // The fake must not disagree with itself: a user moved by one method and read
  // by another has to show the state both real adapters would answer.
  it("reads an invited user as invited, not joined", async () => {
    const layer = signedIn();
    layer.seed({ rooms: [room("!a:server")], powerLevels: { "!a:server": powerLevels() } });
    await layer.inviteUser("!a:server", "@bob:server");
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("invite");
  });

  it("does not demote a joined user to invited on a duplicate invite", async () => {
    // Re-inviting a joined user is a no-op on a real homeserver. Overwriting the
    // held state would report an invite the server never sent.
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: { "!a:server": [{ ...member("@bob:server"), membership: "join" }] },
    });
    await layer.inviteUser("!a:server", "@bob:server");
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("join");
  });

  it("does not mark a joined user as left when an unban changes nothing", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: { "!a:server": [{ ...member("@bob:server"), membership: "join" }] },
    });
    await layer.unbanMember("!a:server", "@bob:server");
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("join");
  });

  it("moves a user who left back to invited on a re-invite", async () => {
    // Leaving is not permanent: a real homeserver accepts an invite for a user
    // whose membership is leave, and a guard keyed on list presence alone would
    // suppress exactly this transition.
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: { "!a:server": [member("@bob:server")] },
    });
    await layer.kickMember("!a:server", "@bob:server", null);
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("leave");
    await layer.inviteUser("!a:server", "@bob:server");
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("invite");
  });

  it("re-invites a member the room still lists but who has left", async () => {
    // The case that tells the RECORD apart from the list: a seeded member whose
    // membership is leave stays listed (fixtures keep them visible), and a guard
    // reading the list alone calls them joined and suppresses the re-invite.
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: { "!a:server": [{ ...member("@bob:server"), membership: "leave" }] },
    });
    await layer.inviteUser("!a:server", "@bob:server");
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("invite");
  });

  it("does not list a banned user over a refused invite", async () => {
    // The refused invite must change neither the record nor the LIST, or
    // listMembers shows a user getMembership and listBannedMembers both call
    // banned.
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: { "!a:server": [member("@bob:server")] },
    });
    await layer.banMember("!a:server", "@bob:server", null);
    await layer.inviteUser("!a:server", "@bob:server");
    const page = await layer.listMembers("!a:server", null, 50);
    expect(page.items.map((m) => m.userId)).not.toContain("@bob:server");
  });

  it("does not record an invite over a ban", async () => {
    // A homeserver rejects the invite until the ban is lifted; the permissive
    // mock swallows the rejection but must not invent the transition.
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: { "!a:server": [member("@bob:server")] },
    });
    await layer.banMember("!a:server", "@bob:server", null);
    await layer.inviteUser("!a:server", "@bob:server");
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("ban");
  });

  it("reads a kicked user as left", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: { "!a:server": [member("@bob:server")] },
    });
    await layer.kickMember("!a:server", "@bob:server", null);
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("leave");
  });

  it("reads a banned-then-unbanned user as left, not absent", async () => {
    const layer = signedIn();
    layer.seed({
      rooms: [room("!a:server")],
      powerLevels: { "!a:server": powerLevels() },
      members: { "!a:server": [member("@bob:server")] },
    });
    await layer.banMember("!a:server", "@bob:server", null);
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("ban");
    await layer.unbanMember("!a:server", "@bob:server");
    expect(await layer.getMembership("!a:server", "@bob:server")).toBe("leave");
  });
});
