import type { Participant } from "@board-kit/contracts";
import { createConnectionTracker, type ConnectionStatus } from "./connection-status.ts";
import type { JamElement } from "./document.ts";
import { reconcile } from "./reconcile.ts";

/**
 * The live wire to the relay, as `JamDocument`'s eventual backing.
 *
 * Speaks Task 9's protocol: a snapshot on connect, `update`/`ack`/`reject`,
 * change-only `grant` frames, whole-roster `roster` frames, and cursors that are
 * presence rather than document. Everything JSON — which is why capabilities
 * arrive as ARRAYS and are decoded into the `Set` the contract promises at this
 * one boundary: `JSON.stringify(new Set(...))` is `{}`, so a Set that crossed the
 * wire uncoded would empty every capability of every participant with no error
 * raised anywhere.
 *
 * The session OUTLIVES its socket. The scene is held as an authoritative base —
 * what the relay has confirmed — with the unacknowledged edits reapplied over it,
 * so that retiring or discarding an edit is a recomputation rather than a
 * surgery: a reject rolls the refused work off the canvas, and a reconnect's
 * fresh snapshot replaces the base while the overlay replays on top.
 */

/** What the session needs of a socket. A browser WebSocket adapts to it; so does a fake. */
export interface SessionSocket {
  send(data: string): void;
  close(): void;
  onMessage(handler: (data: string) => void): void;
  onClose(handler: () => void): void;
}

export interface ReconnectPolicy {
  /** First retry delay; doubles per consecutive failure. */
  readonly baseDelayMs?: number;
  /** Where the doubling stops. */
  readonly maxDelayMs?: number;
  /** Consecutive failures after which the session gives up and closes. */
  readonly maxAttempts?: number;
}

export interface JamSessionDeps {
  /**
   * The relay's WebSocket origin — a value, or a thunk resolved on EVERY
   * connection attempt like the ticket below. The thunk form exists for hosts
   * that must ask another process where the relay is (the desktop build reads
   * it from the shell's environment through a command); resolving per attempt
   * keeps this dependency shaped like the ticket rather than inventing a
   * second lifecycle.
   */
  readonly url: string | (() => Promise<string>);
  readonly boardId: string;
  /**
   * The ticket THUNK — `boardSyncTicket(boardId)` — never a value.
   *
   * Every connection attempt invokes it again, reconnects included, without
   * checking whether the previous ticket might still be valid: a ticket short
   * enough to be safe has expired by the time a reconnect needs one, and
   * single-use means even an unexpired one is spent. A session that captured a
   * credential opens exactly one socket and then cannot recover.
   */
  readonly ticket: () => Promise<string>;
  /** Injectable transport. The default adapts a browser WebSocket. */
  readonly connect?: (url: string, protocols: readonly string[]) => SessionSocket;
  readonly reconnect?: ReconnectPolicy;
  /**
   * Injectable timer, returning a cancel. Injected because backoff that really
   * waits would make every test of it wait too.
   */
  readonly wait?: (ms: number, fn: () => void) => () => void;
  /** Injectable randomness for the backoff jitter, `[0, 1)` like `Math.random`. */
  readonly random?: () => number;
}

interface WireParticipant {
  readonly userId: string;
  readonly displayName: string;
  readonly capabilities: readonly string[];
}

/** A peer's pointer, as presence. Engine-internal: see `presence.ts`. */
export interface PeerCursor {
  readonly userId: string;
  readonly x: number;
  readonly y: number;
}

/** An edit the session will never retry: the relay refused it, or the grant narrowed. */
export interface EditRejection {
  readonly updateId: string;
  readonly reason: string;
}

/**
 * The reason given for edits discarded on a reconnect that lost write.
 *
 * A NAMED reason rather than a second channel: the consequence for the caller is
 * identical to a relay reject — the edit is gone and whoever awaits it must hear
 * so — and two channels would mean every consumer wiring both or missing one.
 */
