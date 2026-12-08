import { scopeOf } from "board-identity";
import type { SceneElement } from "./reconcile.js";

/**
 * The durable scene, behind a compare-and-swap.
 *
 * The pool is a STRUCTURAL interface `pg.Pool` happens to satisfy, not an import of
 * it. The store's behaviour — what is refused, what is derived, what a lost race
 * looks like — is all testable against a fake that honours the same three
 * statements, and the `pg` dependency arrives with the server that constructs a
 * real pool.
 */
export interface QueryResult {
  readonly rows: Record<string, unknown>[];
  readonly rowCount: number | null;
}

export interface ScenePool {
  query(text: string, values?: readonly unknown[]): Promise<QueryResult>;
}

export interface SceneAt {
  readonly elements: readonly SceneElement[];
  /** `0` means the board has never been written: absence is a readable state. */
  readonly revision: number;
  /**
   * The board was deleted. The row is KEPT as a tombstone rather than removed,
   * because a deleted row leaves nothing for a racing first write to lose against —
   * the write reads absence, inserts, and the board is back.
   */
  readonly purged: boolean;
}

export class StaleRevisionError extends Error {
  constructor(boardId: string, expected: number) {
    super(`Stale revision for ${boardId}: the scene changed after revision ${String(expected)}`);
    this.name = "StaleRevisionError";
  }
}

/** One stored board, as the lifecycle sweep enumerates them. */
export interface StoredBoard {
  readonly boardId: string;
  readonly roomId: string;
  /** When the SERVICE observed the board gone or deleted; null while it lives. */
  readonly deletedAt: Date | null;
  /** When the content was destroyed; the row is a tombstone from then on. */
  readonly purgedAt: Date | null;
}

const asTimestamp = (value: unknown): Date | null => {
  // pg returns TIMESTAMPTZ as a Date; the fake pool (and a driver with custom
  // type parsers) hands back ISO strings. Anything else reads as "no stamp",
  // which errs toward KEEPING a board: a corrupted stamp must not purge one.
  if (value instanceof Date) return value;
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
};

const asElements = (value: unknown): readonly SceneElement[] => {
  // JSONB comes back as a parsed value from pg. Anything that is not an array of
  // objects with ids is treated as an empty scene rather than crashing the relay:
  // a corrupted row should lose one board's history, not the service.
  if (!Array.isArray(value)) return [];
  return value.filter(
    (element): element is SceneElement =>
      typeof element === "object" &&
      element !== null &&
      typeof (element as { id?: unknown }).id === "string",
  );
};

/**
 * Create the store over a pool.
 *
 * `saveScene` is CAS-only, deliberately: it refuses a stale write and does nothing
 * else. The read–reconcile–retry loop lives in `apply.ts`, because welding retry to
 * persistence would let a caller believe a plain save cannot lose data — the exact
 * belief the revision column exists to break.
 */
