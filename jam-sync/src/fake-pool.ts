import type { SceneElement } from "./reconcile.js";
import type { QueryResult, ScenePool } from "./store.js";

/**
 * Test scaffolding, shared by the store and lifecycle suites. Excluded from the
 * build (`tsconfig.build.json`): it ships nothing.
 *
 * The fake keeps rows in a Map and implements exactly the SQL the store issues —
 * including the conflict, revision and stamp predicates, because those ARE the
 * behaviour under test. Values are round-tripped through JSON on the way in and
 * out, the way JSONB is: a scene held by reference would hide any field
 * serialisation drops.
 */

export interface Row {
  room_id: string;
  elements: string;
  revision: number;
  purged_at: string | null;
  deleted_at: string | null;
}

export interface SnapshotRow {
  board_id: string;
  elements: string;
}

export interface FakePoolOptions {
  /**
   * Stands in for SQL `now()` — the purge stamps `purged_at` server-side, and a
   * retention test comparing that stamp against an injected clock needs both
   * hands on the same clock.
   */
  readonly now?: () => number;
}

const makeSnapshots = (): Map<string, SnapshotRow> => new Map();

export const fakePool = (
  options: FakePoolOptions = {},
): ScenePool & {
  rows: Map<string, Row>;
  snapshots: Map<string, SnapshotRow>;
  /** Delay the next matching INSERT until released — how a write lands last. */
  holdNextInsert: () => () => void;
  /** Make the next scene write throw — how a down database looks mid-session. */
  failNextWrite: () => void;
} => {
  const rows = new Map<string, Row>();
  const snapshots = makeSnapshots();
  let failWrite = false;
  const now = options.now ?? Date.now;
  let gate: Promise<void> | null = null;
  let open: (() => void) | null = null;

  return {
    rows,
    snapshots,
    failNextWrite: () => {
      failWrite = true;
    },
    holdNextInsert: () => {
      gate = new Promise((resolve) => {
        open = resolve;
      });
      return () => open?.();
    },
    query: async (text: string, values: readonly unknown[] = []): Promise<QueryResult> => {
      // Snapshot statements FIRST: loadSnapshot's SELECT begins with the same
      // prefix listBoards matches on, and dispatch here is first-match.
      if (text.includes("INSERT INTO jam_snapshots")) {
        const [snapshotId, boardId, payload] = values as [string, string, string];
        // The FOREIGN KEY, honoured: a snapshot of a board with no row is the
        // hard failure the placeholder row exists to prevent, and a fake that
        // accepted it would hide exactly that.
        if (!rows.has(boardId)) throw new Error(`FK violation: no board ${boardId}`);
        // And the WHERE EXISTS guard: a purged board's tombstone satisfies the
        // FK, so the guard is the only thing keeping purged content from being
        // snapshotted back into storage.
        if (rows.get(boardId)?.purged_at !== null) return { rows: [], rowCount: 0 };
        // And the WHERE EXISTS guard: a purged board's tombstone satisfies the
        // FK, so the guard is the only thing keeping purged content from being
        // snapshotted back into storage.

        snapshots.set(snapshotId, { board_id: boardId, elements: payload });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("FROM jam_snapshots WHERE snapshot_id")) {
        const row = snapshots.get(values[0] as string);
        if (row === undefined) return { rows: [], rowCount: 0 };
        return {
          rows: [{ board_id: row.board_id, elements: JSON.parse(row.elements) as unknown }],
          rowCount: 1,
        };
      }
      if (text.includes("DELETE FROM jam_snapshots WHERE board_id")) {
        for (const [snapshotId, row] of snapshots) {
          if (row.board_id === (values[0] as string)) snapshots.delete(snapshotId);
        }
        return { rows: [], rowCount: 1 };
      }
      if (text.startsWith("SELECT board_id")) {
        // listBoards: every row, ordered by board id.
        return {
          rows: [...rows.entries()]
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([boardId, row]) => ({
              board_id: boardId,
              room_id: row.room_id,
              deleted_at: row.deleted_at,
              purged_at: row.purged_at,
            })),
          rowCount: rows.size,
        };
      }
      if (text.startsWith("SELECT deleted_at")) {
        const row = rows.get(values[0] as string);
        if (row === undefined) return { rows: [], rowCount: 0 };
        return { rows: [{ deleted_at: row.deleted_at }], rowCount: 1 };
      }
      if (text.startsWith("SELECT")) {
        const row = rows.get(values[0] as string);
        if (row === undefined) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              elements: JSON.parse(row.elements) as unknown,
              revision: String(row.revision),
              purged_at: row.purged_at,
            },
          ],
          rowCount: 1,
        };
      }
      // ensureBoard's placeholder, before the CAS insert: both start with INSERT.
      if (text.includes("'[]'::jsonb, 0, now()")) {
        const [boardId, roomId] = values as [string, string];
        if (!rows.has(boardId)) {
          rows.set(boardId, {
            room_id: roomId,
            elements: "[]",
            revision: 0,
            purged_at: null,
            deleted_at: null,
          });
        }
        return { rows: [], rowCount: 1 };
      }
      // The purge upsert, before the plain insert: both start with INSERT.
      if (text.includes("purged_at = now()")) {
        const [boardId, roomId] = values as [string, string];
        const held = rows.get(boardId);
        rows.set(boardId, {
          room_id: held?.room_id ?? roomId,
          elements: "[]",
          revision: (held?.revision ?? 0) + 1,
          purged_at: new Date(now()).toISOString(),
          // The purge does not touch the stamp: the real upsert's SET list
          // omits it, and the drop-tombstone audit reads it later.
          deleted_at: held?.deleted_at ?? null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (text.startsWith("INSERT")) {
        if (failWrite) {
          failWrite = false;
          throw new Error("the database is gone");
        }
        if (gate !== null) {
          const wait = gate;
          gate = null;
          await wait;
        }
        const [boardId, roomId, payload] = values as [string, string, string];
        const held = rows.get(boardId);
        // Honours the CAS insert's conflict clause: only a revision-0
        // placeholder, never purged, may be upgraded by a first write.
        if (held !== undefined && (held.revision !== 0 || held.purged_at !== null)) {
          return { rows: [], rowCount: 0 };
        }
        rows.set(boardId, {
          room_id: held?.room_id ?? roomId,
          elements: payload,
          revision: 1,
          purged_at: null,
          deleted_at: held?.deleted_at ?? null,
        });
        return { rows: [], rowCount: 1 };
      }
      // markDeleted, before the CAS update: both start with UPDATE. Honours the
      // IS NULL predicate — stamping only once IS the behaviour under test.
      if (text.includes("SET deleted_at = $2")) {
        const [boardId, at] = values as [string, Date];
        const row = rows.get(boardId);
        if (row === undefined || row.deleted_at !== null) return { rows: [], rowCount: 0 };
        rows.set(boardId, { ...row, deleted_at: at.toISOString() });
        return { rows: [], rowCount: 1 };
      }
      // clearDeleted: un-deletion, refused once the content is gone.
      if (text.includes("SET deleted_at = NULL")) {
        const boardId = values[0] as string;
        const row = rows.get(boardId);
        if (row === undefined || row.purged_at !== null) return { rows: [], rowCount: 0 };
        rows.set(boardId, { ...row, deleted_at: null });
        return { rows: [], rowCount: 1 };
      }
      if (text.startsWith("UPDATE")) {
        if (failWrite) {
          failWrite = false;
          throw new Error("the database is gone");
        }
        const [boardId, payload, expected] = values as [string, string, number];
        const row = rows.get(boardId);
        // Honours the statement's own predicates, because they ARE the behaviour
        // under test: revision match AND not purged.
        if (row === undefined || row.revision !== expected || row.purged_at !== null) {
          return { rows: [], rowCount: 0 };
        }
        rows.set(boardId, { ...row, elements: payload, revision: row.revision + 1 });
        return { rows: [], rowCount: 1 };
      }
      // dropTombstone: DELETE, guarded so a live row survives it.
      if (text.startsWith("DELETE")) {
        const boardId = values[0] as string;
        const row = rows.get(boardId);
        if (row === undefined || row.purged_at === null) return { rows: [], rowCount: 0 };
        rows.delete(boardId);
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`The fake pool does not know this statement: ${text}`);
    },
  };
};

/** A minimal scene element, with the merge-deciding fields defaulted. */
export const el = (id: string, over: Partial<SceneElement> = {}): SceneElement => ({
  id,
  version: 1,
  versionNonce: 100,
  index: `a${id}`,
  ...over,
});
