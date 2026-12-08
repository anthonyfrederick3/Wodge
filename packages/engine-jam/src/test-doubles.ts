import type { BoardEngine, CapabilitySet, Participant } from "@board-kit/contracts";
import type { ConformanceDriver } from "@board-kit/contracts/conformance";
import type { JamDocument, JamElement } from "./document.ts";
import { createJamEngine } from "./engine.ts";
import { reconcile } from "./reconcile.ts";
import type { EditRejection, JamSession } from "./session.ts";
import type { JamSurfaceOptions, MountSurface } from "./surface.ts";

/**
 * Doubles that let the engine be verified with no service running.
 *
 * A real double, not a stub returning empties. Two sessions opened on one board
 * see each other's edits, a joining participant reaches the roster, and a commit
 * resolves only after the document has taken it — because those are the behaviours
 * the engine's own events are derived from, and a double that skipped them would
 * let the engine pass conformance by emitting nothing.
 */

/**
 * A starting scene, so the index cases are not vacuous.
 *
 * Conformance requires a non-empty index and asks for a comment anchor naming a
 * node from it. A board with no elements would satisfy every shape assertion by
 * having nothing to check. The arrow is here because connectors carry the only
 * structural information on a board, and the suite's connector assertions
 * silently never run for an engine whose fixture has none.
 */
export const FIXTURE_ELEMENTS: readonly JamElement[] = [
  { id: "rect-1", type: "rectangle", x: 0, y: 0, width: 120, height: 80 },
  { id: "rect-2", type: "rectangle", x: 200, y: 0, width: 120, height: 80 },
  {
    id: "arrow-1",
    type: "arrow",
    x: 120,
    y: 40,
    width: 80,
    height: 0,
    startBinding: { elementId: "rect-1" },
    endBinding: { elementId: "rect-2" },
  },
];

const SELF: Participant = {
  userId: "@me:agency.gov",
  displayName: "Me",
  // The roster carries each participant's capabilities, so the double has to state
  // them: a roster that omitted them would let the engine pass the roster case
  // while publishing a shape the shell cannot render.
  capabilities: new Set(["view", "comment", "edit"]),
};

/**
 * One shared board, with as many connections as the test opens.
 *
 * Scoped to a board id rather than global: two boards must not see each other's
 * elements, and a module-level scene would make that impossible to test.
 */
