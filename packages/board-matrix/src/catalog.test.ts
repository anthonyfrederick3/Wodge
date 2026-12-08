import type { PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import type { BoardEventContentDTO } from "@chat/contracts/dtos/rooms";
import { boardCapabilitiesFor } from "@chat/contracts/boards/capability";
import { createBoardCatalog, scopeOf, type BoardCatalogDeps } from "./catalog";
import { at } from "./test-at";

const ROOM = "!room:example.org";
const ME = "@alice:example.org";

/**
 * A fake of the BOARD SLICE of `MatrixDataLayer`, not a bespoke store.
 *
 * The catalogue consumes that layer, so the double presents the same methods —
 * otherwise these tests would pass against a shape the real dependency does not
 * have. Task 8's conformance suite already holds the real adapters to the
 * behaviour modelled here.
 */
const fakeDataLayer = (
  options: { enabled?: boolean; ownLevel?: number; powerLevelsEvent?: number } = {},
) => {
  const { enabled = true, ownLevel = 0, powerLevelsEvent } = options;
  const boards = new Map<string, Map<string, BoardEventContentDTO>>();
  const thumbnails = new Map<string, Map<string, { uri: string; updatedAt: number }>>();
  const enabledRooms = new Set<string>(enabled ? [ROOM, "!a:example.org", "!b:example.org"] : []);
  const watchers = new Map<string, Set<() => void>>();

  const deps: BoardCatalogDeps & {
    boards: typeof boards;
    thumbnails: typeof thumbnails;
    enabledRooms: Set<string>;
    /** Simulates the room change that a write comes back down as. */
    syncArrives: (roomId: string) => void;
    watcherCount: (roomId: string) => number;
  } = {
    boards,
    thumbnails,
    enabledRooms,
    syncArrives: (roomId) => {
      for (const handler of [...(watchers.get(roomId) ?? [])]) handler();
    },
    watcherCount: (roomId) => watchers.get(roomId)?.size ?? 0,
    // A real fan-out: the catalogue's subscription is what makes a created
    // board appear, so a stubbed no-op here would hide the regression.
    watchRoom: (roomId, handler) => {
      const forRoom = watchers.get(roomId) ?? new Set<() => void>();
      forRoom.add(handler);
      watchers.set(roomId, forRoom);
      return () => {
        forRoom.delete(handler);
      };
    },
    listBoardEvents: (roomId) =>
      Promise.resolve(
        [...(boards.get(roomId) ?? new Map<string, BoardEventContentDTO>()).entries()].map(
          ([boardId, content]) => ({ boardId, content }),
        ),
      ),
    putBoardEvent: (roomId, boardId, content) => {
      const room = boards.get(roomId) ?? new Map<string, BoardEventContentDTO>();
      room.set(boardId, content);
      boards.set(roomId, room);
      return Promise.resolve();
    },
    listBoardThumbnails: (roomId) =>
      Promise.resolve(
        [
          ...(
            thumbnails.get(roomId) ?? new Map<string, { uri: string; updatedAt: number }>()
          ).entries(),
        ].map(([boardId, content]) => ({ boardId, content })),
      ),
    putBoardThumbnail: (roomId, boardId, content) => {
      const room = thumbnails.get(roomId) ?? new Map<string, typeof content>();
      room.set(boardId, content);
      thumbnails.set(roomId, room);
      return Promise.resolve();
    },
    boardsEnabled: (roomId) => Promise.resolve(enabledRooms.has(roomId)),
    canEnableBoards: () => Promise.resolve(ownLevel >= (powerLevelsEvent ?? 50)),
    enableBoards: (roomId) => {
      enabledRooms.add(roomId);
      return Promise.resolve();
    },
    getPowerLevels: (): Promise<PowerLevelsDTO> =>
      Promise.resolve({
        defaultUserLevel: 0,
        events: powerLevelsEvent === undefined ? {} : { "m.room.power_levels": powerLevelsEvent },
        users: {},
        redact: 50,
        invite: 0,
        stateDefault: 50,
        ownLevel,
      }),
    currentUserId: () => ME,
  };
  return deps;
};

let clock = 1_700_000_000_000;
const tick = () => (clock += 1);
let ids = 0;
/** Deterministic id stub; production uses crypto.randomUUID(). */
const nextId = () => `id-${String((ids += 1))}`;
const catalogOf = (deps: BoardCatalogDeps) =>
  createBoardCatalog(deps, { now: tick, newId: nextId });

describe("board catalogue", () => {
  it("returns no boards for a conversation with none", async () => {
    const catalog = catalogOf(fakeDataLayer());
    expect(await catalog.list("!empty:example.org")).toEqual([]);
  });

  it("lists a created board", async () => {
    const catalog = catalogOf(fakeDataLayer());
    const created = await catalog.create(ROOM, "jam", "Kickoff");
    const listed = await catalog.list(ROOM);
    expect(listed.map((b) => b.boardId)).toContain(created.boardId);
    expect(listed[0]).toMatchObject({
      title: "Kickoff",
      kind: "jam",
      lifecycle: "active",
      scopeId: ROOM,
      createdBy: ME,
    });
  });

  it("scopes boards to their conversation", async () => {
    const catalog = catalogOf(fakeDataLayer());
    await catalog.create("!a:example.org", "jam", "A");
    expect(await catalog.list("!b:example.org")).toEqual([]);
  });

  it("reflects a rename", async () => {
    const catalog = catalogOf(fakeDataLayer());
    const b = await catalog.create(ROOM, "design", "Before");
    await catalog.rename(b.boardId, "After");
    expect((await catalog.list(ROOM))[0]?.title).toBe("After");
  });

  it("survives a rename, because the thumbnail is its own event", async () => {
    const deps = fakeDataLayer();
    const catalog = catalogOf(deps);
    const b = await catalog.create(ROOM, "jam", "Before");
    await deps.putBoardThumbnail(ROOM, b.boardId, { uri: "mxc://thumb", updatedAt: 1 });

    await catalog.rename(b.boardId, "After");
    // Renaming rewrites the catalogue entry wholesale; the thumbnail is in a
    // different event, so it cannot be collateral damage.
    const [listed] = await catalog.list(ROOM);
    expect(listed?.title).toBe("After");
    expect(listed?.thumbnailUri).toBe("mxc://thumb");
  });

  it("does not let a thumbnail write undo a concurrent rename", async () => {
    const deps = fakeDataLayer();
    const catalog = catalogOf(deps);
    const b = await catalog.create(ROOM, "jam", "Before");

    // Another client renames; this client then records a thumbnail it began
    // capturing before the rename.
    await catalog.rename(b.boardId, "Renamed elsewhere");
    await deps.putBoardThumbnail(ROOM, b.boardId, { uri: "mxc://late", updatedAt: 2 });

    const [listed] = await catalog.list(ROOM);
    // A read-modify-write of the catalogue entry would have restored "Before".
    expect(listed?.title).toBe("Renamed elsewhere");
    expect(listed?.thumbnailUri).toBe("mxc://late");
  });

  it("bumps updatedAt but not createdAt on rename", async () => {
    const catalog = catalogOf(fakeDataLayer());
    const b = await catalog.create(ROOM, "jam", "Before");
    await catalog.rename(b.boardId, "After");
    const listed = at(await catalog.list(ROOM));
    expect(listed.createdAt).toBe(b.createdAt);
    expect(listed.updatedAt).toBeGreaterThan(b.updatedAt);
  });

  it("excludes archived boards from the listing", async () => {
    const catalog = catalogOf(fakeDataLayer());
    const b = await catalog.create(ROOM, "jam", "Old");
    await catalog.archive(b.boardId);
    expect(await catalog.list(ROOM)).toEqual([]);
  });

  it("archives by lifecycle rather than deleting the entry", async () => {
    const deps = fakeDataLayer();
    const catalog = catalogOf(deps);
    const b = await catalog.create(ROOM, "jam", "Old");
    await catalog.archive(b.boardId);
    // The record survives — archiving must not destroy history.
    expect(deps.boards.get(ROOM)?.get(b.boardId)?.lifecycle).toBe("archived");
  });

  it("gives two boards in one room distinct ids", async () => {
    const catalog = catalogOf(fakeDataLayer());
    const first = await catalog.create(ROOM, "jam", "One");
    const second = await catalog.create(ROOM, "jam", "Two");
    expect(second.boardId).not.toBe(first.boardId);
    expect((await catalog.list(ROOM)).map((b) => b.title).sort()).toEqual(["One", "Two"]);
  });

  it("does not reuse an id after a board is archived", async () => {
    const catalog = catalogOf(fakeDataLayer());
    const first = await catalog.create(ROOM, "jam", "One");
    await catalog.archive(first.boardId);
    const second = await catalog.create(ROOM, "jam", "Two");
    // A count-seeded id must skip ids still present in state, or the new board
    // would overwrite the archived one's entry.
    expect(second.boardId).not.toBe(first.boardId);
  });

  it("does not collide with a non-contiguous id another client left behind", async () => {
    const deps = fakeDataLayer();
    const catalog = catalogOf(deps);
    // Another client wrote board 0 and board 2. A counter seeded purely from
    // the entry count lands on 2 and OVERWRITES an existing board.
    const room = new Map<string, BoardEventContentDTO>();
    for (const n of [0, 2]) {
      room.set(`${ROOM}|${String(n)}`, {
        kind: "jam",
        title: `Existing ${String(n)}`,
        lifecycle: "active",
        createdBy: "@bob:example.org",
        createdAt: 1,
        updatedAt: 1,
      });
    }
    deps.boards.set(ROOM, room);

    const created = await catalog.create(ROOM, "jam", "Mine");
    expect([`${ROOM}|0`, `${ROOM}|2`]).not.toContain(created.boardId);
    // All three survive; nothing was overwritten.
    expect((await catalog.list(ROOM)).map((b) => b.title).sort()).toEqual([
      "Existing 0",
      "Existing 2",
      "Mine",
    ]);
  });

  it("gives concurrent creates distinct ids", async () => {
    const deps = fakeDataLayer();
    const catalog = catalogOf(deps);
    // Both read the SAME state before either writes. A count-seeded id picks
    // the same number twice, both write the same state key, and Matrix keeps
    // only the last — one board silently lost.
    const [a, b] = await Promise.all([
      catalog.create(ROOM, "jam", "First"),
      catalog.create(ROOM, "jam", "Second"),
    ]);
    expect(a.boardId).not.toBe(b.boardId);
    expect((await catalog.list(ROOM)).map((x) => x.title).sort()).toEqual(["First", "Second"]);
  });

  it("returns archived boards when asked, so archive is not destructive", async () => {
    const catalog = catalogOf(fakeDataLayer());
    await catalog.create(ROOM, "jam", "Kept");
    const gone = await catalog.create(ROOM, "jam", "Archived");
    await catalog.archive(gone.boardId);

    expect((await catalog.list(ROOM)).map((b) => b.title)).toEqual(["Kept"]);
    const all = await catalog.list(ROOM, { includeArchived: true });
    expect(all.map((b) => b.title).sort()).toEqual(["Archived", "Kept"]);
    // The archived one is still addressable, so a restore is possible at all.
    expect(all.find((b) => b.boardId === gone.boardId)?.lifecycle).toBe("archived");
  });

  it("stores no engine payload pointer on the board record", async () => {
    const deps = fakeDataLayer();
    const catalog = catalogOf(deps);
    const created = await catalog.create(ROOM, "jam", "Kickoff");
    const raw = deps.boards.get(ROOM)?.get(created.boardId);
    // Room state is member-writable once opted in: a payload pointer here would
    // let any member re-point a board at a document they chose.
    for (const forbidden of [
      "documentRef",
      "document_ref",
      "fileId",
      "file_id",
      "sceneId",
      "scene_id",
    ]) {
      expect(raw).not.toHaveProperty(forbidden);
    }
  });
});

describe("scope resolution", () => {
  it("recovers the room from a board id", () => {
    expect(scopeOf(`${ROOM}|3`)).toBe(ROOM);
  });

  it("returns null for an id carrying no scope", () => {
    for (const bad of ["", "no-separator", "|leading"]) {
      expect(scopeOf(bad)).toBeNull();
    }
  });

  it("rejects an unknown board rather than guessing its scope", async () => {
    const catalog = catalogOf(fakeDataLayer());
    await expect(catalog.rename("!room:example.org|99", "X")).rejects.toMatchObject({
      code: "NotFound",
    });
    await expect(catalog.capabilitiesForBoard("nonsense")).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});

describe("capabilities follow LEVEL, not room configuration", () => {
  it("grants edit at the configured edit threshold regardless of opt-in", async () => {
    // The room having opted in says nothing about this user's rights. Folding
    // the two together made every member an editor the moment a room enabled
    // boards, ignoring editPowerLevel entirely.
    const catalog = catalogOf(fakeDataLayer({ enabled: false }));
    expect((await catalog.capabilities(ROOM)).has("edit")).toBe(true);
  });

  it("withholds edit below the configured edit threshold", async () => {
    const catalog = createBoardCatalog(fakeDataLayer({ ownLevel: 0 }), {
      now: tick,
      newId: nextId,
      capabilities: { managerPowerLevel: 50, editPowerLevel: 25 },
    });
    const caps = await catalog.capabilities(ROOM);
    expect(caps.has("edit")).toBe(false);
    // Reading and commenting are unaffected — the threshold governs mutation.
    expect(caps.has("view")).toBe(true);
    expect(caps.has("comment")).toBe(true);
  });

  it("routes capabilities through the shared mapping rather than its own rules", async () => {
    const config = { managerPowerLevel: 50, editPowerLevel: 25 };
    const catalog = createBoardCatalog(fakeDataLayer({ ownLevel: 30 }), {
      now: tick,
      newId: nextId,
      capabilities: config,
    });
    // Deliberately NOT proof that the two deployables agree — this calls the
    // same function the catalogue calls, so it cannot see drift in
    // acl-bridge's copy. Cross-deployable agreement is enforced by the shared
    // vectors in packages/contracts/src/boards/capability-vectors.json, which
    // both sides run independently.
    expect([...(await catalog.capabilities(ROOM))].sort()).toEqual(
      [...boardCapabilitiesFor(30, config)].sort(),
    );
  });
});

describe("creation is gated separately, on the room opt-in", () => {
  it("refuses to create in a room that has not opted in", async () => {
    const catalog = catalogOf(fakeDataLayer({ enabled: false }));
    await expect(catalog.create(ROOM, "jam", "Kickoff")).rejects.toThrow(/boards are not enabled/i);
  });

  it("refuses a MODERATOR too — no level bypasses the opt-in", async () => {
    // The spec's gate is on the room, not the person. A moderator creating the
    // first board would leave a room whose ordinary members then cannot.
    const catalog = catalogOf(fakeDataLayer({ enabled: false, ownLevel: 100 }));
    await expect(catalog.create(ROOM, "jam", "Kickoff")).rejects.toThrow(/boards are not enabled/i);
  });

  it("refuses a member below the edit threshold even in an opted-in room", async () => {
    const catalog = createBoardCatalog(fakeDataLayer({ ownLevel: 0 }), {
      now: tick,
      newId: nextId,
      capabilities: { managerPowerLevel: 50, editPowerLevel: 25 },
    });
    await expect(catalog.create(ROOM, "jam", "Kickoff")).rejects.toThrow(/permission/i);
  });

  it("allows creation once both gates pass", async () => {
    const catalog = catalogOf(fakeDataLayer());
    await expect(catalog.create(ROOM, "jam", "Kickoff")).resolves.toMatchObject({
      title: "Kickoff",
    });
  });
});

describe("setup action", () => {
  it("offers a setup action when boards are off and the user can fix it", async () => {
    const deps = fakeDataLayer({ enabled: false, ownLevel: 100 });
    const catalog = catalogOf(deps);
    const action = await catalog.setupAction(ROOM);
    expect(action?.label).toBe("Enable boards");

    await action?.run();
    expect(await catalog.setupAction(ROOM)).toBeNull();
    expect((await catalog.capabilities(ROOM)).has("edit")).toBe(true);
  });

  it("offers no setup action when the user cannot change power levels", async () => {
    // Rendering a button that will fail with a homeserver error is worse than
    // rendering none.
    const catalog = catalogOf(fakeDataLayer({ enabled: false, ownLevel: 0 }));
    expect(await catalog.setupAction(ROOM)).toBeNull();
  });

  it("honours a room's own level for changing power levels", async () => {
    // A room may require more than state_default to rewrite power levels.
    const catalog = catalogOf(
      fakeDataLayer({ enabled: false, ownLevel: 50, powerLevelsEvent: 100 }),
    );
    expect(await catalog.setupAction(ROOM)).toBeNull();
  });

  it("offers no setup action once boards are already enabled", async () => {
    const catalog = catalogOf(fakeDataLayer({ ownLevel: 100 }));
    expect(await catalog.setupAction(ROOM)).toBeNull();
  });

  it("exposes no Matrix concepts on the port surface", () => {
    const catalog = catalogOf(fakeDataLayer());
    // boardsEnabled/enableBoards are Matrix-specific and must not leak: the
    // shell learns availability from capabilities() and remediation from
    // setupAction(), so a Nostr host can return null and look identical.
    for (const leaked of ["boardsEnabled", "enableBoards", "getPowerLevels"]) {
      expect(catalog).not.toHaveProperty(leaked);
    }
  });
});

describe("createBoardCatalog — subscription", () => {
  it("passes a room change through to the subscriber", () => {
    const deps = fakeDataLayer();
    const catalog = createBoardCatalog(deps);
    let notified = 0;

    catalog.subscribe(ROOM, () => {
      notified += 1;
    });
    deps.syncArrives(ROOM);

    // The reason this exists: putBoardEvent resolves when the SERVER accepted
    // the state event, not when this client's own state reflects it. Without a
    // signal the list stays as it was until something remounts it.
    expect(notified).toBe(1);
  });

  it("ignores changes to a different room", () => {
    const deps = fakeDataLayer();
    const catalog = createBoardCatalog(deps);
    let notified = 0;

    catalog.subscribe(ROOM, () => {
      notified += 1;
    });
    deps.syncArrives("!elsewhere:example.org");

    expect(notified).toBe(0);
  });

  it("releases the subscription when unsubscribed", () => {
    const deps = fakeDataLayer();
    const catalog = createBoardCatalog(deps);

    const stop = catalog.subscribe(ROOM, () => undefined);
    expect(deps.watcherCount(ROOM)).toBe(1);
    stop();

    // Asserted on the fan-out itself: a leaked listener is silent, it just
    // accumulates one per mount.
    expect(deps.watcherCount(ROOM)).toBe(0);
  });
});

describe("provisioning the board service", () => {
  const serviceOver = (
    base: ReturnType<typeof fakeDataLayer>,
    over: { member?: boolean; failInvite?: boolean } = {},
  ) => {
    const invited: string[] = [];
    const warnings: string[] = [];
    const deps = {
      ...base,
      boardService: {
        userId: "@jam-sync:agency.gov",
        isMember: () => Promise.resolve(over.member ?? false),
        invite: (roomId: string) => {
          if (over.failInvite === true) {
            return Promise.reject(new Error("M_FORBIDDEN: cannot invite"));
          }
          invited.push(roomId);
          return Promise.resolve();
        },
        warn: (message: string) => {
          warnings.push(message);
        },
      },
    };
    return { deps, invited, warnings };
  };

  it("invites the board service when boards are enabled", async () => {
    const { deps, invited } = serviceOver(fakeDataLayer({ enabled: false, ownLevel: 100 }));
    const action = await catalogOf(deps).setupAction(ROOM);
    await action?.run();
    expect(invited).toEqual([ROOM]);
  });

  it("still enables boards when the invite fails, and says so", async () => {
    // The invite buys deletion hygiene, not access. Failing the whole enable
    // over it would let an unrelated service outage block people from using
    // boards at all — and best-effort must not mean silent.
    const { deps, warnings } = serviceOver(fakeDataLayer({ enabled: false, ownLevel: 100 }), {
      failInvite: true,
    });
    const catalog = catalogOf(deps);
    const action = await catalog.setupAction(ROOM);
    await expect(action?.run()).resolves.not.toThrow();
    expect(await deps.boardsEnabled(ROOM)).toBe(true);
    expect(warnings).toContainEqual(expect.stringMatching(/service account/i));
  });

  it("enables without inviting when no service is configured", async () => {
    const deps = fakeDataLayer({ enabled: false, ownLevel: 100 });
    const action = await catalogOf(deps).setupAction(ROOM);
    await expect(action?.run()).resolves.not.toThrow();
    expect(await deps.boardsEnabled(ROOM)).toBe(true);
  });

  it("offers reprovisioning for an enabled room the service cannot see", async () => {
    const { deps, invited } = serviceOver(fakeDataLayer({ enabled: true }));
    // Observed, not assumed: the fake's enableBoards succeeds silently, so
    // without this counter a reprovision that also re-enabled would pass — and
    // re-enabling rewrites power levels an admin may have tuned since.
    let enables = 0;
    const counted = {
      ...deps,
      enableBoards: (roomId: string) => {
        enables += 1;
        return deps.enableBoards(roomId);
      },
    };
    const action = await catalogOf(counted).reprovisionAction(ROOM);
    expect(action?.label).toBe("Re-invite board service");
    await action?.run();
    expect(invited).toEqual([ROOM]);
    // The invite and nothing else.
    expect(enables).toBe(0);
  });

  it("offers nothing once the service is a member", async () => {
    // Otherwise the control never goes away, and an operator cannot tell a room
    // that needs attention from one that does not.
    const { deps } = serviceOver(fakeDataLayer({ enabled: true }), { member: true });
    expect(await catalogOf(deps).reprovisionAction(ROOM)).toBeNull();
  });

  it("offers nothing for a room where boards were never enabled", async () => {
    // That is setupAction's moment, and two controls claiming it is how one of
    // them ends up doing nothing.
    const { deps } = serviceOver(fakeDataLayer({ enabled: false, ownLevel: 100 }));
    expect(await catalogOf(deps).reprovisionAction(ROOM)).toBeNull();
  });

  it("offers nothing when no service is configured", async () => {
    // A deployment with no relay has no account to invite, and a dangling
    // affordance would fail on first use.
    expect(await catalogOf(fakeDataLayer({ enabled: true })).reprovisionAction(ROOM)).toBeNull();
  });

  it("does not let a failed reprovision pass silently", async () => {
    const { deps } = serviceOver(fakeDataLayer({ enabled: true }), { failInvite: true });
    const action = await catalogOf(deps).reprovisionAction(ROOM);
    // Unlike the setup ride-along, this IS the action: the user asked for the
    // invite itself, and swallowing its failure would show success for a room
    // still unprovisioned.
    await expect(action?.run()).rejects.toThrow(/cannot invite/i);
  });
});