export const WRITE_REVOKED = "write-capability-revoked";

/**
 * The one place wire capabilities become the contract's `Set`.
 *
 * Decoding in two places would be harmless; decoding in none empties every set.
 * One named boundary is what keeps the count at exactly one.
 */
const decodeParticipant = (wire: WireParticipant): Participant => ({
  userId: wire.userId,
  displayName: wire.displayName,
  capabilities: new Set(Array.isArray(wire.capabilities) ? wire.capabilities : []),
});

const defaultConnect = (url: string, protocols: readonly string[]): SessionSocket => {
  const socket = new WebSocket(url, [...protocols]);
  return {
    send: (data) => {
      socket.send(data);
    },
    close: () => {
      socket.close();
    },
    onMessage: (handler) => {
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") handler(event.data);
      });
    },
    onClose: (handler) => {
      socket.addEventListener("close", handler);
    },
  };
};

const defaultWait = (ms: number, fn: () => void): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => {
    clearTimeout(timer);
  };
};

export interface JamSession {
  /**
   * Resolves when the first snapshot has arrived — the moment the scene exists.
   *
   * REJECTS when the connection cannot be established at all: a mint the relay
   * refused, a transport whose constructor threw, a socket closed before its
   * snapshot. That is a MOUNT failure, surfaced to the caller still awaiting it
   * — never a reconnect loop, which would turn a refused connection into a hang
   * with side effects. Reconnection begins only after this has resolved.
   */
  readonly ready: Promise<void>;
  scene(): readonly JamElement[];
  /**
   * Send a local edit, if BOTH graders currently allow it.
   *
   * Returns the update's id — the name its `ack` or rejection will carry — or
   * `null` when refused, so a caller can keep the edit held rather than
   * believing it is on its way. While disconnected the edit is queued and
   * replayed by the next successful reconnect, under the same id.
   */
  applyLocal(elements: readonly JamElement[]): string | null;
  onRemote(listener: (scene: readonly JamElement[]) => void): () => void;
  /** The latest roster the relay sent. REPLACED whole per frame, never merged. */
  participants(): readonly Participant[];
  onRoster(listener: (participants: readonly Participant[]) => void): () => void;
  /**
   * The last grant the relay announced, or `null` before the snapshot.
   *
   * A GETTER alongside the event, unlike the port's `onCapabilities`: the
   * session's first grant arrives with the snapshot, which the ordinary flow —
   * create, await `ready`, then build on top — has already consumed before any
   * consumer exists. An event-only session would hand every consumer the same
   * race this getter ends.
   */
  grant(): ReadonlySet<string> | null;
  onGrant(listener: (capabilities: ReadonlySet<string>) => void): () => void;
  /** An edit the relay confirmed. What resolves a commit. */
  onAck(listener: (updateId: string) => void): () => void;
  /** An edit that will never land: relay-refused, or discarded on a narrowed grant. */
  onReject(listener: (rejection: EditRejection) => void): () => void;
  /** A peer's cursor frame. Presence, not document — see `presence.ts`. */
  onCursor(listener: (cursor: PeerCursor) => void): () => void;
  setShellCapabilities(capabilities: ReadonlySet<string>): void;
  canWrite(): boolean;
  /** Updates sent and not yet acknowledged — what a reconnect must resend. */
  pendingUpdates(): readonly { updateId: string; elements: readonly JamElement[] }[];
  sendCursor(x: number, y: number): void;
  /**
   * Ask the relay to persist the scene as it is right now, resolving with the
   * durable snapshot's id. Rejects when the relay cannot persist it, or when the
   * socket is closed or between connections — a snapshot is a promise about
   * storage, and only the relay can make it.
   */
  takeSnapshot(): Promise<string>;
  /** Engine-internal transport state. Not a `BoardEvent`: see `connection-status.ts`. */
  status(): ConnectionStatus;
  onStatus(listener: (status: ConnectionStatus) => void): () => void;
  close(): void;
}

