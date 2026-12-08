import { applyUpdate } from "./apply.js";
import type { SceneElement } from "./reconcile.js";
import type { SceneStore } from "./store.js";

/**
 * Every open board: who has it open, what the live scene is, and the fan-out.
 *
 * The scene is held in memory while ANYONE has the board open and evicted when
 * the last participant leaves — held state for a board nobody has open is a leak
 * per board, for the life of the process. Persistence happens through the CAS
 * store on every applied update, so a crash loses at most the update in flight.
 */

export interface RoomMember {
  readonly userId: string;
  readonly displayName: string;
  /** JSON-safe, straight from the grant: this array crosses the socket. */
  capabilities: readonly string[];
  /**
   * Monotonic freshness stamp, written by the room on join and on every
   * re-grade. The roster lists one entry per PERSON, and when a person holds
   * several connections the freshest GRADE must win — insertion order picks the
   * newest socket instead, whose grant may predate a demotion an older tab just
   * received.
   */
  gradedAt?: number;
  /** Delivery. Failures are the caller's problem; the room only fans out. */
  readonly send: (frame: Record<string, unknown>) => void;
}

/**
 * How many applied update ids each board remembers.
 *
 * Sized to a reconnect's worth of edits, not to history: the window exists to
 * suppress the REBROADCAST of a replay, not to make the merge safe — an id
 * evicted before its replay is re-applied, which reconciliation's idempotence
 * makes harmless. The vectors pin that.
 */
const APPLIED_IDS = 512;

interface BoardRoom {
  readonly members: Set<RoomMember>;
  elements: readonly SceneElement[];
  /**
   * Applied update ids, insertion-ordered so the oldest fall off first.
   *
   * PER BOARD, not per connection: a replay arrives on a NEW socket by
   * definition, because the old one is what dropped.
   */
  readonly applied: Set<string>;
}

