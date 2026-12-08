import { applyUpdate } from "./apply.js";
import { el, fakePool } from "./fake-pool.js";
import type { SceneElement } from "./reconcile.js";
import { createStore, StaleRevisionError } from "./store.js";

/**
 * Persistence, against a fake pool that honours the store's own statements.
 *
 * The fake (`fake-pool.ts`, shared with the lifecycle suite) keeps rows in a Map
 * and implements exactly the SQL the store issues — including the conflict,
 * revision and stamp predicates, because those ARE the behaviour under test.
 */

const BOARD = "!r:example.org|b1";

describe("the scene store", () => {
  it("returns an empty scene for an unknown board", async () => {
    expect(await createStore(fakePool()).loadScene("!r:example.org|nope")).toEqual([]);
  });

  it("round-trips a saved scene", async () => {
    const store = createStore(fakePool());
    const scene = [el("a"), el("b")];
    await store.saveScene(BOARD, scene);
    expect(await store.loadScene(BOARD)).toEqual(scene);
  });

  it("persists opaque fields, tombstones and fractional indices verbatim", async () => {
    // The relay merges scenes; it does not edit them down. A column-per-field
    // schema — or a save that rebuilt elements from known fields — would silently
    // drop whatever a newer Excalidraw adds, and the versions the merge decides by.
    const store = createStore(fakePool());
    const scene = [
      el("a", {
        strokeColor: "#1e1e1e",
        points: [
          [0, 0],
          [10, 10],
        ],
        customField: { nested: true },
        isDeleted: true,
        index: "a0V",
        version: 7,
        versionNonce: 1234,
      }),
    ];
    await store.saveScene(BOARD, scene);
    expect(await store.loadScene(BOARD)).toEqual(scene);
  });

  it("derives the room it stores from the board id", async () => {
    const pool = fakePool();
    await createStore(pool).saveScene(BOARD, []);
    // Not a parameter. A caller-supplied room could name one the board does not
    // belong to, and the cleanup queries that read this column would then act on
    // the wrong room's boards.
    expect(pool.rows.get(BOARD)?.room_id).toBe("!r:example.org");
  });

  it("refuses a board id with no room in it", async () => {
    const pool = fakePool();
    await expect(createStore(pool).saveScene("malformed", [])).rejects.toThrow(/not a board id/i);
    expect(pool.rows.size).toBe(0);
  });

  it("refuses a write whose revision is not the one it read", async () => {
    const store = createStore(fakePool());
    const first = await store.loadSceneAt(BOARD);
    await store.saveScene(BOARD, [el("a")], first.revision);

    // The same revision again: this caller read before the write above landed.
    // Accepting it would silently replace the newer scene with an older one, and
    // both writes would report success.
    await expect(store.saveScene(BOARD, [el("b")], first.revision)).rejects.toThrow(
      StaleRevisionError,
    );
    expect((await store.loadScene(BOARD)).map((e) => e.id)).toEqual(["a"]);
  });

  it("refuses a claim to have read a revision an unwritten board never had", async () => {
    // "I read revision 3" of a board that does not exist is a stale read of a
    // purged board. A save that recreated it would undo a deletion with a write
    // that was in flight when the deletion happened.
    const store = createStore(fakePool());
    await expect(store.saveScene(BOARD, [el("a")], 3)).rejects.toThrow(StaleRevisionError);
  });

  it("reads a bigint revision as a number", async () => {
    // pg returns BIGINT as a string. Compared as strings, revision "9" is newer
    // than "10", and every tenth write would start losing races it had won.
    const store = createStore(fakePool());
    await store.saveScene(BOARD, [el("a")]);
    const at = await store.loadSceneAt(BOARD);
    expect(at.revision).toBe(1);
    expect(typeof at.revision).toBe("number");
  });

  it("treats a corrupted row as an empty scene rather than crashing", async () => {
    const pool = fakePool();
    pool.rows.set(BOARD, {
      room_id: "!r:example.org",
      elements: '{"not":"an array"}',
      revision: 1,
      purged_at: null,
      deleted_at: null,
    });
    expect(await createStore(pool).loadScene(BOARD)).toEqual([]);
  });

  it("purges a board's content and leaves the deletion durable", async () => {
    // A tombstone row, not a deleted one. A deleted row leaves nothing for a racing
    // first write to lose against — it reads absence, inserts, and the board is
    // back. The retention sweep is what eventually clears tombstones, not this.
    const pool = fakePool();
    const store = createStore(pool);
    await store.saveScene(BOARD, [el("a")]);
    await store.purgeBoard(BOARD);
    expect(await store.loadScene(BOARD)).toEqual([]);
    const row = pool.rows.get(BOARD);
    expect(row?.elements).toBe("[]");
    expect(row?.purged_at).not.toBeNull();
  });

  it("refuses every write to a purged board", async () => {
    const store = createStore(fakePool());
    await store.saveScene(BOARD, [el("a")]);
    const before = await store.loadSceneAt(BOARD);
    await store.purgeBoard(BOARD);
    // The CAS update that read just before the purge. The purge's own revision
    // bump already refuses this one, so alone it cannot prove the tombstone
    // predicate exists.
    await expect(store.saveScene(BOARD, [el("b")], before.revision)).rejects.toThrow(
      StaleRevisionError,
    );
    // The write that ONLY the tombstone can refuse: a caller that read the purged
    // row itself and presents its current revision. `applyUpdate` would stop at the
    // flag, but the store must not depend on every caller going through it — a
    // direct save with a correct revision is otherwise a resurrection.
    const after = await store.loadSceneAt(BOARD);
    expect(after.purged).toBe(true);
    await expect(store.saveScene(BOARD, [el("b")], after.revision)).rejects.toThrow(
      StaleRevisionError,
    );
    // And a fresh insert claiming to have read absence.
    await expect(store.saveScene(BOARD, [el("b")], 0)).rejects.toThrow(StaleRevisionError);
  });

  it("tombstones even a board that never had a scene", async () => {
    // The first-write race: the purge runs while the board's very first update is
    // in flight. With no row and no revision history there is nothing to regress
    // against, so the tombstone itself is the only thing that write can lose to.
    const pool = fakePool();
    const store = createStore(pool);
    await store.purgeBoard(BOARD);
    await expect(store.saveScene(BOARD, [el("a")], 0)).rejects.toThrow(StaleRevisionError);
  });

  it("lists every board it holds, with its room and both stamps", async () => {
    // The sweep needs something to enumerate: the lifecycle sweep and the
    // inaccessible-room report both start from "which boards do we hold", and
    // nothing else lists them.
    const pool = fakePool({ now: () => 5_000 });
    const store = createStore(pool);
    await store.saveScene("!r:example.org|b1", [el("a")]);
    await store.saveScene("!other:example.org|b2", [el("b")]);
    await store.purgeBoard("!other:example.org|b2");

    expect(await store.listBoards()).toEqual([
      {
        boardId: "!other:example.org|b2",
        roomId: "!other:example.org",
        deletedAt: null,
        purgedAt: new Date(5_000),
      },
      { boardId: "!r:example.org|b1", roomId: "!r:example.org", deletedAt: null, purgedAt: null },
    ]);
  });

  it("reads no deletion stamp for an unknown board", async () => {
    expect(await createStore(fakePool()).deletedAt("!r:example.org|nope")).toBeNull();
  });

  it("stamps deleted_at once and keeps the first observation", async () => {
    // The sweep re-observes a gone board on every pass. Re-stamping would slide
    // the retention window forward each time, and a board observed gone every
    // sweep would never grow old enough to purge.
    const store = createStore(fakePool());
    await store.saveScene(BOARD, [el("a")]);
    await store.markDeleted(BOARD, new Date(1_000));
    await store.markDeleted(BOARD, new Date(9_000));
    expect(await store.deletedAt(BOARD)).toEqual(new Date(1_000));
  });

  it("clears a stamp only while the content still exists", async () => {
    // Un-deletion inside the window. Once the purge has run there is nothing to
    // restore, and a cleared stamp on a tombstone would only detach the row
    // from the story of how it got there.
    const store = createStore(fakePool());
    await store.saveScene(BOARD, [el("a")]);
    await store.markDeleted(BOARD, new Date(1_000));
    await store.clearDeleted(BOARD);
    expect(await store.deletedAt(BOARD)).toBeNull();

    await store.markDeleted(BOARD, new Date(2_000));
    await store.purgeBoard(BOARD);
    await store.clearDeleted(BOARD);
    expect(await store.deletedAt(BOARD)).toEqual(new Date(2_000));
  });

  it("drops only tombstones — a live row survives dropTombstone", async () => {
    // A deleted live row is the resurrection window the tombstone design exists
    // to close: a racing first write would read absence and insert the board
    // back. The guard makes the statement safe even against a wrong id.
    const pool = fakePool();
    const store = createStore(pool);
    await store.saveScene(BOARD, [el("a")]);
    await store.dropTombstone(BOARD);
    expect(pool.rows.has(BOARD)).toBe(true);

    await store.purgeBoard(BOARD);
    await store.dropTombstone(BOARD);
    expect(pool.rows.has(BOARD)).toBe(false);
  });
});

