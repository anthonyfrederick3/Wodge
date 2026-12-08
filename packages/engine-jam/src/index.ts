/**
 * The jam engine: Excalidraw behind board-kit's `BoardEngine` port.
 *
 * Depends on `@board-kit/contracts` and NOT on `@board-kit/boards`. The shell
 * mounts engines; an engine that imported the shell would make the two impossible
 * to test apart, and would put a React tree in the dependency path of a headless
 * index build.
 *
 * The canvas is INJECTED. `createJamEngine` takes a `mountSurface`, so this package
 * can be exercised — and its index and event ordering verified — without a browser.
 *
 * The Excalidraw-backed surface is a SEPARATE entry: `@chat/engine-jam/excalidraw`.
 * Re-exported from here it would put Excalidraw in the dependency path of every
 * consumer, including `buildIndex`, which exists precisely to run without a canvas —
 * and Excalidraw imports a JSON module that a Node resolver refuses outright, so the
 * headless path did not merely get slower, it stopped loading.
 */
export { createJamEngine, thumbnailSvg } from "./engine.ts";
export { createJamDocumentOps } from "./document-ops.ts";
export type { JamDocumentOpsDeps } from "./document-ops.ts";
export { loadExcalidrawSurface } from "./load-surface.ts";
export type { JamEngineDeps } from "./engine.ts";
export type { JamAssetLibrary } from "./asset-library.ts";
export type { JamDocument, JamElement } from "./document.ts";
export type { JamSurfaceHandle, JamSurfaceOptions, MountSurface } from "./surface.ts";
export { extractIndex } from "./index-extract.ts";
export { orderElements, reconcile, selectWinners, winner } from "./reconcile.ts";
export { anchorFromSelection, resolveAnchor } from "./anchors.ts";
export type { CommentAnchor } from "./anchors.ts";
export { createNonces, exportExcalidraw, importExcalidraw } from "./io.ts";
export type { ImportOptions, NonceGenerator } from "./io.ts";
export { createJamSession, WRITE_REVOKED } from "./session.ts";
export type {
  EditRejection,
  JamSession,
  JamSessionDeps,
  PeerCursor,
  ReconnectPolicy,
  SessionSocket,
} from "./session.ts";
export type { ConnectionStatus } from "./connection-status.ts";
export { createLiveDocument } from "./live-document.ts";
export { createPresence } from "./presence.ts";
export type { Presence, PresenceOptions, PresenceSession } from "./presence.ts";
export {
  createFakeSession,
  createFakeSurface,
  createJamEngineHarness,
  createMemoryBoard,
  FIXTURE_ELEMENTS,
} from "./test-doubles.ts";
export type { FakeSession, FakeSessionFrame } from "./test-doubles.ts";
