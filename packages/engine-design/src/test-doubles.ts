import type { BoardEngine, CapabilitySet, Participant } from "@board-kit/contracts";
import type { ConformanceDriver } from "@board-kit/contracts/conformance";
import type { DesignBundle, DesignMountOptions, LoadDesignBundle } from "./bundle.ts";
import type { DesignDocument, DesignObject } from "./document.ts";
import { createDesignEngine } from "./engine.ts";
import { ROOT_FRAME_ID } from "./index-extract.ts";

/**
 * Doubles that let this engine be verified with no Penpot running.
 *
 * Real doubles, not stubs returning empties. Two sessions opened on one board
 * see each other's changes, a joining participant reaches the roster, a commit
 * resolves only after the document has taken it, and closing a connection
 * DETACHES its listeners — because those are the behaviours the engine's events
 * are derived from, and a double that skipped them would let the engine pass
 * conformance by emitting nothing.
 *
 * The fake bundle is the same kind of double `engine-jam` uses for its canvas,
 * for the same reason: jsdom has no layout and no WASM renderer, so conformance
 * against the real editor would be testing whether jsdom can run Penpot. What is
 * different here is that the real editor does not exist in this repo at all — it
 * is built from the fork — so the injected loader is the only seam through which
 * this package can be exercised.
 */

/**
 * A starting page, so the index cases are not vacuous.
 *
 * Conformance requires a non-empty index and asks for a comment anchor naming a
 * node from it. The prototype link is here because a connector carries the only
 * structural information on a board, and the suite's connector assertions
 * silently never run for an engine whose fixture has none. The root frame is
 * here because every real Penpot page has one and it must NOT reach the index.
 */
export const FIXTURE_OBJECTS: readonly DesignObject[] = [
  {
    id: ROOT_FRAME_ID,
    type: "frame",
    name: "Root Frame",
    selrect: { x: 0, y: 0, width: 0, height: 0 },
  },
  {
    id: "frame-home",
    type: "frame",
    name: "Home",
    parentId: ROOT_FRAME_ID,
    selrect: { x: 0, y: 0, width: 400, height: 300 },
  },
  {
    id: "text-title",
    type: "text",
    name: "Title",
    parentId: "frame-home",
    selrect: { x: 24, y: 40, width: 352, height: 64 },
    content: {
      type: "root",
      children: [
        {
          type: "paragraph-set",
          children: [{ type: "paragraph", children: [{ text: "Sign " }, { text: "in" }] }],
        },
      ],
    },
  },
  {
    id: "rect-cta",
    type: "rect",
    name: "Sign in button",
    parentId: "frame-home",
    selrect: { x: 24, y: 220, width: 160, height: 48 },
    interactions: [{ actionType: "navigate", destination: "frame-detail" }],
  },
  {
    id: "frame-detail",
    type: "frame",
    name: "Detail",
    parentId: ROOT_FRAME_ID,
    selrect: { x: 500, y: 0, width: 400, height: 300 },
  },
];

const SELF: Participant = {
  userId: "@me:agency.gov",
  displayName: "Me",
  // The roster carries each participant's capabilities, so the double has to
  // state them: a roster that omitted them would let the engine pass the roster
  // case while publishing a shape the shell cannot render.
  capabilities: new Set(["view", "comment", "edit"]),
};

export interface MemoryDesignService {
  connect: (boardId: string) => DesignDocument;
  /** The page as the service holds it, for the HEADLESS index port. */
  objects: (boardId: string) => readonly DesignObject[];
  /** Drive a remote participant arriving, as the design service's roster would. */
  join: (participant: Participant) => void;
  /** Drive the service's own authority changing. */
  reportCapabilities: (capabilities: CapabilitySet) => void;
  /** Drive the user drawing in the mounted editor. */
  edit: () => void;
  select: (nodeIds: readonly string[]) => void;
  requestComment: (nodeId: string) => void;
  /** Drive a change made ELSEWHERE, which is not the local user's to commit. */
  remoteChange: (objects: readonly DesignObject[]) => void;
  /** Every value the editor's read-only channel was set to, oldest first. */
  editableCalls: () => readonly boolean[];
  snapshots: () => readonly string[];
  /** Pages as they were committed, so a test can see what the engine sent. */
  commits: () => readonly (readonly DesignObject[])[];
}

/**
 * One shared board, with as many connections as the test opens.
 *
 * Scoped to a board id rather than global: two boards must not see each other's
 * shapes, and a module-level page would make that impossible to test.
 */
