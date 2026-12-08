import type {
  BoardEngine,
  BoardEvent,
  BoardNode,
  CapabilitySet,
  EngineSession,
  MountOptions,
} from "@board-kit/contracts";
import type { DesignBundle, LoadDesignBundle } from "./bundle.ts";
import type { DesignDocument, DesignObject } from "./document.ts";
import { projectIndex, resolveAnchor } from "./index-extract.ts";

/**
 * Penpot behind board-kit's `BoardEngine`.
 *
 * Everything the shell learns about a board arrives as a `BoardEvent`, and
 * everything the board learns about the user arrives through `MountOptions` and
 * `setCapabilities`. The engine owns the editor and the document; it owns no
 * permission model of its own and no comment storage.
 *
 * Nothing in this package imports Penpot. The editor bundle arrives through
 * `deps.loadBundle`, which is what makes the engine testable with no Penpot
 * running and what keeps several megabytes of compiled ClojureScript out of
 * Chat's startup chunk (`scripts/startup-bundle.mjs` enforces the second).
 */

export interface DesignEngineDeps {
  /**
   * Produces the editor bundle, ON DEMAND. A fake in tests, a lazy dynamic
   * `import()` in production — see `createPenpotBundleLoader`.
   */
  readonly loadBundle: LoadDesignBundle;
  /** Opens a board's document: an in-memory double here, the design service later. */
  readonly connect: (boardId: string) => DesignDocument;
  /**
   * The design service's HEADLESS read of a board's page.
   *
   * Optional, and absent in every wiring that exists today — which is why
   * `buildIndex` refuses rather than improvising. `buildIndex` is defined by the
   * port as the index "without mounting": it runs on a server, in an agent, in a
   * catalogue job, where there is no DOM and no WASM renderer, so it cannot go
   * through `connect` — that opens a live editor session. board-kit's own
   * `BoardNode` doc states the split: jam computes its index from the scene it
   * can read; "the design engine emits it on its own save path", and that path
   * is server-side. Until the service exists there is nothing honest to return.
   *
   * Returns Penpot shapes, not `BoardNode`s: the PROJECTION belongs to the
   * engine, so the headless index and the mounted one cannot drift into two
   * different answers about the same board.
   */
  readonly index?: (boardId: string) => Promise<readonly DesignObject[]>;
  /**
   * The rasterizer, when one exists — Penpot's render-wasm or its exporter
   * service. Absent in every wiring that exists today, and `renderThumbnail`
   * refuses rather than substituting something.
   *
   * Deliberately NOT the wireframe placeholder `engine-jam` falls back to. That
   * placeholder is drawn from a scene jam can actually read headlessly; this
   * engine can read neither the page nor a raster of it, so the equivalent here
   * would be a picture of nothing, recorded over whatever thumbnail the board
   * already had.
   */
  readonly rasterize?: (boardId: string) => Promise<Blob>;
  /**
   * A board's ticket source: what the mounted editor authenticates with.
   *
   * Optional, and absent in the in-memory harness wiring — a fake bundle needs no
   * credential. A real deployment passes one (createTicketSource, ticket-client.ts)
   * so the embed's transport shim can present a board-scoped ticket on every
   * request to the gateway, which is the only credential in play: there is no
   * Penpot session in the browser. `invalidate()` lets the shim re-mint after the
   * gateway rejects a stale ticket.
   */
  readonly ticketFor?: (boardId: string) => {
    readonly get: () => Promise<string>;
    readonly invalidate: () => void;
  };
}

const intersect = (a: CapabilitySet, b: CapabilitySet): CapabilitySet =>
  new Set([...a].filter((capability) => b.has(capability)));

/**
 * A refusal that names what is missing and what would fix it.
 *
 * Thrown rather than returning an empty index or a blank tile, which is the same
 * decision the shell's own thumbnail pipeline makes: a caller that receives `[]`
 * records "this board has nothing on it" — search stops finding it, agents
 * describe it as empty, and the catalogue overwrites a real thumbnail with a
 * blank one. A rejection is recoverable; a plausible wrong answer is not.
 */
const notImplemented = (what: string, missing: string): Error =>
  new Error(
    `engine-design: ${what} is not implemented yet — ${missing}. ` +
      "The Penpot-backed path needs the design service; until it exists this " +
      "refuses rather than returning an answer that would be wrong.",
  );

