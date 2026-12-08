import type {
  BoardEngine,
  BoardEvent,
  BoardNode,
  CapabilitySet,
  EngineSession,
  MountOptions,
} from "@board-kit/contracts";
import { resolveAnchor } from "./anchors.ts";
import { createLibraryPersistence, type JamAssetLibrary } from "./asset-library.ts";
import type { JamDocument, JamElement } from "./document.ts";
import { extractIndex } from "./index-extract.ts";
import type { MountSurface } from "./surface.ts";

/**
 * Excalidraw behind board-kit's `BoardEngine`.
 *
 * Everything the shell learns about a board arrives as a `BoardEvent`, and
 * everything the board learns about the user arrives through `MountOptions` and
 * `setCapabilities`. The engine owns the canvas and the document; it owns no
 * permission model of its own and no comment storage.
 */

export interface JamEngineDeps {
  /** Opens a board's document. In-memory in tests, a `jam-sync` socket in Task 9. */
  readonly connect: (boardId: string) => JamDocument;
  /**
   * Produces the canvas, ON DEMAND.
   *
   * A provider rather than the surface itself, so that laziness is structural: an
   * engine cannot be constructed in a way that pulls Excalidraw into application
   * startup, because nothing is loaded until a board is opened. Handed the surface
   * directly, the only place to put the dynamic import would be the caller, and a
   * caller that constructed its engine at module scope would load the canvas for
   * every user who never opens a board.
   *
   * May return a promise. `mount` already returns one.
   */
  readonly surface: () => MountSurface | Promise<MountSurface>;
  /**
   * Durable storage for the user's asset library, when the host has any.
   * Items are OPAQUE here, the way elements are: the engine moves them
   * between the canvas and the store and never reads them.
   *
   * A FACTORY, called once per session, never shared between them: an
   * adapter keeps per-store bookkeeping (the merge basis it saw at load),
   * and two overlapping sessions — an unmount's flush still uploading while
   * the next board loads — writing through ONE adapter corrupt each other's
   * view of the store. Separate adapters turn that overlap into the
   * cross-device case the store adapter already merges.
   */
  readonly library?: () => JamAssetLibrary;
  /**
   * The REAL thumbnail renderer, when the host runs somewhere one exists —
   * `renderSceneThumbnail` behind the browser-only export entry, rasterising
   * the scene with Excalidraw itself. Injected for the same reason the
   * surface is: naming it here would put Excalidraw in the headless path.
   * Absent, `renderThumbnail` falls back to the wireframe SVG placeholder,
   * which is the honest headless answer and the test-double one.
   */
  readonly thumbnail?: (elements: readonly JamElement[]) => Promise<Blob>;
}

const intersect = (a: CapabilitySet, b: CapabilitySet): CapabilitySet =>
  new Set([...a].filter((capability) => b.has(capability)));

/**
 * A thumbnail, from node boxes alone.
 *
 * A placeholder with a real shape: an SVG the size of the board's content, with a
 * rectangle per node. Enough for a catalogue tile to be laid out and for the port
 * to be satisfied; the true Excalidraw export is Task 14, which needs the canvas
 * and therefore a browser.
 *
 * SVG rather than PNG because it can be produced without a canvas at all — a
 * headless thumbnail is what the catalogue asks for, and rasterising would drag a
 * DOM into a code path that has none.
 *
 * Exported as a STRING builder, with `renderThumbnail` wrapping it. jsdom's `Blob`
 * has no `text()`, so a test that went through the Blob could only assert that one
 * exists — which conformance already does. The interesting part is the geometry.
 */
export const thumbnailSvg = (nodes: readonly BoardNode[]): string => {
  const width = Math.max(1, ...nodes.map((n) => n.bbox.x + n.bbox.w));
  const height = Math.max(1, ...nodes.map((n) => n.bbox.y + n.bbox.h));
  const shapes = nodes
    .map(
      (n) =>
        `<rect x="${String(n.bbox.x)}" y="${String(n.bbox.y)}" ` +
        `width="${String(n.bbox.w)}" height="${String(n.bbox.h)}" ` +
        `fill="none" stroke="currentColor" />`,
    )
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(width)} ${String(height)}">` +
    `${shapes}</svg>`
  );
};

/** A synchronous failure, delivered as the promise the port returns. */
const asRejection = <T>(error: unknown): Promise<T> =>
  Promise.reject(error instanceof Error ? error : new Error(String(error)));