describe("applying an update through the store", () => {
  it("merges into the durable scene", async () => {
    const store = createStore(fakePool());
    await applyUpdate(store, BOARD, [el("a")]);
    await applyUpdate(store, BOARD, [el("b")]);
    expect((await store.loadScene(BOARD)).map((e) => e.id).sort()).toEqual(["a", "b"]);
  });

  it("keeps both updates when writes complete out of order", async () => {
    // The race as it actually happens: two handlers read revision 0, reconcile in
    // order, and the database receives their writes REVERSED — the first reader's
    // insert lands after the second's. Whoever loses the compare-and-swap re-reads
    // and re-merges rather than overwriting.
    const pool = fakePool();
    const store = createStore(pool);

    const release = pool.holdNextInsert();
    const first = applyUpdate(store, BOARD, [el("a")]);
    const second = applyUpdate(store, BOARD, [el("b")]);
    await second;
    release();
    await first;

    // RELOADED from the pool, not taken from either return value: the claim is
    // about what is durable, and a return value cannot testify to that.
    const reloaded = await store.loadScene(BOARD);
    expect(reloaded.map((e) => e.id).sort()).toEqual(["a", "b"]);
    expect(pool.rows.get(BOARD)?.revision).toBe(2);
  });

  it("does not resurrect a board purged between its read and its save", async () => {
    // The purge lands after the update's read, so the save loses the CAS. Treated
    // as ordinary contention, the retry would read absence as revision 0 and
    // INSERT the scene back — a retention deletion undone by an in-flight update.
    const pool = fakePool();
    const store = createStore(pool);
    await store.saveScene(BOARD, [el("a")]);

    let purged = false;
    const racing = {
      ...store,
      saveScene: async (
        boardId: string,
        elements: readonly SceneElement[],
        expected?: number,
      ): Promise<void> => {
        if (!purged) {
          purged = true;
          await store.purgeBoard(BOARD);
        }
        return store.saveScene(boardId, elements, expected);
      },
    };

    await expect(applyUpdate(racing, BOARD, [el("b")])).rejects.toThrow(/purged/);
    // The board STAYS purged: the tombstone row remains, its content stays empty.
    expect(pool.rows.get(BOARD)?.elements).toBe("[]");
    expect(pool.rows.get(BOARD)?.purged_at).not.toBeNull();
  });

  it("does not let a first write resurrect a board purged mid-flight", async () => {
    // The write read absence (revision 0) before the purge ran. Its INSERT then
    // conflicts with the tombstone row, and the retry reads the tombstone and
    // stops — instead of reading absence again and putting content into a board
    // retention just deleted.
    const pool = fakePool();
    const store = createStore(pool);
    let purged = false;
    const racing = {
      ...store,
      saveScene: async (
        boardId: string,
        elements: readonly SceneElement[],
        expected?: number,
      ): Promise<void> => {
        if (!purged) {
          purged = true;
          await store.purgeBoard(BOARD);
        }
        return store.saveScene(boardId, elements, expected);
      },
    };
    await expect(applyUpdate(racing, BOARD, [el("a")])).rejects.toThrow(/purged/);
    expect(pool.rows.get(BOARD)?.elements).toBe("[]");
  });

  it("gives up after too many lost races rather than looping", async () => {
    const store = createStore(fakePool());
    let calls = 0;
    const contended = {
      ...store,
      saveScene: async () => {
        calls += 1;
        await Promise.resolve();
        throw new StaleRevisionError(BOARD, 0);
      },
    };
    await expect(applyUpdate(contended, BOARD, [el("a")])).rejects.toThrow(/kept changing/);
    expect(calls).toBe(5);
  });

  it("does not swallow a failure that is not a lost race", async () => {
    const store = createStore(fakePool());
    const broken = {
      ...store,
      saveScene: async () => {
        await Promise.resolve();
        throw new Error("the database is gone");
      },
    };
    // Retrying a real failure would hide an outage behind five identical errors
    // and report the last one as "kept changing" — a diagnosis pointing at
    // contention that does not exist.
    await expect(applyUpdate(broken, BOARD, [el("a")])).rejects.toThrow(/database is gone/);
  });
});