export const createJamSession = (deps: JamSessionDeps): JamSession => {
  const baseDelayMs = deps.reconnect?.baseDelayMs ?? 1000;
  const maxDelayMs = deps.reconnect?.maxDelayMs ?? 30000;
  const maxAttempts = deps.reconnect?.maxAttempts ?? 10;
  const wait = deps.wait ?? defaultWait;
  const random = deps.random ?? Math.random;

  /**
   * What the relay has CONFIRMED holds: the snapshot, remote updates, and our
   * own acknowledged edits.
   */
  let authoritative: readonly JamElement[] = [];
  /** What the user sees: `authoritative` with the pending edits reapplied. */
  let scene: readonly JamElement[] = [];
  /** Unacknowledged local edits, in the order they were made. */
  const pending = new Map<string, readonly JamElement[]>();
  /** Snapshot requests awaiting the relay's answer, keyed by request id. */
  const snapshotWaiters = new Map<
    string,
    { resolve: (snapshotId: string) => void; reject: (cause: Error) => void }
  >();
  let participants: readonly Participant[] = [];
  let lastGrant: ReadonlySet<string> | null = null;
  let serverCanWrite = false;
  /** The shell's grant. Starts permissive: the shell states it at mount. */
  let shellCapabilities: ReadonlySet<string> = new Set(["view", "comment", "edit"]);
  const remoteListeners = new Set<(s: readonly JamElement[]) => void>();
  const rosterListeners = new Set<(p: readonly Participant[]) => void>();
  const grantListeners = new Set<(c: ReadonlySet<string>) => void>();
  const ackListeners = new Set<(updateId: string) => void>();
  const rejectListeners = new Set<(rejection: EditRejection) => void>();
  const cursorListeners = new Set<(cursor: PeerCursor) => void>();
  const status = createConnectionTracker();

  let closed = false;
  let socket: SessionSocket | null = null;
  /** This socket has delivered its snapshot: sends are meaningful again. */
  let socketLive = false;
  /** SOME socket has: `ready` resolved, and a later close means reconnect, not failure. */
  let everLive = false;
  /** Consecutive failed reconnect attempts. Reset by a snapshot, compared to `maxAttempts`. */
  let failures = 0;
  let cancelRetry: (() => void) | null = null;

  let markReady: () => void = () => undefined;
  let failReady: (cause: unknown) => void = () => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    failReady = reject;
  });
  // Pre-observed, so rejecting it is never an UNHANDLED rejection: an owner that
  // closes a session without ever awaiting ready — the ordinary teardown path —
  // must not crash the process for it. Real awaiters still see the rejection.
  ready.catch(() => undefined);

  /** `scene` from first principles, so retiring an edit is arithmetic, not surgery. */
  const recompute = (): void => {
    let next = authoritative;
    for (const elements of pending.values()) next = reconcile(next, elements);
    scene = next;
  };

  const notifyScene = (): void => {
    for (const listener of remoteListeners) listener(scene);
  };

  const announceGrant = (capabilities: readonly string[]): void => {
    const decoded: ReadonlySet<string> = new Set(Array.isArray(capabilities) ? capabilities : []);
    lastGrant = decoded;
    for (const listener of grantListeners) listener(decoded);
  };

  const mayWrite = (): boolean => shellCapabilities.has("edit") && serverCanWrite;

  const sendUpdate = (
    to: SessionSocket,
    updateId: string,
    elements: readonly JamElement[],
  ): void => {
    to.send(JSON.stringify({ type: "update", updateId, elements }));
  };

  const handleFrame = (data: string): void => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (frame.type === "snapshot") {
      const live = socket;
      authoritative = Array.isArray(frame.elements) ? (frame.elements as JamElement[]) : [];
      serverCanWrite = frame.canWrite === true;
      socketLive = true;
      failures = 0;
      // The snapshot's grant goes upward through the SAME path a later grant
      // frame takes. A session that reports its grant only when it changes never
      // reports the first one — and the first one is the whole reason the
      // snapshot carries capabilities at all. On a reconnect this is also how a
      // demotion the session slept through reaches the shell.
      announceGrant((frame.capabilities as string[] | undefined) ?? []);
      // Only a reconnect finds anything pending — edits cannot be made before
      // the first snapshot grants write. Replay if the fresh grant still allows;
      // discard AND report if it does not, because replaying would be a write
      // the server refuses and keeping it silently would leave the canvas
      // showing work no one else can see.
      if (pending.size > 0 && live !== null) {
        if (mayWrite()) {
          for (const [updateId, elements] of pending) sendUpdate(live, updateId, elements);
        } else {
          const discarded = [...pending.keys()];
          pending.clear();
          for (const updateId of discarded) {
            for (const listener of rejectListeners) listener({ updateId, reason: WRITE_REVOKED });
          }
        }
      }
      // The snapshot REPLACES the base; the surviving overlay reapplies on top.
      recompute();
      status.set("live");
      everLive = true;
      markReady();
      notifyScene();
      return;
    }
    if (frame.type === "update") {
      const incoming = Array.isArray(frame.elements) ? (frame.elements as JamElement[]) : [];
      authoritative = reconcile(authoritative, incoming);
      recompute();
      notifyScene();
      return;
    }
    if (frame.type === "ack") {
      if (typeof frame.updateId !== "string") return;
      const elements = pending.get(frame.updateId);
      if (elements === undefined) return;
      // Folded into the base BEFORE leaving the overlay: an acknowledged edit is
      // confirmed held, and must survive the rollback of a later rejected one.
      authoritative = reconcile(authoritative, elements);
      pending.delete(frame.updateId);
      recompute();
      for (const listener of ackListeners) listener(frame.updateId);
      return;
    }
    if (frame.type === "reject") {
      // The relay refused it, so it will never be acked — and replaying it on
      // reconnect would just be refused again, forever. Retiring it is not
      // enough: the elements are in the visible scene at the HIGHER version, so
      // reconciling any fresh snapshot would keep them and the writer could not
      // tell refused work from saved work. Recomputing from the base rolls it
      // off the canvas, and the scene notification makes the surface show that.
      if (typeof frame.updateId !== "string" || !pending.has(frame.updateId)) return;
      pending.delete(frame.updateId);
      recompute();
      notifyScene();
      const reason = typeof frame.reason === "string" ? frame.reason : "rejected";
      for (const listener of rejectListeners) listener({ updateId: frame.updateId, reason });
      return;
    }
    if (frame.type === "snapshot-taken" || frame.type === "snapshot-error") {
      const requestId = frame.requestId;
      if (typeof requestId !== "string") return;
      const waiter = snapshotWaiters.get(requestId);
      if (waiter === undefined) return;
      snapshotWaiters.delete(requestId);
      if (frame.type === "snapshot-taken" && typeof frame.snapshotId === "string") {
        waiter.resolve(frame.snapshotId);
      } else {
        // The relay could not persist it. A fabricated id here would tell the
        // shell a snapshot exists that nothing stores — the exact failure durable
        // snapshots were built to remove.
        waiter.reject(new Error("The relay could not take a snapshot"));
      }
      return;
    }
    if (frame.type === "grant") {
      serverCanWrite = frame.canWrite === true;
      announceGrant((frame.capabilities as string[] | undefined) ?? []);
      return;
    }
    if (frame.type === "roster") {
      const wire = Array.isArray(frame.participants)
        ? (frame.participants as WireParticipant[])
        : [];
      // REPLACED, never merged: the frame is the whole roster, and on a
      // reconnect a merge would keep ghosts of everyone who left during the gap.
      participants = wire.map(decodeParticipant);
      for (const listener of rosterListeners) listener(participants);
      return;
    }
    if (frame.type === "cursor") {
      if (
        typeof frame.userId === "string" &&
        typeof frame.x === "number" &&
        typeof frame.y === "number"
      ) {
        const cursor: PeerCursor = { userId: frame.userId, x: frame.x, y: frame.y };
        for (const listener of cursorListeners) listener(cursor);
      }
    }
  };

  const scheduleRetry = (): void => {
    if (closed) return;
    if (failures >= maxAttempts) {
      // Bounded: an unreachable relay should not be polled forever by every tab
      // that was ever open on a board. Giving up closes the session, which is
      // what settles any commit still waiting on a replay.
      closed = true;
      status.set("closed");
      return;
    }
    status.set("reconnecting");
    const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** failures);
    // Half the band is the floor: full-range jitter can draw ~0, and every
    // client dropped by one relay restart reconnecting in the same instant is
    // the stampede backoff exists to prevent.
    const delay = cap / 2 + random() * (cap / 2);
    cancelRetry = wait(delay, () => {
      cancelRetry = null;
      // A cancelled timer that fires anyway — a fake, or a clear that raced —
      // must not open a socket nobody owns after `close()`.
      if (closed) return;
      void open();
    });
  };

  /** A socket ended, ours or an attempt's. `wasLive` decides whose outage this is. */
  const handleClosed = (wasLive: boolean): void => {
    socket = null;
    socketLive = false;
    // Snapshot answers cannot cross a reconnect: the relay correlates by
    // request id per connection, so a waiter left pending here waits forever.
    for (const [requestId, waiter] of snapshotWaiters) {
      snapshotWaiters.delete(requestId);
      waiter.reject(new Error("The connection closed before the snapshot was confirmed"));
    }
    if (closed) return;
    if (!everLive) {
      // A native WebSocket's constructor succeeds and reports handshake
      // failure ASYNCHRONOUSLY, as a close — so a relay that refused the
      // connection (4403, an expired ticket, a dead port) never reaches the
      // open() catch. A close before the first snapshot is a connection that
      // never was: a MOUNT failure for the caller awaiting ready, not the start
      // of a reconnect loop behind its back.
      closed = true;
      status.set("closed");
      failReady(new Error("The connection closed before a snapshot arrived"));
      return;
    }
    // A live socket dropping starts a fresh outage; an attempt's socket closing
    // before its snapshot is one more consecutive failure of this outage.
    if (!wasLive) failures += 1;
    scheduleRetry();
  };

  const open = async (): Promise<void> => {
    try {
      // A FRESH ticket per attempt, from the thunk (see `JamSessionDeps.ticket`)
      // — and the url resolved beside it, which may be a thunk too. One await,
      // one staleness check.
      const [ticket, url] = await Promise.all([
        deps.ticket(),
        typeof deps.url === "function" ? deps.url() : deps.url,
      ]);
      if (closed) return;
      const connect = deps.connect ?? defaultConnect;
      const opened = connect(`${url}?board=${encodeURIComponent(deps.boardId)}`, [
        "jam.v1",
        `jam.ticket.${ticket}`,
      ]);
      socket = opened;
      socketLive = false;
      // Both handlers check the socket is still CURRENT: a replaced socket's
      // late close or straggling frame must not tear down its successor.
      opened.onMessage((data) => {
        if (socket !== opened || closed) return;
        handleFrame(data);
      });
      opened.onClose(() => {
        if (socket !== opened) return;
        handleClosed(socketLive);
      });
    } catch (cause) {
      // Surfaced, never thrown into the void: `open` is fire-and-forget, so an
      // escape here is an unhandled rejection AND a `ready` that never settles.
      if (closed) return;
      if (!everLive) {
        closed = true;
        status.set("closed");
        failReady(cause instanceof Error ? cause : new Error(String(cause)));
        return;
      }
      // A failed mint during an outage is one more failed attempt, not the end:
      // the relay that dropped us may be the same one refusing mints right now.
      failures += 1;
      scheduleRetry();
    }
  };
  void open();

  return {
    ready,
    scene: () => scene,
    applyLocal: (elements) => {
      // A closed session queues nothing: an edit put into pending here would be
      // replayed by a reconnect that is never coming.
      if (closed) return null;
      // BOTH graders, every send. The two read the same facts by different
      // paths at different times: the shell knows about a demotion the relay
      // has not re-graded yet, and the relay knows about one the shell's host
      // has not synced yet. Neither alone is the control. While disconnected
      // the LAST KNOWN server grant decides — optimistically, because the
      // reconnect re-grades and discards if it narrowed.
      if (!mayWrite()) return null;
      const updateId = crypto.randomUUID();
      pending.set(updateId, elements);
      recompute();
      // Queued regardless; SENT only over a socket that has its snapshot. An
      // edit made during the gap rides the replay instead of vanishing.
      if (socket !== null && socketLive) sendUpdate(socket, updateId, elements);
      return updateId;
    },
    onRemote: (listener) => {
      remoteListeners.add(listener);
      return () => remoteListeners.delete(listener);
    },
    participants: () => participants,
    onRoster: (listener) => {
      rosterListeners.add(listener);
      return () => rosterListeners.delete(listener);
    },
    grant: () => lastGrant,
    onGrant: (listener) => {
      grantListeners.add(listener);
      return () => grantListeners.delete(listener);
    },
    onAck: (listener) => {
      ackListeners.add(listener);
      return () => ackListeners.delete(listener);
    },
    onReject: (listener) => {
      rejectListeners.add(listener);
      return () => rejectListeners.delete(listener);
    },
    onCursor: (listener) => {
      cursorListeners.add(listener);
      return () => cursorListeners.delete(listener);
    },
    setShellCapabilities: (capabilities) => {
      shellCapabilities = capabilities;
    },
    canWrite: mayWrite,
    pendingUpdates: () =>
      [...pending.entries()].map(([updateId, elements]) => ({ updateId, elements })),
    sendCursor: (x, y) => {
      // Dropped, not queued, while disconnected: a cursor is where the pointer
      // IS, and replaying where it was would show peers a tour of stale spots.
      if (closed || socket === null || !socketLive) return;
      socket.send(JSON.stringify({ type: "cursor", x, y }));
    },
    takeSnapshot: () => {
      // Rejected rather than queued across a gap: a snapshot is "the scene as it
      // is NOW", and one taken after a reconnect replays would capture a scene
      // the caller never looked at when they asked.
      if (closed || socket === null || !socketLive) {
        return Promise.reject(new Error("Cannot snapshot while disconnected"));
      }
      const requestId = crypto.randomUUID();
      const answer = new Promise<string>((resolve, reject) => {
        snapshotWaiters.set(requestId, { resolve, reject });
      });
      socket.send(JSON.stringify({ type: "snapshot-take", requestId }));
      return answer;
    },
    status: status.get,
    onStatus: status.onChange,
    close: () => {
      if (closed && socket === null && cancelRetry === null) return;
      closed = true;
      cancelRetry?.();
      cancelRetry = null;
      socket?.close();
      socket = null;
      status.set("closed");
      // The native close EVENT is asynchronous, and handleClosed ignores a
      // socket already nulled — so the waiter cleanup there never runs for an
      // owner-initiated close, and a snapshot awaiting the relay's answer would
      // hang forever on a session its owner already tore down.
      for (const [requestId, waiter] of snapshotWaiters) {
        snapshotWaiters.delete(requestId);
        waiter.reject(new Error("The session was closed before the snapshot was confirmed"));
      }
      // Nobody is waiting for a session its owner just closed — but a `ready`
      // left pending keeps any straggling awaiter hanging.
      failReady(new Error("The session was closed"));
    },
  };
};