export const createMemoryDesignService = (
  initial: readonly DesignObject[] = FIXTURE_OBJECTS,
): MemoryDesignService => {
  const pages = new Map<string, readonly DesignObject[]>();
  const rosters = new Map<string, readonly Participant[]>();
  const objectListeners = new Map<string, Set<(o: readonly DesignObject[]) => void>>();
  const localListeners = new Map<string, Set<(o: readonly DesignObject[]) => void>>();
  const selectionListeners = new Map<string, Set<(ids: readonly string[]) => void>>();
  const commentListeners = new Map<string, Set<(nodeId: string) => void>>();
  const rosterListeners = new Map<string, Set<(p: readonly Participant[]) => void>>();
  const capabilityListeners = new Set<(c: CapabilitySet) => void>();
  /** How many connections each board still has open, so a driver reaches the live ones. */
  const openConnections = new Map<string, number>();
  const editableCalls: boolean[] = [];
  const snapshots: string[] = [];
  const commits: (readonly DesignObject[])[] = [];
  // Deterministic ids: a random or clock-based one makes a failure
  // unreproducible, and the engine treats them as opaque anyway.
  let nextSnapshot = 1;
  let drawn = 0;

  const listenersFor = <T>(map: Map<string, Set<T>>, boardId: string): Set<T> => {
    const existing = map.get(boardId);
    if (existing) return existing;
    const created = new Set<T>();
    map.set(boardId, created);
    return created;
  };

  const pageOf = (boardId: string): readonly DesignObject[] => pages.get(boardId) ?? initial;
  const rosterOf = (boardId: string): readonly Participant[] => rosters.get(boardId) ?? [SELF];
  /** Every board with a live connection — what a driven action fans out to. */
  const liveBoards = (): readonly string[] => [...openConnections.keys()];

  return {
    connect: (boardId) => {
      openConnections.set(boardId, (openConnections.get(boardId) ?? 0) + 1);
      let open = true;
      /** This connection's own subscriptions, so closing it detaches exactly them. */
      const mine: (() => void)[] = [];

      /**
       * Register with a FRESH identity per subscription.
       *
       * The listener sets are keyed by function identity, so two connections
       * passing the same callback would collapse to one entry and closing either
       * would unsubscribe the other.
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

      const document: DesignDocument = {
        target: { fileId: `file-${boardId}`, pageId: `page-${boardId}`, teamId: `team-${boardId}` },
        objects: () => pageOf(boardId),
        commit: (objects) => {
          // Rejected after close, rather than accepted and dropped: an engine
          // that reported `saved` for an edit made against a closed document
          // would tell the user their work is safe when nothing holds it.
          if (!open) return Promise.reject(new Error("The document is closed"));
          commits.push(objects);
          pages.set(boardId, objects);
          // Asynchronous on purpose. A commit that resolved synchronously would
          // let the engine emit `dirty` and `saved` in one turn, and a shell that
          // only ever sees them together cannot be shown to order them correctly.
          return Promise.resolve().then(() => {
            for (const listener of listenersFor(objectListeners, boardId)) listener(objects);
          });
        },
        onObjects: (listener) => subscribe(listenersFor(objectListeners, boardId), listener),
        onLocalChange: (listener) => subscribe(listenersFor(localListeners, boardId), listener),
        onSelection: (listener) => subscribe(listenersFor(selectionListeners, boardId), listener),
        onCommentRequest: (listener) =>
          subscribe(listenersFor(commentListeners, boardId), listener),
        setEditable: (canEdit) => {
          editableCalls.push(canEdit);
        },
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
          // Idempotent: a double close must not decrement the board's count
          // twice and take a live connection's board out from under it.
          if (!open) return;
          open = false;
          // Detached, not merely flagged. A listener left registered is called
          // for work that arrives after the caller stopped listening — which for
          // the engine means an event delivered after unmount, the one thing the
          // port forbids.
          for (const off of mine.splice(0)) off();
          const remaining = (openConnections.get(boardId) ?? 1) - 1;
          if (remaining <= 0) openConnections.delete(boardId);
          else openConnections.set(boardId, remaining);
        },
      };
      return document;
    },
    objects: (boardId) => pageOf(boardId),
    join: (participant) => {
      for (const boardId of liveBoards()) {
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
    edit: () => {
      drawn += 1;
      // A NEW shape each time, so a commit carries something distinguishable and
      // a test can tell one edit from the next.
      const shape: DesignObject = {
        id: `drawn-${String(drawn)}`,
        type: "rect",
        name: `Drawn ${String(drawn)}`,
        parentId: ROOT_FRAME_ID,
        selrect: { x: 0, y: 400, width: 10, height: 10 },
      };
      for (const boardId of liveBoards()) {
        const next = [...pageOf(boardId), shape];
        for (const listener of listenersFor(localListeners, boardId)) listener(next);
      }
    },
    select: (nodeIds) => {
      for (const boardId of liveBoards()) {
        for (const listener of listenersFor(selectionListeners, boardId)) listener(nodeIds);
      }
    },
    requestComment: (nodeId) => {
      for (const boardId of liveBoards()) {
        for (const listener of listenersFor(commentListeners, boardId)) listener(nodeId);
      }
    },
    remoteChange: (objects) => {
      for (const boardId of liveBoards()) {
        pages.set(boardId, objects);
        for (const listener of listenersFor(objectListeners, boardId)) listener(objects);
      }
    },
    editableCalls: () => editableCalls,
    snapshots: () => snapshots,
    commits: () => commits,
  };
};

/**
 * The Penpot bundle stub, and what a test can see of it.
 *
 * Renders a `div` and records what it was asked to do. The real bundle is a
 * multi-megabyte ClojureScript build that lives in the fork; the point of the
 * injected loader is that this package never needs it.
 */
export interface FakeBundle {
  readonly bundle: DesignBundle;
  /** A loader that resolves immediately — nothing to fetch. */
  load: LoadDesignBundle;
  /** What `mount` was called with, oldest first. */
  mounts: () => readonly DesignMountOptions[];
  /** Board ids `unmount` was called with, oldest first. */
  unmounts: () => readonly string[];
  /** Which boards the bundle currently holds a root for. */
  live: () => readonly string[];
}

export const createFakeBundle = (): FakeBundle => {
  const mounts: DesignMountOptions[] = [];
  const unmounts: string[] = [];
  const roots = new Map<string, HTMLElement>();

  const bundle: DesignBundle = {
    mount: (node, opts) => {
      mounts.push(opts);
      const editor = node.ownerDocument.createElement("div");
      editor.dataset.testid = "design-editor";
      node.append(editor);
      // Keyed by BOARD id, exactly as the embed namespace keys its roots — the
      // property the engine's stale-teardown guard exists for.
      roots.set(opts.boardId, editor);
      return editor;
    },
    unmount: (boardId) => {
      unmounts.push(boardId);
      const editor = roots.get(boardId);
      if (editor === undefined) return false;
      editor.remove();
      roots.delete(boardId);
      return true;
    },
  };

  return {
    bundle,
    load: () => Promise.resolve(bundle),
    mounts: () => mounts,
    unmounts: () => unmounts,
    live: () => [...roots.keys()],
  };
};

/**
 * A loader the test decides when to settle.
 *
 * The bundle is the one thing this engine waits on that a user can outlast, so
 * "what happens if the board is closed while it is still downloading" is a
 * behaviour with a test, not a hypothetical — and a real promise nobody controls
 * cannot express it.
 */
export interface DeferredLoad {
  load: LoadDesignBundle;
  /** Let the download finish. */
  settle: () => Promise<void>;
  /** Fail the download, as an offline tab or a 404 asset path would. */
  fail: (cause: Error) => Promise<void>;
}

export const createDeferredLoad = (bundle: DesignBundle): DeferredLoad => {
  let resolveWith: ((value: DesignBundle) => void) | undefined;
  let rejectWith: ((cause: Error) => void) | undefined;
  const pending = new Promise<DesignBundle>((resolve, reject) => {
    resolveWith = resolve;
    rejectWith = reject;
  });
  /** Drain the engine's own `.then`, so a test asserts after it has run. */
  const drained = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };
  return {
    load: () => pending,
    settle: async () => {
      resolveWith?.(bundle);
      await drained();
    },
    fail: async (cause) => {
      rejectWith?.(cause);
      await drained();
    },
  };
};

/**
 * The engine, its service double and a driver over the same fakes.
 *
 * board-kit's suite drives user actions through the driver, so the service it
 * drives and the service the engine connected to have to be the same object — a
 * harness that built two would drive one and assert against the other.
 *
 * `index` and `rasterize` are supplied HERE and nowhere in production, which is
 * the honest state of the world: the design service that would answer them does
 * not exist. The engine refuses both without them (see `engine.test.ts`), and
 * conformance's headless cases run against a double standing in for a service,
 * exactly as its mounted cases run against a double standing in for the editor.
 */
export const createDesignEngineHarness = (): {
  engine: BoardEngine;
  driver: ConformanceDriver;
  service: MemoryDesignService;
  bundle: FakeBundle;
} => {
  const service = createMemoryDesignService();
  const bundle = createFakeBundle();
  const engine = createDesignEngine({
    loadBundle: bundle.load,
    connect: service.connect,
    // The projection is still the ENGINE's: the port hands back Penpot shapes,
    // so the headless index and the mounted one cannot drift.
    index: (boardId) => Promise.resolve(service.objects(boardId)),
    rasterize: () => Promise.resolve(new Blob(["<svg/>"], { type: "image/svg+xml" })),
  });
  return {
    engine,
    service,
    bundle,
    driver: {
      select: (nodeIds) => {
        service.select(nodeIds);
      },
      requestComment: (nodeId) => {
        service.requestComment(nodeId);
      },
      edit: () => {
        service.edit();
      },
      join: (participant) => {
        service.join(participant);
      },
      // Present because a design document IS graded by something else — Penpot's
      // own service holds it and grades every session. Omitting it would skip
      // the case that matters most for this engine.
      reportCapabilities: (capabilities) => {
        service.reportCapabilities(capabilities);
      },
    },
  };
};