describe("durable snapshots", () => {
  it("stores the scene as it was when the snapshot was taken", async () => {
    const store = createStore(fakePool());
    await store.saveScene(BOARD, [el("a")]);
    const snapshotId = await store.saveSnapshot(BOARD, [el("a")]);
    // Later edits do not reach it — that is the entire point of a snapshot. An
    // id backed by nothing returns the current scene, and the failure shows up
    // only when someone tries to restore.
    await store.saveScene(BOARD, [el("a"), el("b")], 1);
    expect((await store.loadSnapshot(snapshotId))?.elements).toEqual([el("a")]);
  });

  it("answers null for an id nothing stored", async () => {
    expect(await createStore(fakePool()).loadSnapshot("nope")).toBeNull();
  });

  it("names the board it belongs to, for the caller's ownership check", async () => {
    const store = createStore(fakePool());
    await store.saveScene(BOARD, [el("a")]);
    const snapshotId = await store.saveSnapshot(BOARD, [el("a")]);
    expect((await store.loadSnapshot(snapshotId))?.boardId).toBe(BOARD);
  });

  it("snapshots a board nobody has drawn on yet, via the placeholder row", async () => {
    // Opened and snapshotted with no edits — the first thing a new board does.
    // The foreign key makes a missing row a hard failure, which the fake
    // honours; ensureBoard is what prevents it.
    const store = createStore(fakePool());
    await store.ensureBoard(BOARD);
    const snapshotId = await store.saveSnapshot(BOARD, []);
    expect((await store.loadSnapshot(snapshotId))?.elements).toEqual([]);
  });

  it("does not let the placeholder row eat a first write", async () => {
    const store = createStore(fakePool());
    await store.ensureBoard(BOARD);
    // The CAS insert upgrades a revision-0 placeholder rather than losing to it:
    // a placeholder that made every first write stale would make every newly
    // opened board read-only until a restart.
    await store.saveScene(BOARD, [el("a")], 0);
    expect(await store.loadScene(BOARD)).toEqual([el("a")]);
    // And a SECOND expected-0 write still loses, as it always did.
    await expect(store.saveScene(BOARD, [el("b")], 0)).rejects.toThrow(StaleRevisionError);
  });

  it("refuses a snapshot of a purged board", async () => {
    // The tombstone row satisfies the foreign key, so without the explicit guard
    // a still-open room could snapshot its stale in-memory scene back into
    // storage after retention purged the board.
    const pool = fakePool();
    const store = createStore(pool);
    await store.saveScene(BOARD, [el("a")]);
    await store.purgeBoard(BOARD);
    await expect(store.saveSnapshot(BOARD, [el("a")])).rejects.toThrow(/purged/);
    expect(pool.snapshots.size).toBe(0);
  });

  it("purging a board destroys its snapshots immediately", async () => {
    // ON DELETE CASCADE fires at the tombstone DROP, a further retention window
    // away — and the snapshots hold the very content the purge is for.
    const pool = fakePool();
    const store = createStore(pool);
    await store.saveScene(BOARD, [el("a")]);
    await store.saveSnapshot(BOARD, [el("a")]);
    await store.purgeBoard(BOARD);
    expect(pool.snapshots.size).toBe(0);
  });
});
