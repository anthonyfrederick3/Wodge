/**
 * The relay's public surface.
 *
 * Consumers import from the package root rather than reaching into `dist/` paths
 * that will move. The socket server (Task 9) composes these; nothing here starts one.
 */
export { createTickets, TicketError } from "./ticket.js";
export type { Tickets, TicketClaims, TicketsConfig } from "./ticket.js";
export { createMintHandler } from "./mint.js";
export type { MintDeps, MintRequest, MintResponse } from "./mint.js";
export { reconcile } from "./reconcile.js";
export type { SceneElement } from "./reconcile.js";
export { createStore, StaleRevisionError } from "./store.js";
export type { SceneAt, ScenePool, SceneStore, StoredBoard, QueryResult } from "./store.js";
export { applyUpdate, BoardPurgedError } from "./apply.js";
export { createAuthoriser } from "./authorise.js";
export type { Authoriser, AuthoriserBridge, ConnectionGrant } from "./authorise.js";
export { createLifecycle, DEFAULT_RETENTION_MS } from "./lifecycle.js";
export type {
  Lifecycle,
  LifecycleAuditEvent,
  LifecycleClient,
  LifecycleConfig,
  LifecycleHealth,
  ObservedLifecycle,
  RetentionSweep,
} from "./lifecycle.js";
