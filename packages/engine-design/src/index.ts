/**
 * The design engine: Penpot behind board-kit's `BoardEngine` port.
 *
 * Depends on `@board-kit/contracts` and NOTHING else. Not on `@board-kit/boards`
 * — the shell mounts engines, and an engine that imported the shell would make
 * the two impossible to test apart. Not on `@chat/engine-jam` either: the two
 * engines are siblings under the board shell, and the board system's own module
 * topology forbids the edge in both directions.
 *
 * And not on Penpot. The editor bundle is INJECTED (`deps.loadBundle`), which is
 * what lets this package be exercised — its projection, its event ordering and
 * its teardown — with no Penpot running, and what keeps several megabytes of
 * compiled ClojureScript out of Chat's startup chunk. The production loader is a
 * separate entry, `@chat/engine-design/penpot`, and even that names only URLs:
 * there is no static import of Penpot anywhere in this package.
 */
export { createDesignEngine } from "./engine.ts";
export type { DesignEngineDeps } from "./engine.ts";
export { asDesignBundle } from "./bundle.ts";
export type {
  DesignBundle,
  DesignBundleRoot,
  DesignMountOptions,
  LoadDesignBundle,
} from "./bundle.ts";
export type {
  DesignDocument,
  DesignInteraction,
  DesignObject,
  DesignSelrect,
  DesignTarget,
} from "./document.ts";
export { projectIndex, resolveAnchor, ROOT_FRAME_ID, textOf } from "./index-extract.ts";
export { createPenpotBundleLoader } from "./load-bundle.ts";
export type { ImportModule, PenpotBundleUrls } from "./load-bundle.ts";
export { createTicketSource } from "./ticket-client.ts";
export type { MountTarget, TicketMint, TicketSource } from "./ticket-client.ts";
export {
  createDeferredLoad,
  createDesignEngineHarness,
  createFakeBundle,
  createMemoryDesignService,
  FIXTURE_OBJECTS,
} from "./test-doubles.ts";
export type { DeferredLoad, FakeBundle, MemoryDesignService } from "./test-doubles.ts";