export const createMemoryBoard = (
  initial: readonly JamElement[] = FIXTURE_ELEMENTS,
): {
  connect: (boardId: string) => JamDocument;
  /** Drive a remote participant arriving, as the relay's roster would. */
  join: (participant: Participant) => void;
  /** Drive the document's authority changing, as its service would. */
  reportCapabilities: (capabilities: CapabilitySet) => void;
  /** Snapshot ids handed out so far, oldest first. */
  snapshots: () => readonly string[];
  /** Scenes as they were committed, so a test can see what the engine sent. */
  commits: () => readonly (readonly JamElement[])[];
} => {
  const scenes = new Map<string, readonly JamElement[]>();
  const rosters = new Map<string, readonly Participant[]>();
  const elementListeners = new Map<string, Set<(e: readonly JamElement[]) => void>>();
  const rosterListeners = new Map<string, Set<(p: readonly Participant[]) => void>>();
  const capabilityListeners = new Set<(c: CapabilitySet) => void>();
  /**
   * How many connections each board still has open, so a join reaches every live
   * one and none of the closed ones.
   *
   * A count rather than a set of ids: a board is reachable while ANY connection to
   * it is open, and the last one closing has to take the board with it.
   */
  const openConnections = new Map<string, number>();
  const snapshots: string[] = [];
  const commits: (readonly JamElement[])[] = [];
  // Deterministic ids: a random or clock-based one makes a failure unreproducible,
  // and the engine treats them as opaque anyway.
  let nextSnapshot = 1;

  const listenersFor = <T>(map: Map<string, Set<T>>, boardId: string): Set<T> => {
    const existing = map.get(boardId);
    if (existing) return existing;
    const created = new Set<T>();
    map.set(boardId, created);
    return created;
  };

  const sceneOf = (boardId: string): readonly JamElement[] => scenes.get(boardId) ?? initial;
  const rosterOf = (boardId: string): readonly Participant[] => rosters.get(boardId) ?? [SELF];

  return {
    connect: (boardId) => {
      openConnections.set(boardId, (openConnections.get(boardId) ?? 0) + 1);
      let open = true;
      /** This connection's own subscriptions, so closing it detaches exactly them. */
      const mine: (() => void)[] = [];

      /**
       * Register with a FRESH identity per subscription.
       *
       * The listener sets are keyed by function identity, so two connections that
       * pass the same callback — a shared helper in a test, or the engine mounting
       * twice with one bound method — would collapse to a single entry, and closing
       * either would unsubscribe the other. Wrapping gives every registration its
       * own key.
       */
      const subscribe = <T>(set: Set<(value: T) => void>, listener: (value: T) => void) => {
        const wrapped = (value: T): void => {
          listener(value);
        };
        set.add(wrapped);
        const off = (): void => {
          set.delete(wrapped);
        };
        mine.push(off);
        return off;
      };
      const document: JamDocument = {
        elements: () => sceneOf(boardId),
        commit: (elements) => {
          // Rejected after close, rather than accepted and dropped: an engine that
          // reported `saved` for an edit made against a closed document would tell
          // the user their work is safe when nothing holds it.
          if (!open) return Promise.reject(new Error("The document is closed"));
          commits.push(elements);
          scenes.set(boardId, elements);
          // Asynchronous on purpose. A commit that resolved synchronously would let
          // the engine emit `dirty` and `saved` in one turn, and a shell that only
          // ever sees them together cannot be shown to order them correctly.
          return Promise.resolve().then(() => {
            for (const listener of listenersFor(elementListeners, boardId)) {
              listener(elements);
            }
          });
        },
        onElements: (listener) => subscribe(listenersFor(elementListeners, boardId), listener),
        participants: () => rosterOf(boardId),
        onParticipants: (listener) => subscribe(listenersFor(rosterListeners, boardId), listener),
        onCapabilities: (listener) => subscribe(capabilityListeners, listener),
        snapshot: () => {
          if (!open) return Promise.reject(new Error("The document is closed"));
          const id = `snapshot-${String(nextSnapshot)}`;
          nextSnapshot += 1;
          snapshots.push(id);
          return Promise.resolve(id);
        },
        close: () => {
          // Idempotent: a double close must not decrement the board's count twice
          // and take a live connection's board out from under it.
          if (!open) return;
          open = false;
          // Detached, not merely flagged. A listener left registered is called for
          // work that arrives after the caller stopped listening — which for the
          // engine means an event delivered after unmount, the one thing the port
          // forbids.
          for (const off of mine.splice(0)) off();
          const remaining = (openConnections.get(boardId) ?? 1) - 1;
          if (remaining <= 0) {
            openConnections.delete(boardId);
          } else {
            openConnections.set(boardId, remaining);
          }
        },
      };
      return document;
    },
    join: (participant) => {
      for (const boardId of openConnections.keys()) {
        // Replaced rather than appended, so a rejoin does not list someone twice.
        const next = [
          ...rosterOf(boardId).filter((p) => p.userId !== participant.userId),
          participant,
        ];
        rosters.set(boardId, next);
        for (const listener of listenersFor(rosterListeners, boardId)) listener(next);
      }
    },
    reportCapabilities: (capabilities) => {
      for (const listener of capabilityListeners) listener(capabilities);
    },
    snapshots: () => snapshots,
    commits: () => commits,
  };
};

/**
 * The frames a fake session can be driven with — DECODED, not wire.
 *
 * A `JamSession` sits downstream of the wire decode: by this layer capabilities
 * are already the contract's `Set`s. Tests that need the array-on-the-wire
 * boundary drive a fake SOCKET through `createJamSession` instead (see
 * `session.test.ts`); accepting arrays here would blur which layer owns the
 * decode.
 */
export type FakeSessionFrame =
  | { readonly type: "roster"; readonly participants: readonly Participant[] }
  | { readonly type: "cursor"; readonly userId: string; readonly x: number; readonly y: number }
  | {
      readonly type: "grant";
      readonly capabilities: ReadonlySet<string>;
      readonly canWrite?: boolean;
    }
  | { readonly type: "update"; readonly elements: readonly JamElement[] }
  | { readonly type: "ack"; readonly updateId: string }
  | { readonly type: "reject"; readonly updateId: string; readonly reason: string };

export interface FakeSession extends JamSession {
  /** What the session was asked to transmit, oldest first. */
  readonly sent: readonly Record<string, unknown>[];
  /** Drive the relay's side of the conversation. */
  emit(frame: FakeSessionFrame): void;
}

/**
 * A `JamSession` with no socket, for consumers that sit ON a session —
 * presence, adapters — rather than under one.
 *
 * A real double in this suite's sense: edits reconcile into the scene and stay
 * pending until an emitted `ack` retires them, a roster frame REPLACES the held
 * roster, and `close` goes to `closed` through the status channel — because
 * those are the session behaviours its consumers derive their own from.
 */