/**
 * Everything a mounted board holds, built in ONE synchronous pass.
 *
 * Split out of `mount` so the whole initialisation can be wrapped in a single
 * guard: a document that fails to open, a shell `onEvent` that throws, or a
 * subscription that refuses would otherwise leave the host element carrying an
 * empty wrapper and the connection open.
 */
const startSession = (
  deps: DesignEngineDeps,
  host: HTMLElement,
  opts: MountOptions,
  /** Which session the bundle currently holds a root for, per board. */
  editors: Map<string, symbol>,
): EngineSession => {
  /**
   * The session's OWN slice of the host, so teardown has a scope.
   *
   * Two mounts can legitimately share one host element — React's strict-mode
   * double invoke does exactly that, and a fast board switch can too. A teardown
   * that blanket-cleared the host would wipe the live editor out from under a
   * session that stayed connected. `display: contents` keeps the wrapper out of
   * layout entirely, which the editor's own sizing needs.
   */
  const scope = host.ownerDocument.createElement("div");
  scope.style.display = "contents";
  host.append(scope);

  let document: DesignDocument;
  try {
    document = deps.connect(opts.boardId);
  } catch (error) {
    // The scope is in the host from here on, so every failure path takes it back
    // out — otherwise a retry leaves one empty wrapper behind per attempt.
    scope.remove();
    throw error;
  }

  /**
   * Silence after unmount, which the port requires and the conformance suite
   * checks.
   *
   * Read at the ONE place events leave, rather than at each call site: a commit
   * in flight, a document echo, and — uniquely for this engine — a multi-megabyte
   * bundle still downloading can all arrive after teardown. The shell keys
   * mount-scoped state to the session that produced it, so a late event lands on
   * whatever mounted next: a capability report from a board the user has left
   * would grade the board they are now looking at.
   */
  let mounted = true;
  const emit = (event: BoardEvent): void => {
    if (!mounted) return;
    opts.onEvent(event);
  };

  /** What the HOST granted, replaced by `setCapabilities`. */
  let hostGrant = opts.capabilities;
  /**
   * What the design SERVICE grants, or `null` before it has said. Held
   * separately and intersected, never merged: the two are different facts from
   * different graders, and one field would make a host regrant look like the
   * service's answer.
   */
  let documentGrant: CapabilitySet | null = null;
  const effective = (): CapabilitySet =>
    documentGrant === null ? hostGrant : intersect(hostGrant, documentGrant);
  const canEdit = (): boolean => effective().has("edit");

  /** The bundle, once it has landed — and the proof the editor is up. */
  let editor: DesignBundle | null = null;
  /** This session's claim on the board, so a stale unmount cannot use it. */
  const claim = Symbol("design-editor");

  /**
   * Push the grant into the editor, if there IS an editor.
   *
   * This is where `setCapabilities` before the bundle finishes loading lands: it
   * updates `hostGrant` and calls this, which does nothing while `editor` is
   * null, and the value it would have pushed is read again from the same field
   * the moment the editor mounts. So the LATEST grant is applied and the
   * intermediate ones are not — a revocation issued during the download can
   * never be overtaken by the grant the mount started with.
   */
  /**
   * Editability, as an observable the mounted editor reads to narrow its OWN UI.
   *
   * `document.setEditable` narrows the engine's document; this narrows the editor
   * chrome (Penpot's read-only context), so a demoted user stops SEEING editable
   * controls rather than only being refused on write. The engine owns the grant —
   * it computes `canEdit` for both — so it is the honest source for both channels.
   */
  const editableListeners = new Set<(canEdit: boolean) => void>();
  const editable = {
    get: (): boolean => canEdit(),
    subscribe: (listener: (canEdit: boolean) => void): (() => void) => {
      editableListeners.add(listener);
      return () => editableListeners.delete(listener);
    },
  };

  const applyEditable = (): void => {
    if (editor === null) return;
    document.setEditable(canEdit());
    for (const listener of editableListeners) listener(canEdit());
  };

  let objects = document.objects();
  let nodes: readonly BoardNode[] = [];
  const publishIndex = (): void => {
    nodes = projectIndex(objects);
    emit({ type: "index", nodes });
  };

  /** Commits still awaiting the document's answer — see the saved emission. */
  let inFlightCommits = 0;
  /** Monotonic per commit; which page each answer belongs to. */
  let commitGeneration = 0;
  /** The newest generation known to have PERSISTED. */
  let highestSuccess = 0;

  let unsubscribes: (undefined | (() => void))[];
  try {
    emit({ type: "roster", participants: document.participants() });
    publishIndex();

    unsubscribes = [
      document.onObjects((next) => {
        objects = next;
        publishIndex();
      }),
      document.onLocalChange((next) => {
        // RE-CHECKED here, not trusted from the editor. Penpot is a large piece
        // of third-party code and its read-only mode is not an authorisation
        // mechanism; a stale context, or a shortcut it did not gate, would
        // otherwise commit an edit the user is not allowed to make.
        if (!canEdit()) return;
        objects = next;
        // `dirty` BEFORE the commit resolves, `saved` at QUIESCENCE and by
        // GENERATION rather than settlement order, which the document contract
        // does not promise. Rapid edits overlap their commits; a `saved` emitted
        // per commit says "clean" while later edits are still in flight, and a
        // consumer gating on it acts on a stale page. Every commit carries the
        // whole page, so the board is clean exactly when the NEWEST started
        // commit has persisted.
        emit({ type: "dirty" });
        publishIndex();
        inFlightCommits += 1;
        commitGeneration += 1;
        const generation = commitGeneration;
        let settled = false;
        const settle = (): void => {
          // ONCE per commit, whatever routes here: a second settle would drive
          // the in-flight counter negative, after which quiescence is never
          // reported again for this session.
          if (settled) return;
          settled = true;
          inFlightCommits -= 1;
          if (inFlightCommits !== 0) return;
          if (highestSuccess === commitGeneration) {
            emit({ type: "saved", at: Date.now() });
          } else {
            // Quiescence WITHOUT the newest edit persisted: nothing is saving,
            // and nothing more is coming without another edit. The board stays
            // dirty — this says that trying has, for now, stopped.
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
            settle();
          });
      }),
      document.onSelection((nodeIds) => {
        // Ungated. Selection reveals nothing a viewer cannot already see, and
        // the shell needs it to outline a selection for a read-only user.
        emit({ type: "selection", nodeIds });
      }),
      document.onCommentRequest((nodeId) => {
        if (!effective().has("comment")) return;
        // Resolved from the index as it is NOW, not as it was at mount: a peer
        // may have moved the shape since, and the shell opens its composer at
        // this point — a stale one puts it where the shape used to be.
        const point = resolveAnchor(nodes, nodeId);
        // Still emitted when the node no longer resolves — the click happened,
        // and swallowing it would make the comment button silently dead. But no
        // point rides along: a fabricated one would pin the composer to a shape
        // that is not there.
        emit({ type: "comment-anchor", nodeId, ...(point === undefined ? {} : { point }) });
      }),
      document.onParticipants((participants) => {
        emit({ type: "roster", participants });
      }),
      document.onCapabilities?.((capabilities) => {
        documentGrant = capabilities;
        // Reported upward AND applied locally. Only reported, the engine would
        // keep accepting edits its own service refuses; only applied, the shell
        // would keep offering tools that silently do nothing.
        emit({ type: "capabilities", capabilities });
        applyEditable();
      }),
    ];
  } catch (error) {
    // Nothing emitted from here on: the shell never received a session, so it
    // has no state for a late event to land in.
    mounted = false;
    scope.remove();
    document.close();
    throw error;
  }

  /**
   * The editor, fetched but NOT awaited.
   *
   * `mount` resolves as soon as the document is live, so the shell gets a
   * session — and its first `index` and `roster` — without waiting on several
   * megabytes of compiled ClojureScript. That is the difference this engine has
   * to live with: jam's canvas is small enough to await inside `mount`, and this
   * one is not, on a network where the download can outlast the user's interest
   * in the board.
   *
   * Which makes the race REAL rather than theoretical: the shell holds a session
   * whose editor does not exist yet, and `unmount()` during the download is an
   * ordinary board switch, not an edge case.
   */
  deps
    .loadBundle()
    .then(async (bundle) => {
      // Resolve the target alongside the bundle download: a Penpot-backed
      // document fetches its file/page/team over the network, and reading
      // `target` before it lands would mount `undefined`. An in-memory document
      // has no `whenReady` and this is a no-op.
      if (document.whenReady !== undefined) await document.whenReady();
      // Unmount won. Nothing may mount — a root created here would paint an
      // editor into a detached wrapper, keep Penpot's own listeners alive, and
      // hold the board id in the bundle's root registry against the NEXT
      // session for that board.
      if (!mounted) return;
      // Claimed BEFORE mounting: if `mount` throws halfway it may still have
      // registered a root, and teardown has to be allowed to take it back.
      editor = bundle;
      editors.set(opts.boardId, claim);
      bundle.mount(scope, {
        boardId: opts.boardId,
        fileId: document.target.fileId,
        pageId: document.target.pageId,
        teamId: document.target.teamId,
        // The embed's only credential. The whole source (get + invalidate) so the
        // transport shim can re-mint on a stale-ticket rejection, and so two open
        // boards present two different tickets.
        ...(deps.ticketFor === undefined ? {} : { ticket: deps.ticketFor(opts.boardId) }),
        // Live editability, so the editor narrows its chrome the moment the grant
        // drops — not only when the backend refuses the next write.
        editable,
      });
      // The buffered grant, applied at the first moment there is anything to
      // apply it to.
      applyEditable();
    })
    .catch((cause: unknown) => {
      if (!mounted) return;
      // The port has no event for "the editor chunk would not fetch", and
      // inventing one here would be a contract change made by an engine. So the
      // failure is logged the way this repo logs an engine's own failures — and
      // the session stays alive, because the document is: comments, presence and
      // the index are all still flowing, and a board that keeps working without
      // a canvas is better than one that tears itself down.
      console.error("[engine-design] the design editor bundle failed to load:", cause);
    });

  return {
    setCapabilities: (next) => {
      // Accepted at ANY time, including while the bundle is still downloading:
      // the field is the buffer, and `applyEditable` is a no-op until there is
      // an editor. A revocation that waited for the editor would leave the user
      // drawing into a board they no longer have write access to.
      hostGrant = next;
      applyEditable();
    },
    requestSnapshot: async () => {
      const snapshotId = await document.snapshot();
      emit({ type: "snapshot", snapshotId });
      return snapshotId;
    },
    unmount: () => {
      // Idempotent: a shell that unmounts twice (an effect cleanup racing a
      // route change) must not tear down whatever mounted after this.
      if (!mounted) return;
      // Before anything else, so a teardown step that itself emits cannot.
      mounted = false;
      for (const off of unsubscribes) off?.();
      // Only if THIS session is the one the bundle currently holds a root for.
      // The embed bundle keys its roots by BOARD id, not by session, so a second
      // session on the same board replaces the first's root — and the first
      // one's late teardown would then unmount the live editor, leaving a
      // connected session over an empty wrapper.
      if (editor !== null && editors.get(opts.boardId) === claim) {
        editors.delete(opts.boardId);
        try {
          editor.unmount(opts.boardId);
        } catch (cause) {
          // Logged, never rethrown: the rest of teardown — the wrapper, the
          // document — still has to happen, and an editor that refuses to come
          // down must not also leak a connection.
          console.error("[engine-design] the design editor refused to unmount:", cause);
        }
      }
      // The SCOPE, never the host: removing the wrapper takes every node this
      // session added — including any the editor leaked — while a successor
      // sharing the host keeps its own.
      scope.remove();
      document.close();
    },
  };
};

