import type { SceneStore } from "./store.js";

/**
 * Deletion observed, retention enforced.
 *
 * The relay's OWN service identity periodically asks the homeserver, for every
 * board it stores, whether that board's state event still exists and what
 * lifecycle it declares. That sweep — or the explicit service-level
 * `markDeleted` — is the ONLY deletion trigger (D6). Chat pushes nothing: a
 * browser cannot hold a credential trusted to destroy other people's work, and
 * a user-scoped answer cannot describe a board's existence, because the ACL
 * bridge makes 403 and 404 deliberately indistinguishable — "you cannot see it"
 * and "it is gone" arrive as the same answer.
 *
 * Deletion is two facts with a window between them. `sweepLifecycle` stamps
 * `deleted_at` when the service observes a board gone or `deleted`;
 * `sweepRetention` purges only rows stamped longer ago than the window. The gap
 * is the recovery period: a board restored in Matrix inside it has its stamp
 * cleared, and nothing is lost.
 */

/** The lifecycles a board's state event can declare, as the bridge reads them. */
export type ObservedLifecycle = "active" | "archived" | "deleted";

/**
 * The slice of the homeserver this module asks — a service-token read of one
 * board's state event, `null` when the room is readable and holds no such
 * board. A THROW is "the service could not look": forbidden, unreachable, every
 * transport failure. The distinction is the whole design — only an answer from
 * a room the service can read is evidence, and `acl-bridge`'s
 * `readBoardLifecycle` already draws the line exactly here.
 */
export interface LifecycleClient {
  boardLifecycle(boardId: string, roomId: string): Promise<ObservedLifecycle | null>;
  /**
   * Accept the room's pending invite as the service — TOTAL: `true` joined,
   * `false` everything else, never a throw. The sweep reaches for this when a
   * room is unreadable, because the most ordinary reason is an enable-time
   * invite still sitting pending: nothing runs a /sync loop to notice it, so
   * the failed read is the notice.
   */
  joinRoom(roomId: string): Promise<boolean>;
}

export interface LifecycleHealth {
  /** Boards this pass could conclude nothing about. Retried next sweep. */
  readonly inconclusive: number;
  /**
   * NAMED, not counted: an operator fixes an unreadable room by re-inviting the
   * service from Chat's board list, and a number tells them something is wrong
   * without saying where.
   */
  readonly inaccessibleRooms: readonly string[];
}

export interface RetentionSweep {
  readonly purged: readonly string[];
  readonly droppedTombstones: readonly string[];
}

/**
 * One destroyed thing, one line. `deletedAt` is when the service observed the
 * deletion — the start of the window a security officer will ask about.
 */
export interface LifecycleAuditEvent {
  readonly action: "purge" | "drop-tombstone";
  readonly boardId: string;
  readonly roomId: string;
  readonly deletedAt: string | null;
  readonly at: string;
}

/**
 * 30 days. Deletion is not always intended, and the window is the only thing
 * standing between a misclick — or a compromised manager account — and
 * unrecoverable loss. Long enough that "we deleted that board last month" is
 * still recoverable; documented in the README beside this rationale, and
 * pending the security-officer approval the README records.
 */
export const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface LifecycleConfig {
  readonly store: SceneStore;
  readonly homeserver: LifecycleClient;
  /** Retention window: how long deleted data survives before the purge. */
  readonly retentionMs?: number;
  /** Injected clock — the windows are elapsed time, and tests own it. */
  readonly now?: () => number;
  /**
   * Where purges are recorded. Defaults to a structured stdout line, which a
   * deployment's log collector ships; the audit requirement is that every
   * destruction is attributable to a stamp and a time, not that this process
   * holds the archive.
   */
  readonly audit?: (event: LifecycleAuditEvent) => void;
}

