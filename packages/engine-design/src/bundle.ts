/**
 * The Penpot editor bundle, as this engine talks to it.
 *
 * A port with a FIXED shape: the fork's embed build (`feat/embed`) exports
 * exactly `mount` and `unmount` and nothing else, so this file describes what is
 * already built rather than what would be convenient. Everything the engine
 * cannot get through these two functions — selection, the roster, the save path,
 * a capability channel — has to arrive somewhere else, which is what
 * `DesignDocument` is for.
 *
 * INJECTED, never imported. The bundle is multiple megabytes of compiled
 * ClojureScript; a static import anywhere in this package would put it in the
 * dependency graph of every consumer, including the headless index build, and in
 * Chat's startup chunk. The loader is a dependency of `createDesignEngine` so
 * that laziness is structural rather than a rule someone has to remember.
 */

/**
 * What `mount` hands back.
 *
 * `unknown` deliberately: it is a rumext/React root belonging to the editor, and
 * the engine's only interaction with it is not to touch it. Teardown goes through
 * `unmount(boardId)`, which is the bundle's own supported route — the embed
 * namespace keys its roots by board id.
 */
export type DesignBundleRoot = unknown;

/**
 * What the editor needs to open a board.
 *
 * `fileId`/`pageId` are passed explicitly because the design service that would
 * resolve a board id to its file server-side does not exist yet; the embed
 * entry's own docstring records the same intention. They come from the
 * `DesignDocument`, so no caller of this engine supplies a payload pointer.
 */
export interface DesignMountOptions {
  readonly boardId: string;
  readonly fileId: string;
  readonly pageId: string;
  /**
   * The Penpot team the file belongs to. The embed reads it to call
   * `initialize-team`; without it the editor initializes with nil and renders
   * blank. Server-derived, never a client pointer.
   */
  readonly teamId: string;
  /**
   * The board-scoped ticket source the embed's transport shim reads.
   *
   * The embed has no Penpot cookie: this is the only credential, presented on
   * every request it makes to the gateway. `get()` returns a current ticket
   * (minting/renewing as needed); `invalidate()` drops the held one so the next
   * `get()` re-mints — the shim calls it when the gateway rejects a stale ticket.
   * Optional so a harness can mount without one; a real deployment always passes
   * it, backed by the board's `TicketSource` (ticket-client.ts).
   */
  readonly ticket?: TicketSource;
  /**
   * Live editability the mounted editor reads to narrow its OWN chrome — Penpot's
   * read-only context — so a demoted user stops seeing editable controls, not only
   * gets refused on the next write. `get()` is the current grant; `subscribe`
   * pushes changes. Optional so a harness can mount without one; the engine always
   * provides it, sourced from the grant it already tracks.
   */
  readonly editable?: {
    get(): boolean;
    subscribe(listener: (canEdit: boolean) => void): () => void;
  };
}

/** The half of `ticket-client`'s source the embed needs. */
export interface TicketSource {
  get(): Promise<string>;
  invalidate(): void;
}

export interface DesignBundle {
  mount(node: HTMLElement, opts: DesignMountOptions): DesignBundleRoot;
  /** `true` if a root was actually mounted for that board. */
  unmount(boardId: string): boolean;
}

/**
 * Produces the bundle, ON DEMAND.
 *
 * A provider rather than the bundle itself, for the reason `engine-jam` states
 * about its canvas: handed the module directly, the only place left to put the
 * dynamic import is the caller, and a caller that built its engine at module
 * scope would download the editor for every user who never opens a board.
 */
export type LoadDesignBundle = () => Promise<DesignBundle>;

/**
 * Check that what was loaded is actually the embed bundle.
 *
 * The module arrives from a URL at runtime — a deployment's asset path, possibly
 * a stale build — so its shape is a claim, not a fact, and TypeScript has erased
 * itself by the time it is wrong. Without this, a bundle built from a branch
 * without the `:exports` map fails later as `mount is not a function` inside a
 * promise the shell has already stopped watching, and the board renders as an
 * empty rectangle with nothing in the log about why.
 */
export const asDesignBundle = (module: unknown): DesignBundle => {
  if (typeof module !== "object" || module === null) {
    throw new Error("The design editor bundle did not export a module object");
  }
  const candidate = module as { mount?: unknown; unmount?: unknown };
  if (typeof candidate.mount !== "function" || typeof candidate.unmount !== "function") {
    throw new Error(
      "The design editor bundle does not export mount/unmount — check that it was " +
        "built from the embed target, whose :exports map names both",
    );
  }
  return module as DesignBundle;
};
