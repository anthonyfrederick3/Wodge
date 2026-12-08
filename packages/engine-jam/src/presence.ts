import type { BoardEvent, Participant } from "@board-kit/contracts";
import type { JamSession, PeerCursor } from "./session.ts";

/**
 * Presence, split down the middle: the roster goes UP, cursors stay IN.
 *
 * Roster changes become `BoardEvent.roster`, because who is on the board is a
 * fact every shell renders the same way. Cursor positions never cross that
 * boundary: they are geometry in THIS engine's coordinate model, and a
 * `BoardEvent` that carried them would bind the shared port to one canvas's
 * idea of space (spec §5.4). Engine-internal subscribers get them through
 * `onPeerCursors` instead.
 */

/** What presence reads of a session — the subset a `JamSession` satisfies. */
export type PresenceSession = Pick<
  JamSession,
  "sendCursor" | "onCursor" | "onRoster" | "participants"
>;

export interface PresenceOptions {
  /** Minimum interval between outgoing cursor frames. */
  readonly throttleMs?: number;
  /** Injectable clock and timer, so the throttle is assertable without waiting. */
  readonly now?: () => number;
  readonly wait?: (ms: number, fn: () => void) => () => void;
}

export interface Presence {
  /** Publish the local pointer, throttled to one frame per interval. */
  publishCursor(point: { readonly x: number; readonly y: number }): void;
  /** Peer pointers, latest position per peer. Engine-internal: never a BoardEvent. */
  onPeerCursors(handler: (cursors: readonly PeerCursor[]) => void): () => void;
  /** The latest roster. Replaced whole per frame — the session's rule, kept. */
  roster(): readonly Participant[];
  close(): void;
}

/**
 * 20 frames a second, which is smooth enough to read as motion. Every mouse
 * move is a frame on a shared socket; unthrottled, one waving pointer
 * outshouts the document traffic for everyone on the board.
 */
const DEFAULT_THROTTLE_MS = 50;

const defaultWait = (ms: number, fn: () => void): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => {
    clearTimeout(timer);
  };
};

export const createPresence = (
  session: PresenceSession,
  onEvent?: (event: BoardEvent) => void,
  options: PresenceOptions = {},
): Presence => {
  const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? defaultWait;

  // Seeded, not started empty: a presence built after the roster arrived would
  // otherwise report nobody until the next membership change.
  let roster: readonly Participant[] = session.participants();
  /** Latest position per peer. Keyed by roster membership: leavers are evicted. */
  const cursors = new Map<string, PeerCursor>();
  const cursorHandlers = new Set<(cursors: readonly PeerCursor[]) => void>();
  let closed = false;

  const notifyCursors = (): void => {
    const snapshot: readonly PeerCursor[] = [...cursors.values()];
    for (const handler of cursorHandlers) handler(snapshot);
  };

  const offCursor = session.onCursor((cursor) => {
    cursors.set(cursor.userId, cursor);
    // Delivered to engine-internal subscribers and NOWHERE else: no BoardEvent
    // leaves this handler, which is the whole split.
    notifyCursors();
  });

  const offRoster = session.onRoster((participants) => {
    // REPLACED, never merged — same rule the session applies, kept on the way
    // up so a reconnect's fresh roster does not resurrect leavers here.
    roster = participants;
    const present = new Set(participants.map((participant) => participant.userId));
    let departed = false;
    for (const userId of [...cursors.keys()]) {
      if (present.has(userId)) continue;
      cursors.delete(userId);
      departed = true;
    }
    // Roster fields only. The cursor map never rides along, so coordinates
    // cannot reach the shell even by accident of shape.
    onEvent?.({ type: "roster", participants });
    if (departed) notifyCursors();
  });

  /** Trailing-edge state: the latest unsent point, and the timer that will send it. */
  let lastSentAt: number | null = null;
  let queued: { readonly x: number; readonly y: number } | null = null;
  let cancelTrailing: (() => void) | null = null;

  const sendNow = (point: { readonly x: number; readonly y: number }): void => {
    lastSentAt = now();
    session.sendCursor(point.x, point.y);
  };

  return {
    publishCursor: (point) => {
      if (closed) return;
      const at = now();
      if (lastSentAt === null || at - lastSentAt >= throttleMs) {
        sendNow(point);
        return;
      }
      // Inside the interval: hold the LATEST point and send it when the
      // interval ends. Dropping it instead would freeze every peer's view of
      // this cursor mid-path, at wherever the throttle happened to cut.
      queued = point;
      // `??=`: one trailing timer at a time — later points inside the same
      // interval replace `queued`, not the timer.
      cancelTrailing ??= wait(lastSentAt + throttleMs - at, () => {
        cancelTrailing = null;
        if (closed || queued === null) return;
        const trailing = queued;
        queued = null;
        sendNow(trailing);
      });
    },
    onPeerCursors: (handler) => {
      cursorHandlers.add(handler);
      return () => cursorHandlers.delete(handler);
    },
    roster: () => roster,
    close: () => {
      // Detached, not merely flagged: a listener left registered is called for
      // frames that arrive after the caller stopped listening — for the shell,
      // an event after unmount, the one thing the port forbids.
      closed = true;
      offCursor();
      offRoster();
      cancelTrailing?.();
      cancelTrailing = null;
      queued = null;
      roster = [];
      cursors.clear();
    },
  };
};