export const createDesignEngine = (deps: DesignEngineDeps): BoardEngine => {
  /**
   * Which session owns the bundle's root for each board.
   *
   * Per ENGINE rather than per session, because the bundle is: its registry is
   * keyed by board id, so two sessions on one board are two claims on one root
   * and only the newest may take it down.
   */
  const editors = new Map<string, symbol>();

  return {
    kind: "design",

    mount: (host: HTMLElement, opts: MountOptions): Promise<EngineSession> => {
      try {
        return Promise.resolve(startSession(deps, host, opts, editors));
      } catch (error) {
        // A synchronous throw has to reach the caller as a REJECTION: without
        // this it escapes past every caller holding a promise and skips their
        // error handling entirely.
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },

    /**
     * The index without an editor.
     *
     * Same projection as the mounted one, from the same shapes: search, agents
     * and comment anchoring read this, and an index that disagreed with what the
     * board shows would break all three while the board still rendered
     * correctly. What differs is where the shapes come from — a headless service
     * read, which does not exist yet.
     */
    buildIndex: async (boardId: string): Promise<readonly BoardNode[]> => {
      if (deps.index === undefined) {
        throw notImplemented(
          "buildIndex",
          "no design service can read a board's page headlessly (deps.index is unset)",
        );
      }
      return projectIndex(await deps.index(boardId));
    },

    renderThumbnail: async (boardId: string): Promise<Blob> => {
      if (deps.rasterize === undefined) {
        throw notImplemented(
          "renderThumbnail",
          "nothing can rasterise a Penpot page yet (deps.rasterize is unset)",
        );
      }
      return deps.rasterize(boardId);
    },
  };
};