/**
 * Everything mount does once the document is open.
 *
 * Split out so `mount` can wrap the WHOLE initialisation in one guard. Inline, the
 * first statement that threw — reading the initial scene, or a surface that fails
 * to render — would escape synchronously past the promise the port returns, and the
 * connection would leak.
 */
const startSession = (
  mountSurface: MountSurface,
  document: JamDocument,
  host: HTMLElement,
  opts: MountOptions,
  assetLibrary?: () => JamAssetLibrary,
): EngineSession => {
  // Per SESSION, not per engine — the persistence AND the adapter beneath
  // it: each open re-loads (a pack imported on another device appears on
  // the next board opened here), and each open gets its own store
  // bookkeeping (an overlapping unmount flush cannot corrupt this one's).
  const library = assetLibrary === undefined ? undefined : createLibraryPersistence(assetLibrary());
  /**
   * Silence after unmount, which the port requires.
   *
   * Checked at the ONE place events leave, rather than at each call site: a commit
   * in flight, a document echo and a queued microtask can all arrive after
   * teardown, and the shell keys mount-scoped state to the session that produced
   * it — a late event lands on whatever mounted next.
   */
  let mounted = true;
  const emit = (event: BoardEvent): void => {
    if (!mounted) return;
    opts.onEvent(event);
  };

  /** What the HOST granted, replaced by `setCapabilities`. */
  let hostGrant = opts.capabilities;
  /**
   * What the DOCUMENT's own authority grants, or `null` before it has said.
   *
   * Held separately and intersected, never merged into `hostGrant`: the two are
   * different facts from different graders, and one field would make a host regrant
   * look like the service's answer.
   */
  let documentGrant: CapabilitySet | null = null;
  const effective = (): CapabilitySet =>
    documentGrant === null ? hostGrant : intersect(hostGrant, documentGrant);
  const canEdit = (): boolean => effective().has("edit");
  const canComment = (): boolean => effective().has("comment");

  let elements = document.elements();
  /** Commits still awaiting the document's answer — see the saved emission. */
  let inFlightCommits = 0;
  /** Monotonic per commit; which scene each answer belongs to. */
  let commitGeneration = 0;
  /** The newest generation known to have PERSISTED. */
  let highestSuccess = 0;
  /** What the shell said carries comments; the surface marks these shapes. */
  let annotated: readonly string[] = [];
  const publishIndex = (): void => {
    emit({ type: "index", nodes: extractIndex(elements) });
  };

  /**
   * The session's OWN slice of the host, so teardown has a scope.
   *
   * Two mounts can legitimately share one host element — React's strict-mode
   * double invoke does exactly that, and a fast board switch can too — and
   * microtask ordering can put the second (live) mount's append BEFORE the
   * first (aborted) mount's deferred unmount. A teardown that blanket-cleared
   * the host wiped the live canvas out from under a session that stayed
   * connected: roster and toolbar alive over an empty surface, no error
   * anywhere. Caught live by the Playwright spec, intermittently, which is what
   * an ordering race looks like from outside.
   *
   * `display: contents` keeps the wrapper out of layout entirely — the
   * surface's own container still measures against the host's grid, which a
   * real canvas needs.
   */
  const scope = host.ownerDocument.createElement("div");
  scope.style.display = "contents";
  host.append(scope);

  // The scope is in the host from here on, so every failure path below must
  // take it back out — a throwing surface would otherwise leave an empty
  // wrapper behind on every retry.
  let surface: ReturnType<MountSurface>;
  try {
    surface = mountSurface(scope, {
      elements,
      profile: opts.profile,
      canEdit: canEdit(),
      canComment: canComment(),
      annotated,
      onChange: (next) => {
        // RE-CHECKED here, not trusted from the surface. The canvas is third-party
        // code and a hidden toolbar is not an authorisation mechanism; a stale React
        // tree, or a keyboard shortcut the surface did not gate, would otherwise
        // commit an edit the user is not allowed to make.
        if (!canEdit()) return;
        elements = next;
        // `dirty` BEFORE the commit resolves, `saved` at QUIESCENCE — and by
        // GENERATION, not settlement order, which the document contract does
        // not promise. Rapid edits overlap their commits; a saved emitted
        // per commit says "clean" while later edits are still in flight, and
        // a consumer gating anything on it (the capture button does) acts on
        // a stale scene. Only the engine can aggregate: failures surface
        // HERE and nowhere in the event stream. Every commit carries the
        // whole scene, so the board is clean exactly when the NEWEST started
        // commit has persisted — an older one failing afterwards subtracts
        // nothing, and an older one succeeding while the newest failed
        // leaves the newest edit unheld, which is dirty and stays so.
        emit({ type: "dirty" });
        publishIndex();
        inFlightCommits += 1;
        commitGeneration += 1;
        const generation = commitGeneration;
        let settled = false;
        const settle = (): void => {
          // ONCE per commit, whatever routes here. The `.catch` below fields
          // not only the commit's rejection but an observer throwing out of
          // this function's own emit — and a second settle for the same
          // commit would drive the in-flight counter negative, after which
          // quiescence is never reported again for the session.
          if (settled) return;
          settled = true;
          inFlightCommits -= 1;
          if (inFlightCommits !== 0) return;
          if (highestSuccess === commitGeneration) {
            emit({ type: "saved", at: Date.now() });
          } else {
            // Quiescence WITHOUT the newest edit persisted: nothing is
            // saving, and nothing more is coming without another edit. The
            // board stays dirty — this tells the shell that trying has, for
            // now, stopped, so a control gated on "saving" can stand down.
            emit({ type: "save-failed" });
          }
        };
        void document
          .commit(next)
          .then(() => {
            if (generation > highestSuccess) highestSuccess = generation;
            settle();
          })
          .catch(() => {
            // Not a success — the shell keeps showing dirty unless a NEWER
            // commit persisted this scene's superset, which `settle` checks.
            settle();
          });
      },
      onSelect: (nodeIds) => {
        // Ungated. Selection reveals nothing a viewer cannot already see, and the
        // shell needs it to render a selection outline for a read-only user.
        emit({ type: "selection", nodeIds });
      },
      onCommentRequest: (nodeId) => {
        if (!effective().has("comment")) return;
        // Resolved from the scene as it is NOW, not as it was at mount: a peer may
        // have moved the shape since, and the shell opens its composer at this
        // point — a stale one puts the composer where the shape used to be.
        const point = resolveAnchor(elements, nodeId);
        // Still emitted when the node no longer resolves — the click happened, and
        // swallowing it would make the comment button silently dead; the shell owns
        // what an unanchorable request becomes. But no point rides along: a
        // fabricated one would pin the composer to a shape that is not there. The
        // conditional spread (not `point: undefined`) is what
        // exactOptionalPropertyTypes demands of the event's optional field.
        emit({ type: "comment-anchor", nodeId, ...(point === undefined ? {} : { point }) });
      },
      ...(library === undefined ? {} : { library }),
    });
  } catch (error) {
    scope.remove();
    // The persistence is per-session and this session never happened: left
    // open, a `changed` the failing surface managed to report would still
    // debounce into a save after the mount was already declared dead. Abort,
    // not close — nothing here is a user edit worth flushing.
    library?.abort();
    throw error;
  }

  /**
   * From here on the SURFACE exists, so a failure has to unwind it.
   *
   * `mount` rejects without handing back a session, which leaves the caller no
   * handle to destroy — so a canvas left mounted here stays on the page until the
   * host element is discarded, and its listeners keep running. Reading the roster,
   * the shell's own `onEvent`, and subscribing can all throw.
   *
   * Unwound HERE rather than by `mount`, because this function is what created it:
   * a caller cleaning up state it cannot see would have to be handed a partial
   * session to do it.
   */
  let unsubscribes: (undefined | (() => void))[];
  try {
    emit({ type: "roster", participants: document.participants() });
    publishIndex();

    unsubscribes = [
      document.onElements((next) => {
        elements = next;
        surface.update({ elements, canEdit: canEdit(), canComment: canComment(), annotated });
        publishIndex();
      }),
      document.onParticipants((participants) => {
        emit({ type: "roster", participants });
      }),
      document.onCapabilities?.((capabilities) => {
        documentGrant = capabilities;
        // Reported upward AND applied locally. Only reported, the engine would keep
        // accepting edits its own service refuses; only applied, the shell would
        // keep offering tools that silently do nothing.
        emit({ type: "capabilities", capabilities });
        surface.update({ elements, canEdit: canEdit(), canComment: canComment(), annotated });
      }),
    ];
  } catch (error) {
    // Nothing emitted from here on: the shell never received a session, so it has
    // no state for a late event to land in.
    mounted = false;
    surface.destroy();
    scope.remove();
    library?.abort();
    throw error;
  }

  return {
    setCapabilities: (next) => {
      hostGrant = next;
      // The LIVE session, not the next mount: a revocation that waited for a
      // remount would leave the user drawing until they navigated away.
      surface.update({ elements, canEdit: canEdit(), canComment: canComment(), annotated });
    },
    setAnnotations: (nodeIds) => {
      annotated = nodeIds;
      // Same channel as everything the surface renders from: one write, one
      // re-render, and the markers move with the same scene they mark.
      surface.update({ elements, canEdit: canEdit(), canComment: canComment(), annotated });
    },
    requestSnapshot: async () => {
      const snapshotId = await document.snapshot();
      emit({ type: "snapshot", snapshotId });
      return snapshotId;
    },
    unmount: () => {
      // Before anything else, so a teardown step that itself emits cannot.
      mounted = false;
      for (const off of unsubscribes) off?.();
      surface.destroy();
      // The SCOPE, never the host: removing the wrapper takes every node this
      // surface added — including any it leaked, so remounts still cannot stack
      // canvases — while a successor sharing the host keeps its own.
      scope.remove();
      library?.close();
      document.close();
    },
  };
};

