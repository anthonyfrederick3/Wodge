import type { BoardEngine, Unsubscribe } from "@board-kit/contracts";
import { createDesignEngine, createTicketSource } from "@chat/engine-design";
import type {
  DesignDocument,
  DesignTarget,
  LoadDesignBundle,
  PenpotBundleUrls,
  TicketSource,
} from "@chat/engine-design";
import { createPenpotBundleLoader } from "@chat/engine-design/penpot";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/**
 * The design engine as Chat wires it: the real Penpot editor bundle, a mount-only
 * document whose target the design gateway resolves, and a ticket source per board.
 *
 * The mirror of `jam-engine.ts`. jam owns its document store and commits frames
 * through the relay; the design editor owns its OWN state once mounted and commits
 * through the gateway (the embed's transport shim), so the document this engine
 * hands the shell is mount-only: it carries the file/page/team to open and stubs
 * the rest. Nothing here imports Penpot — the bundle arrives through
 * `createPenpotBundleLoader`, which keeps several megabytes of compiled
 * ClojureScript out of Chat's startup chunk (the startup-bundle gate enforces it).
 */

export interface ChatDesignEngineOptions {
  /** Only the design mint — the credential logic stays in the data layer. */
  readonly layer: Pick<MatrixDataLayer, "designTicket">;
  /**
   * Where the embed's libs and bundle load from. Same-origin under the design
   * prefix by default, which the deployment reverse-proxies to the assets tier.
   */
  readonly bundleUrls?: PenpotBundleUrls;
  /**
   * Injection seam for tests, which cannot fetch several megabytes of compiled
   * ClojureScript into jsdom. Defaults to the real `createPenpotBundleLoader`.
   */
  readonly loadBundle?: LoadDesignBundle;
}

// The embed build (collect-embed-dist.js) lays `embed-libs.js` and `embed.js` at
// the ROOT of the served tree — only render/worker code lives under js/ — so the
// URLs are the prefix root, not a js/ subpath. The deployment serves this tree at
// /design-assets/ (nginx -> penpot-assets); dev proxies /design-assets to it.
// The embed build (collect-embed-dist.js) lays embed-libs.js and embed.js at the
// ROOT of the served tree — only render/worker code is under js/. The deployment
// serves this tree at /design-assets/ (nginx -> penpot-assets); dev proxies
// /design-assets to it (vite.config.ts). Vite dev appends a harmless `?import`
// query to the runtime import, which nginx ignores — the file serves either way.
const DEFAULT_BUNDLE_URLS: PenpotBundleUrls = {
  libsUrl: "/design-assets/embed-libs.js",
  bundleUrl: "/design-assets/embed.js",
  // The editor's scoped stylesheet lives under css/ in the served tree; without
  // it the workspace DOM mounts present-but-invisible (Penpot styles every
  // element through generated CSS-module class names).
  cssUrl: "/design-assets/css/embed.css",
};

/**
 * A mount-only document.
 *
 * `target` is the one thing the shell reads from it — the file, page, and team
 * the editor mounts, resolved from the gateway via the board's ticket source and
 * awaited through `whenReady` before the engine reads it. Everything else is
 * stubbed: the embedded editor owns its live state and commits through its own
 * transport, and the headless reads (`objects`, `snapshot`) are not implemented —
 * the same honesty the engine's `index`/`rasterize` keep, refusing rather than
 * inventing an answer.
 */
const createMountOnlyDocument = (source: TicketSource): DesignDocument => {
  let target: DesignTarget | undefined;
  const noop: Unsubscribe = () => undefined;
  return {
    get target(): DesignTarget {
      if (target === undefined) {
        throw new Error("design document target read before whenReady resolved");
      }
      return target;
    },
    // Resolves the target (and warms the ticket) before the engine mounts.
    whenReady: async (): Promise<void> => {
      target = await source.getTarget();
    },
    objects: () => [],
    // The embed commits through the gateway itself; the engine re-checks the
    // grant before it would ever call this, and the mounted editor's own
    // update-file is the real save path.
    commit: () => Promise.resolve(),
    onObjects: () => noop,
    onLocalChange: () => noop,
    onSelection: () => noop,
    onCommentRequest: () => noop,
    // A courtesy to the user, not authorisation — the backend re-checks every
    // commit regardless, which is why a mount-only document can no-op it.
    setEditable: () => undefined,
    participants: () => [],
    onParticipants: () => noop,
    snapshot: () => Promise.reject(new Error("design snapshot is not implemented")),
    close: () => undefined,
  };
};

/**
 * Set the embed's public URI BEFORE its bundle evaluates.
 *
 * The embed reads `window.penpotPublicURI` at module-load time (app.config) to
 * derive every URL it needs — worker, render, wasm, RPC, websocket, media.
 * Mounted inside the Chat app, that global is unset, so it defaults to the page
 * origin and drops the `/design-assets` prefix: the worker request becomes
 * `/js/worker/main.js`, which the dev server SPA-falls-back to index.html (HTML
 * where JS is expected, "Unexpected token '<'") and the editor never boots. Set
 * it to the same-origin design prefix — the dirname of the bundle URL — so every
 * derived URL lands under `/design-assets` and rides the same proxy + ticket shim.
 */
const setEmbedPublicUri = (bundleUrl: string): void => {
  if (typeof location === "undefined") return;
  const abs = new URL(bundleUrl, location.origin).href;
  (globalThis as { penpotPublicURI?: string }).penpotPublicURI = abs.replace(/\/[^/]*$/, "");
};

export const createChatDesignEngine = (options: ChatDesignEngineOptions): BoardEngine => {
  // ONE ticket source per board, shared by `connect` (which reads the target) and
  // `ticketFor` (which the mounted editor authenticates with): both come from a
  // single mint, so opening a board is one round trip, not two.
  const sources = new Map<string, TicketSource>();
  const sourceFor = (boardId: string): TicketSource => {
    const held = sources.get(boardId);
    if (held !== undefined) return held;
    const created = createTicketSource(() => options.layer.designTicket(boardId));
    sources.set(boardId, created);
    return created;
  };

  const bundleUrls = options.bundleUrls ?? DEFAULT_BUNDLE_URLS;
  const load = options.loadBundle ?? createPenpotBundleLoader(bundleUrls);

  return createDesignEngine({
    // Set the public URI before the bundle evaluates, then load it.
    loadBundle: () => {
      setEmbedPublicUri(bundleUrls.bundleUrl);
      return load();
    },
    connect: (boardId) => createMountOnlyDocument(sourceFor(boardId)),
    ticketFor: (boardId) => sourceFor(boardId),
  });
};