export const createJamRooms = (deps: { readonly store: SceneStore }) => {
  const rooms = new Map<string, BoardRoom>();
  // A counter, not a clock: two grades in one millisecond still order, and the
  // tests need no time control.
  let gradeSeq = 0;

  const rosterFrame = (room: BoardRoom): Record<string, unknown> => {
    // ONE entry per person, not per connection. The same user opens the board
    // in two tabs — or StrictMode double-mounts in dev — and a per-connection
    // roster lists them twice: every client keys its presence UI by userId, so
    // the duplicate is at best a React key collision and at worst a phantom
    // second participant. The FRESHEST GRADE wins, by stamp: insertion order
    // would pick the newest socket, whose grant may predate a demotion an older
    // tab just received.
    const byUser = new Map<string, RoomMember>();
    for (const member of room.members) {
      const held = byUser.get(member.userId);
      if (held === undefined || (member.gradedAt ?? 0) >= (held.gradedAt ?? 0)) {
        byUser.set(member.userId, member);
      }
    }
    return {
      type: "roster",
      participants: [...byUser.values()].map((member) => ({
        userId: member.userId,
        displayName: member.displayName,
        capabilities: member.capabilities,
      })),
    };
  };

  const broadcastRoster = (room: BoardRoom): void => {
    // EVERYONE, including whoever just changed: the roster is the only way
    // presence reaches a client, and the change's subject needs their own row
    // updated too.
    const frame = rosterFrame(room);
    for (const member of room.members) member.send(frame);
  };

  return {
    /**
     * Register a member and hand back the current scene.
     *
     * The FIRST join loads from the store; later joins read memory, which is
     * ahead of or equal to the store — never behind, because every applied
     * update writes through.
     */
    join: async (boardId: string, member: RoomMember): Promise<readonly SceneElement[]> => {
      let room = rooms.get(boardId);
      if (room === undefined) {
        // The board's row exists from the moment someone OPENS it, not from the
        // first edit: snapshots reference it by foreign key, and a board opened
        // and snapshotted before anyone draws is the first thing a new board
        // does.
        await deps.store.ensureBoard(boardId);
        const elements = await deps.store.loadScene(boardId);
        // Re-check after the await: two first-joiners race the load, and the
        // second overwriting the first's room would strand the first's members
        // in an evicted object no broadcast can reach.
        room = rooms.get(boardId) ?? { members: new Set(), elements, applied: new Set() };
        rooms.set(boardId, room);
      }
      gradeSeq += 1;
      member.gradedAt = gradeSeq;
      room.members.add(member);
      broadcastRoster(room);
      return room.elements;
    },

    /**
     * Apply an update: persist through the CAS store, remember its id, update
     * the live scene.
     *
     * Persistence FIRST — the caller acknowledges only after this resolves, and
     * an ack the store did not earn means a crash loses work the sender was
     * told is safe.
     */
    apply: async (
      boardId: string,
      updateId: string,
      incoming: readonly SceneElement[],
    ): Promise<void> => {
      const merged = await applyUpdate(deps.store, boardId, incoming);
      const room = rooms.get(boardId);
      if (room !== undefined) {
        room.elements = merged;
        room.applied.add(updateId);
        if (room.applied.size > APPLIED_IDS) {
          const oldest = room.applied.values().next().value;
          if (oldest !== undefined) room.applied.delete(oldest);
        }
      }
    },

    /** Whether this update was already applied — the replay suppressor. */
    hasApplied: (boardId: string, updateId: string): boolean =>
      rooms.get(boardId)?.applied.has(updateId) ?? false,

    /** Deliver a frame to every member of the board except the sender. */
    broadcast: (boardId: string, from: RoomMember, frame: Record<string, unknown>): void => {
      const room = rooms.get(boardId);
      if (room === undefined) return;
      for (const member of room.members) {
        if (member !== from) member.send(frame);
      }
    },

    /**
     * Record a re-graded member's capabilities and tell the room.
     *
     * The roster carries capabilities, so a demotion changes it for EVERYONE: a
     * relay that only told the demoted user would leave the rest of the room
     * believing they are still looking at an editor.
     */
    updateCapabilities: (
      boardId: string,
      member: RoomMember,
      capabilities: readonly string[],
    ): void => {
      const room = rooms.get(boardId);
      if (room === undefined || !room.members.has(member)) return;
      // EVERY connection this user holds, not just the one that was re-graded:
      // the grade is a fact about the user on this board, and a grade pinned to
      // one socket is discarded with it — the re-graded tab closes, the roster
      // rebuilds from a surviving stale sibling, and a demotion quietly undoes
      // itself until that socket's own revalidation. (Write gating stays
      // per-connection: each socket still enforces its own grant on its own
      // revalidation cadence; this is about what the room is SHOWN.)
      //
      // And IDEMPOTENT, broadcasting only on change: connections call this on
      // every successful revalidation — that is what lets a survivor's
      // unchanged-looking answer correct a roster its departed sibling demoted —
      // and an unconditional broadcast would re-announce every roster to every
      // member on every interval.
      const changed = [...room.members].some(
        (sibling) =>
          sibling.userId === member.userId &&
          (sibling.capabilities.length !== capabilities.length ||
            sibling.capabilities.some((capability, index) => capabilities[index] !== capability)),
      );
      if (!changed) return;
      gradeSeq += 1;
      for (const sibling of room.members) {
        if (sibling.userId !== member.userId) continue;
        sibling.capabilities = capabilities;
        sibling.gradedAt = gradeSeq;
      }
      broadcastRoster(room);
    },

    leave: (boardId: string, member: RoomMember): void => {
      const room = rooms.get(boardId);
      if (room === undefined) return;
      if (!room.members.delete(member)) return;
      if (room.members.size === 0) {
        // The last participant left: the scene is already persisted (every
        // applied update wrote through), so memory is the only copy being
        // dropped — and keeping it would leak one scene per board ever opened.
        rooms.delete(boardId);
        return;
      }
      broadcastRoster(room);
    },

    roster: (boardId: string): readonly RoomMember[] => [...(rooms.get(boardId)?.members ?? [])],

    /** The live scene, for a snapshot of the board as it is right now. */
    currentScene: (boardId: string): readonly SceneElement[] => rooms.get(boardId)?.elements ?? [],

    /** Durable snapshots, delegated so the connection needs no store of its own. */
    takeSnapshot: (boardId: string): Promise<string> =>
      deps.store.saveSnapshot(boardId, rooms.get(boardId)?.elements ?? []),
    loadSnapshot: (
      snapshotId: string,
    ): Promise<{ boardId: string; elements: readonly SceneElement[] } | null> =>
      deps.store.loadSnapshot(snapshotId),

    /** How many boards are held open right now — an operational counter. */
    openBoards: (): number => rooms.size,
  };
};

export type JamRooms = ReturnType<typeof createJamRooms>;