export const createJamEngine = (deps: JamEngineDeps): BoardEngine => ({
  kind: "jam",

  mount: async (host: HTMLElement, opts: MountOptions): Promise<EngineSession> => {
    // Everything INSIDE the guard, including opening the connection and loading the
    // canvas. Both can fail on their own — a board id the transport rejects, a chunk
    // that will not fetch — and `async` is what turns those into the rejection the
    // port promises rather than a synchronous throw past every caller's `.catch`.
    let document: JamDocument | undefined;
    try {
      // The canvas FIRST, and the document second. Awaiting between connecting and
      // subscribing would leave a window in which the document is live and nothing
      // is listening: a capability report emitted there is lost for good, because
      // the port carries the grant as an event and has no snapshot to ask for — and
      // a lost revocation leaves the engine editing under the host's grant alone.
      // Everything from `connect` through the subscriptions is synchronous, so
      // ordering it this way removes the window rather than narrowing it.
      const mountSurface = await deps.surface();
      document = deps.connect(opts.boardId);
      // And the document must actually HOLD a scene before anything mounts over
      // it: a live connection whose mint is refused rejects `ready`, and without
      // this await nothing consumed that rejection — the first real wiring
      // shipped an empty canvas and a dead toolbar over a session that never
      // existed, with the failure visible only in the console. Awaiting here is
      // safe against the subscription window above because a document with
      // asynchronous readiness REPLAYS its held capability report to late
      // subscribers (see `JamDocument.ready`). CONDITIONAL, not a bare await: a
      // document without `ready` must keep the fully synchronous connect-to-
      // subscribe path, and even `await undefined` yields one microtask — long
      // enough for a report queued at connect to fire into nothing.
      if (document.ready !== undefined) await document.ready;
      return startSession(mountSurface, document, host, opts, deps.library);
    } catch (error) {
      // Closed only if it was opened. `startSession` has already unwound anything it
      // created, including the surface, which `mount` has no handle for.
      document?.close();
      throw error instanceof Error ? error : new Error(String(error));
    }
  },

  /**
   * The index without a canvas.
   *
   * Same projection as the mounted one, deliberately: search, agents and comment
   * anchoring read this, and an index that disagreed with what the board shows
   * would break all three while the board still rendered correctly.
   */
  buildIndex: (boardId: string): Promise<readonly BoardNode[]> => {
    const document = deps.connect(boardId);
    try {
      return Promise.resolve(extractIndex(document.elements()));
    } catch (error) {
      // A synchronous throw has to reach the caller as a REJECTION. `async` did that
      // conversion for free; without it, a scene that cannot be read would throw
      // past a caller holding a promise and skip its error handling entirely.
      return asRejection(error);
    } finally {
      // Closed even if the projection throws. A leaked connection holds a socket
      // open for a board nobody is looking at.
      document.close();
    }
  },

  renderThumbnail: async (boardId: string): Promise<Blob> => {
    const document = deps.connect(boardId);
    try {
      // A live document holds nothing until the relay's snapshot arrives —
      // an unawaited connection rendered an EMPTY scene, which is a blank
      // tile recorded over a board full of work.
      if (document.ready !== undefined) await document.ready;
      const elements = document.elements();
      // The injected renderer, when the host wired one. Its failure REJECTS
      // rather than falling back: the pipeline then refuses to record, and
      // the board keeps its previous thumbnail — a silent wireframe standing
      // in for a real capture would look exactly like the bug it replaces.
      if (deps.thumbnail !== undefined) return await deps.thumbnail(elements);
      return new Blob([thumbnailSvg(extractIndex(elements))], { type: "image/svg+xml" });
    } finally {
      document.close();
    }
  },
});

export type { JamElement };