export const createStore = (pool: ScenePool) => ({
  loadScene: async (boardId: string): Promise<readonly SceneElement[]> => {
    const result = await pool.query("SELECT elements FROM jam_boards WHERE board_id = $1", [
      boardId,
    ]);
    return asElements(result.rows[0]?.elements);
  },

  /**
   * The scene AND the revision it was read at — what a caller must hold to write.
   *
   * An unknown board reads as `{ elements: [], revision: 0 }` rather than an error:
   * the first writer to a board has read its absence, and revision 0 is how the
   * save knows that is what they read.
   */
  loadSceneAt: async (boardId: string): Promise<SceneAt> => {
    const result = await pool.query(
      "SELECT elements, revision, purged_at FROM jam_boards WHERE board_id = $1",
      [boardId],
    );
    const row = result.rows[0];
    if (row === undefined) return { elements: [], revision: 0, purged: false };
    // BIGINT arrives as a string from pg. Number is safe far beyond any plausible
    // write count, and comparing strings would make revision 9 newer than 10.
    return {
      elements: asElements(row.elements),
      revision: Number(row.revision),
      purged: row.purged_at !== null && row.purged_at !== undefined,
    };
  },

  /**
   * Write the scene, if and only if it is still at `expectedRevision`.
   *
   * Two statements rather than one upsert, because "I read absence" and "I read
   * revision N" are different claims and only the second may update. A single
   * INSERT … ON CONFLICT DO UPDATE WHERE would let a caller holding a stale
   * revision of a purged board recreate it — a deletion undone by a write that was
   * in flight when it happened.
   *
   * Throws `StaleRevisionError` on loss. The caller re-reads, re-reconciles and
   * retries (`apply.ts`); overwriting instead would silently replace a newer scene
   * with an older one, and both writes would report success.
   */
  saveScene: async (
    boardId: string,
    elements: readonly SceneElement[],
    expectedRevision = 0,
  ): Promise<void> => {
    // The room is DERIVED, never a parameter. A caller-supplied room could name one
    // the board does not belong to, and the cleanup queries that read this column
    // would then act on the wrong room's boards.
    const roomId = scopeOf(boardId);
    if (roomId === null) {
      throw new Error(`Not a board id: ${boardId}`);
    }

    const payload = JSON.stringify(elements);
    if (expectedRevision === 0) {
      // ON CONFLICT DO NOTHING covers the tombstone as well as the race: a purged
      // board's row is still a row, so a first write that raced the purge conflicts
      // with it and loses, instead of recreating what retention just removed.
      const result = await pool.query(
        "INSERT INTO jam_boards (board_id, room_id, elements, revision, updated_at) " +
          "VALUES ($1, $2, $3::jsonb, 1, now()) ON CONFLICT (board_id) DO UPDATE SET " +
          "elements = EXCLUDED.elements, revision = 1, updated_at = now() " +
          "WHERE jam_boards.revision = 0 AND jam_boards.purged_at IS NULL",
        [boardId, roomId, payload],
      );
      if (result.rowCount === 0) throw new StaleRevisionError(boardId, expectedRevision);
      return;
    }

    // `purged_at IS NULL`: a CAS update must lose to a tombstone the same way an
    // insert does, or an update that read the board just before its purge would
    // write content back into a row retention already emptied.
    const result = await pool.query(
      "UPDATE jam_boards SET elements = $2::jsonb, revision = revision + 1, " +
        "updated_at = now() WHERE board_id = $1 AND revision = $3 AND purged_at IS NULL",
      [boardId, payload, expectedRevision],
    );
    if (result.rowCount === 0) throw new StaleRevisionError(boardId, expectedRevision);
  },

  /**
   * Remove a board's CONTENT, and leave the deletion itself durable.
   *
   * An upsert, not a DELETE: the emptied row is the tombstone every racing write —
   * a CAS update that read before the purge, or a first insert with nothing to
   * regress against — loses to. Retention policy decides when this runs and when
   * the tombstone itself may be swept (Task 17); this only guarantees that once it
   * has run, no in-flight update brings the content back.
   */
  /**
   * Make the board's row EXIST, at revision 0, without writing a scene.
   *
   * Called when a connection joins. Snapshots reference the board by foreign
   * key, so a board opened and snapshotted before anyone draws — the first thing
   * a new board does — needs its row to exist or the insert is a hard failure.
   * Revision 0 keeps the CAS story intact: the first real write still claims "I
   * read absence-or-placeholder" and upgrades it to revision 1.
   */
  ensureBoard: async (boardId: string): Promise<void> => {
    const roomId = scopeOf(boardId);
    if (roomId === null) throw new Error(`Not a board id: ${boardId}`);
    await pool.query(
      "INSERT INTO jam_boards (board_id, room_id, elements, revision, updated_at) " +
        "VALUES ($1, $2, '[]'::jsonb, 0, now()) ON CONFLICT (board_id) DO NOTHING",
      [boardId, roomId],
    );
  },

  /**
   * Store the scene as it is RIGHT NOW, under a fresh id.
   *
   * The point of a snapshot is that later edits do not reach it: an id backed by
   * nothing returns the current scene, or nothing at all, and the failure shows
   * up only when someone tries to restore.
   */
  saveSnapshot: async (boardId: string, elements: readonly SceneElement[]): Promise<string> => {
    const snapshotId = crypto.randomUUID();
    // Conditional on the board being UNPURGED, atomically: the tombstone row
    // satisfies the foreign key, so without this a still-open room could
    // snapshot its stale in-memory scene back into storage after retention
    // purged the board — recreating exactly the content the purge destroyed.
    const result = await pool.query(
      "INSERT INTO jam_snapshots (snapshot_id, board_id, elements, taken_at) " +
        "SELECT $1, $2, $3::jsonb, now() WHERE EXISTS " +
        // FOR SHARE is the race's other half, and not testable in the fake: under
        // READ COMMITTED a plain EXISTS can observe the pre-purge row after the
        // purge already swept the snapshot table, so the stale insert lands and
        // survives. The share lock makes the two serialise — a purge in flight
        // blocks this read, which then re-evaluates against the tombstone and
        // refuses; an insert in flight blocks the purge, whose sweep then removes
        // what just landed (which is why the purge tombstones BEFORE sweeping).
        "(SELECT 1 FROM jam_boards WHERE board_id = $2 AND purged_at IS NULL FOR SHARE)",
      [snapshotId, boardId, JSON.stringify(elements)],
    );
    if (result.rowCount === 0) {
      throw new Error(`Cannot snapshot ${boardId}: the board is purged or unknown`);
    }
    return snapshotId;
  },

  /**
   * A snapshot with the board it belongs to — the caller MUST check the board,
   * or a viewer of one board reads any scene whose id they can guess.
   */
  loadSnapshot: async (
    snapshotId: string,
  ): Promise<{ boardId: string; elements: readonly SceneElement[] } | null> => {
    const result = await pool.query(
      "SELECT board_id, elements FROM jam_snapshots WHERE snapshot_id = $1",
      [snapshotId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return { boardId: row.board_id as string, elements: asElements(row.elements) };
  },

  purgeBoard: async (boardId: string): Promise<void> => {
    const roomId = scopeOf(boardId);
    if (roomId === null) throw new Error(`Not a board id: ${boardId}`);
    // TOMBSTONE FIRST, then the snapshot sweep. In this order a snapshot insert
    // racing the purge either serialises against the tombstone's row lock and
    // refuses, or landed before it — and is then removed by the sweep below. The
    // other order leaves a window where an insert lands after the sweep and
    // before the tombstone, and survives both.
    await pool.query(
      "INSERT INTO jam_boards (board_id, room_id, elements, revision, purged_at, updated_at) " +
        "VALUES ($1, $2, '[]'::jsonb, 1, now(), now()) ON CONFLICT (board_id) DO UPDATE SET " +
        "elements = '[]'::jsonb, revision = jam_boards.revision + 1, purged_at = now(), " +
        "updated_at = now()",
      [boardId, roomId],
    );
    // The snapshots go NOW, not when the tombstone is finally dropped: they hold
    // the very content the purge is for, and ON DELETE CASCADE only fires at the
    // tombstone drop — a further retention window away.
    await pool.query("DELETE FROM jam_snapshots WHERE board_id = $1", [boardId]);
  },

  /**
   * The purge's snapshot sweep, standing alone so it can be RETRIED.
   *
   * The tombstone upsert and the snapshot delete above are two statements, and a
   * crash between them leaves a board marked purged whose snapshots still hold
   * the deleted content — with nothing retrying, because the retention sweep
   * skips rows already stamped purged. The sweep calls this for every tombstoned
   * row on every pass instead: idempotent, one cheap statement, and the crash
   * window becomes "cleaned by the next sweep" rather than "kept forever".
   */
  deleteSnapshots: async (boardId: string): Promise<void> => {
    await pool.query("DELETE FROM jam_snapshots WHERE board_id = $1", [boardId]);
  },

  /**
   * Every board this relay holds — the sweep's enumeration source.
   *
   * The lifecycle sweep and the inaccessible-room report both start from "which
   * boards do we hold", and nothing else lists them: load, save and purge are
   * all one board at a time. Ordered so sweeps (and their tests) are
   * deterministic; nothing else depends on the order.
   */
  listBoards: async (): Promise<readonly StoredBoard[]> => {
    const result = await pool.query(
      "SELECT board_id, room_id, deleted_at, purged_at FROM jam_boards ORDER BY board_id",
    );
    return result.rows.map((row) => ({
      boardId: String(row.board_id),
      roomId: String(row.room_id),
      deletedAt: asTimestamp(row.deleted_at),
      purgedAt: asTimestamp(row.purged_at),
    }));
  },

  /** The deletion stamp alone — what a caller checks after a sweep. */
  deletedAt: async (boardId: string): Promise<Date | null> => {
    const result = await pool.query("SELECT deleted_at FROM jam_boards WHERE board_id = $1", [
      boardId,
    ]);
    const row = result.rows[0];
    return row === undefined ? null : asTimestamp(row.deleted_at);
  },

  /**
   * Stamp the moment the service observed the deletion — once.
   *
   * `deleted_at IS NULL` is load-bearing: the sweep re-observes a gone board on
   * every pass, and re-stamping would slide the retention window forward each
   * time — a board observed gone every sweep would never grow old enough to
   * purge.
   *
   * The timestamp is a PARAMETER, not SQL `now()`: the window arithmetic lives
   * on the lifecycle's injected clock, and stamping from a second clock would
   * make "older than the window" a comparison between two clocks.
   */
  markDeleted: async (boardId: string, at: Date): Promise<void> => {
    await pool.query(
      "UPDATE jam_boards SET deleted_at = $2 WHERE board_id = $1 AND deleted_at IS NULL",
      [boardId, at],
    );
  },

  /**
   * Un-deletion, within the window: the board reappeared in Matrix, so the
   * stamp comes off and retention has nothing to purge.
   *
   * `purged_at IS NULL`: once the content is destroyed there is nothing to
   * restore, and a cleared stamp on a tombstone would only detach the row from
   * the story of how it got there.
   */
  clearDeleted: async (boardId: string): Promise<void> => {
    await pool.query(
      "UPDATE jam_boards SET deleted_at = NULL WHERE board_id = $1 AND purged_at IS NULL",
      [boardId],
    );
  },

  /**
   * Remove a tombstone row outright — the END of a deletion, never the start.
   *
   * `purged_at IS NOT NULL` refuses to delete a live row even on a wrong id: a
   * deleted live row is the resurrection window the tombstone design exists to
   * close, because a racing first write would read absence and insert the board
   * back. The retention sweep calls this only once a full window has passed
   * since the purge, when no write from before it can still be in flight.
   */
  dropTombstone: async (boardId: string): Promise<void> => {
    await pool.query("DELETE FROM jam_boards WHERE board_id = $1 AND purged_at IS NOT NULL", [
      boardId,
    ]);
  },
});

export type SceneStore = ReturnType<typeof createStore>;