export const createFakeSession = (): FakeSession => {
  const sent: Record<string, unknown>[] = [];
  /**
   * Base plus pending overlay, like the REAL session: the visible scene is
   * recomputed from both, so a reject rolls its edit off the canvas by
   * arithmetic. A fake that only deleted the pending entry would leave the
   * optimistic elements visible — and a consumer tested against it would treat
   * rejected work as saved, then fail against the real thing.
   */
  let base: readonly JamElement[] = [];
  let participants: readonly Participant[] = [];
  let grant: ReadonlySet<string> | null = null;
  /**
   * TWO graders, like the real session. One flag reset by whichever grant
   * arrived last would let a server grant re-enable edits the shell revoked —
   * accepting in tests what the real session refuses.
   */
  let shellAllowsEdit = true;
  let serverCanWrite = true;
  let closed = false;
  const pending = new Map<string, readonly JamElement[]>();
  const visible = (): readonly JamElement[] => {
    let scene = base;
    for (const elements of pending.values()) scene = reconcile(scene, elements);
    return scene;
  };
  const notifyRemote = (): void => {
    const scene = visible();
    for (const listener of remoteListeners) listener(scene);
  };
  const remoteListeners = new Set<(s: readonly JamElement[]) => void>();
  const rosterListeners = new Set<(p: readonly Participant[]) => void>();
  const grantListeners = new Set<(c: ReadonlySet<string>) => void>();
  const ackListeners = new Set<(updateId: string) => void>();
  const rejectListeners = new Set<(rejection: EditRejection) => void>();
  const cursorListeners = new Set<(cursor: { userId: string; x: number; y: number }) => void>();
  const statusListeners = new Set<
    (status: "connecting" | "live" | "reconnecting" | "closed") => void
  >();
  // Deterministic ids, like the memory board's snapshots: a failure that names
  // `update-3` reproduces; one naming a UUID does not.
  let nextUpdate = 1;
  let nextSnapshot = 0;

  return {
    ready: Promise.resolve(),
    scene: () => visible(),
    applyLocal: (elements) => {
      if (closed || !shellAllowsEdit || !serverCanWrite) return null;
      const updateId = `update-${String(nextUpdate)}`;
      nextUpdate += 1;
      pending.set(updateId, elements);
      sent.push({ type: "update", updateId, elements });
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
    grant: () => grant,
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
      shellAllowsEdit = capabilities.has("edit");
    },
    canWrite: () => !closed && shellAllowsEdit && serverCanWrite,
    pendingUpdates: () =>
      [...pending.entries()].map(([updateId, elements]) => ({ updateId, elements })),
    sendCursor: (x, y) => {
      if (closed) return;
      sent.push({ type: "cursor", x, y });
    },
    takeSnapshot: () => {
      if (closed) return Promise.reject(new Error("Cannot snapshot while disconnected"));
      // Deterministic ids, like every other fake id here: a failure naming
      // snapshot-2 reproduces; one naming a UUID does not.
      nextSnapshot += 1;
      const snapshotId = `snapshot-${String(nextSnapshot)}`;
      sent.push({ type: "snapshot-take", snapshotId });
      return Promise.resolve(snapshotId);
    },
    status: () => (closed ? "closed" : "live"),
    onStatus: (listener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const listener of statusListeners) listener("closed");
    },
    sent,
    emit: (frame) => {
      if (frame.type === "roster") {
        // Replaced, never merged — the rule consumers key their own state to.
        participants = frame.participants;
        for (const listener of rosterListeners) listener(participants);
        return;
      }
      if (frame.type === "cursor") {
        const cursor = { userId: frame.userId, x: frame.x, y: frame.y };
        for (const listener of cursorListeners) listener(cursor);
        return;
      }
      if (frame.type === "grant") {
        grant = frame.capabilities;
        // Only the SERVER's half moves: the shell's revocation survives any
        // grant the relay sends, exactly as the real intersection does.
        serverCanWrite = frame.canWrite ?? frame.capabilities.has("edit");
        for (const listener of grantListeners) listener(frame.capabilities);
        return;
      }
      if (frame.type === "update") {
        base = reconcile(base, frame.elements);
        notifyRemote();
        return;
      }
      if (frame.type === "ack") {
        const elements = pending.get(frame.updateId);
        if (elements === undefined) return;
        // Folded into the base, like the real session: the edit stops being
        // provisional and survives future recomputations.
        base = reconcile(base, elements);
        pending.delete(frame.updateId);
        for (const listener of ackListeners) listener(frame.updateId);
        return;
      }
      if (!pending.delete(frame.updateId)) return;
      // The ROLLBACK: recomputing without the rejected overlay takes the edit
      // off the canvas, and the notification is what lets a consumer redraw.
      notifyRemote();
      for (const listener of rejectListeners) {
        listener({ updateId: frame.updateId, reason: frame.reason });
      }
    },
  };
};