export const createLifecycle = (config: LifecycleConfig) => {
  const now = config.now ?? Date.now;
  const retentionMs = config.retentionMs ?? DEFAULT_RETENTION_MS;
  const audit =
    config.audit ??
    ((event: LifecycleAuditEvent): void => {
      console.info(JSON.stringify({ audit: "jam-lifecycle", ...event }));
    });

  return {
    /**
     * Ask the homeserver about every stored board and stamp what is gone.
     *
     * A room the service cannot read gets one recovery attempt — accept the
     * pending invite, if the enable flow left one, and read again — and then
     * yields NO conclusion: the row is left untouched, the board is retried
     * next sweep, and the room is named in the health report so an operator
     * can re-invite it. Treating a refusal as
     * absence would let the service's own removal from a room delete every
     * board in it; that is the same 403/404 indistinguishability the
     * user-scoped path is barred for, and a service token does not escape it by
     * being a service token.
     *
     * A board that answers `active` or `archived` while stamped has been
     * restored within the window: the stamp comes off. Archive alone stamps
     * nothing — it is the reversible transition, and the scene stays.
     */
    sweepLifecycle: async (): Promise<LifecycleHealth> => {
      const boards = await config.store.listBoards();
      let inconclusive = 0;
      const inaccessible = new Set<string>();
      // One join attempt per room per sweep, remembered here: boards share
      // rooms, and a room that refused the join refused it for every board
      // behind it — asking per board only hammers a homeserver that said no.
      const joinOutcome = new Map<string, boolean>();
      const observe = async (
        boardId: string,
        roomId: string,
      ): Promise<ObservedLifecycle | null> => {
        try {
          return await config.homeserver.boardLifecycle(boardId, roomId);
        } catch (error) {
          // Unreadable — most ordinarily an enable-time invite still sitting
          // pending, and this failed read is the first anyone noticed. Accept
          // it and look ONCE more; a board enabled but never opened would
          // otherwise stay invisible to retention until someone opened it.
          const accepted = joinOutcome.get(roomId) ?? (await config.homeserver.joinRoom(roomId));
          joinOutcome.set(roomId, accepted);
          if (!accepted) throw error;
          return await config.homeserver.boardLifecycle(boardId, roomId);
        }
      };
      for (const board of boards) {
        // A purged board has nothing left to decide — only its tombstone clock
        // matters now. Asking would also keep naming the room inaccessible for
        // a board whose question is already answered.
        if (board.purgedAt !== null) continue;

        let observed: ObservedLifecycle | null;
        try {
          // The row's room_id is derived server-side from the board id at every
          // write (D3) and exists for exactly this cleanup path.
          observed = await observe(board.boardId, board.roomId);
        } catch {
          inconclusive += 1;
          inaccessible.add(board.roomId);
          continue;
        }

        if (observed === null || observed === "deleted") {
          // Stamped once: the store keeps the FIRST observation, so repeated
          // sweeps do not slide the window forward.
          await config.store.markDeleted(board.boardId, new Date(now()));
        } else if (board.deletedAt !== null) {
          await config.store.clearDeleted(board.boardId);
        }
      }
      return { inconclusive, inaccessibleRooms: [...inaccessible] };
    },

    /**
     * Purge what has been stamped for longer than the window, and nothing else.
     *
     * The purge is Task 7's tombstone upsert — content emptied, row kept, every
     * racing write still loses — so this sweep triggers the deletion without
     * weakening it. A tombstone is itself dropped one further window after the
     * purge, by which time no write from before it can still be in flight.
     */
    sweepRetention: async (olderThanMs = retentionMs): Promise<RetentionSweep> => {
      const cutoff = now() - olderThanMs;
      const boards = await config.store.listBoards();
      const purged: string[] = [];
      const droppedTombstones: string[] = [];
      for (const board of boards) {
        const deletedAt = board.deletedAt === null ? null : board.deletedAt.toISOString();
        if (board.purgedAt === null) {
          // Only a stamped row old enough is purged. An unstamped row is a LIVE
          // board whatever its age, and a younger stamp is still inside its
          // recovery window.
          if (board.deletedAt !== null && board.deletedAt.getTime() <= cutoff) {
            // Audit BEFORE the destruction, so the two ways this pair can fail
            // are both survivable: a sink that throws stops the purge, which is
            // retried next sweep — no destruction can ever be unaudited — and a
            // purge that fails after its audit line is re-purged and re-audited
            // next sweep. At-least-once, and a duplicate intent line is a
            // nuisance where a MISSING destruction line is a finding.
            audit({
              action: "purge",
              boardId: board.boardId,
              roomId: board.roomId,
              deletedAt,
              at: new Date(now()).toISOString(),
            });
            await config.store.purgeBoard(board.boardId);
            purged.push(board.boardId);
          }
        } else {
          // Every tombstoned row, every pass: the purge's own snapshot sweep is
          // a second statement after the tombstone commit, and a crash between
          // the two leaves snapshots holding content the board's flag says is
          // gone. Idempotent and cheap; this is the retry the crash window needs.
          await config.store.deleteSnapshots(board.boardId);
        }
        if (board.purgedAt !== null && board.purgedAt.getTime() <= cutoff) {
          // Same order as the purge, for the same reason.
          audit({
            action: "drop-tombstone",
            boardId: board.boardId,
            roomId: board.roomId,
            deletedAt,
            at: new Date(now()).toISOString(),
          });
          await config.store.dropTombstone(board.boardId);
          droppedTombstones.push(board.boardId);
        }
      }
      return { purged, droppedTombstones };
    },

    /**
     * The explicit, SERVICE-level deletion signal — an operator or a trusted
     * job, never a user-scoped request. Stamps; the retention sweep purges when
     * the window passes, same as an observed deletion.
     */
    markDeleted: (boardId: string): Promise<void> =>
      config.store.markDeleted(boardId, new Date(now())),

    /**
     * A user's authorisation denial reaches the lifecycle HERE, and does
     * nothing — deliberately, and this method exists so the policy has a place
     * to be stated and tested rather than being an absence someone "fixes".
     * The bridge makes 403 and 404 indistinguishable by design, so a denial
     * says nothing about whether the board exists: acting on it would destroy a
     * board that is live for everyone else, triggered by the one person who
     * just lost access to it (D6).
     */
    onDenied: async (_boardId: string): Promise<void> => {
      // Nothing. Not a stamp, not a purge, not a log-and-purge-later.
    },
  };
};

export type Lifecycle = ReturnType<typeof createLifecycle>;