/**
 * A canvas stub, and the handle a driver acts through.
 *
 * Renders a `div` and captures the callbacks. jsdom has no layout and Excalidraw
 * needs measurable dimensions to do anything, so conformance against the real
 * canvas would be testing whether jsdom can lay out a canvas. Task 18 covers the
 * real one in Playwright.
 */
export interface FakeSurface {
  mountSurface: MountSurface;
  /** Simulate the user drawing. A no-op if nothing is mounted. */
  edit: () => void;
  select: (nodeIds: readonly string[]) => void;
  requestComment: (nodeId: string) => void;
  /** What the surface was last told it may do, so gating can be observed. */
  canEdit: () => boolean;
  canComment: () => boolean;
  annotated: () => readonly string[];
  /** The profile it was mounted with, so tool-set wiring can be observed. */
  profile: () => string | null;
  /** How many times the surface was re-rendered — an update is not free. */
  updates: () => number;
  destroyed: () => boolean;
  /**
   * The library handle the LAST mount was given, surviving destroy — so a
   * test can prove what a dead session's persistence ignores.
   */
  library: () => JamSurfaceOptions["library"];
}

export const createFakeSurface = (): FakeSurface => {
  let live: JamSurfaceOptions | null = null;
  let canEdit = false;
  let canComment = false;
  let annotated: readonly string[] = [];
  let profile: string | null = null;
  let updates = 0;
  let destroyed = false;
  let drawn = 0;
  let lastLibrary: JamSurfaceOptions["library"];

  return {
    mountSurface: (host, options) => {
      live = options;
      lastLibrary = options.library;
      canEdit = options.canEdit;
      canComment = options.canComment;
      annotated = options.annotated;
      profile = options.profile;
      const node = host.ownerDocument.createElement("div");
      node.dataset.testid = "jam-surface";
      host.append(node);
      return {
        update: (next) => {
          updates += 1;
          canEdit = next.canEdit;
          canComment = next.canComment;
          annotated = next.annotated;
        },
        destroy: () => {
          destroyed = true;
          live = null;
          node.remove();
        },
      };
    },
    edit: () => {
      drawn += 1;
      // A NEW element each time, so a commit carries something distinguishable and
      // a test can tell one edit from the next.
      live?.onChange([
        ...FIXTURE_ELEMENTS,
        { id: `drawn-${String(drawn)}`, type: "rectangle", x: 0, y: 200, width: 10, height: 10 },
      ]);
    },
    select: (nodeIds) => {
      live?.onSelect(nodeIds);
    },
    requestComment: (nodeId) => {
      live?.onCommentRequest(nodeId);
    },
    canEdit: () => canEdit,
    canComment: () => canComment,
    annotated: () => annotated,
    profile: () => profile,
    updates: () => updates,
    destroyed: () => destroyed,
    library: () => lastLibrary,
  };
};

/**
 * The engine, its document and a driver over the same fake surface.
 *
 * board-kit's suite drives user actions through the driver, so the surface it
 * drives and the surface the engine mounted have to be the same object — a harness
 * that built two would drive one and assert against the other.
 */
export const createJamEngineHarness = (): {
  engine: BoardEngine;
  driver: ConformanceDriver;
  surface: FakeSurface;
  board: ReturnType<typeof createMemoryBoard>;
} => {
  const board = createMemoryBoard();
  const surface = createFakeSurface();
  const engine = createJamEngine({
    connect: board.connect,
    // Resolved immediately: the double has nothing to fetch, and conformance should
    // not be waiting on an artificial delay.
    surface: () => surface.mountSurface,
  });
  return {
    engine,
    surface,
    board,
    driver: {
      select: (nodeIds) => {
        surface.select(nodeIds);
      },
      requestComment: (nodeId) => {
        surface.requestComment(nodeId);
      },
      edit: () => {
        surface.edit();
      },
      join: (participant) => {
        board.join(participant);
      },
      // Present because a jam document IS graded by something else — the relay
      // holds it and grades every connection. Omitting it would skip the case
      // that matters most for this engine.
      reportCapabilities: (capabilities) => {
        board.reportCapabilities(capabilities);
      },
    },
  };
};
