import type { AuditEntryDTO } from "./audit";
import type { AppError } from "./dtos/errors";
import type { PresenceStatus } from "./dtos/admin";
import type { SpaceDTO } from "./dtos/spaces";
import type { EventDTO, MessageContentDTO, ReactionDTO } from "./dtos/timeline";

/**
 * What moved in a room. See `room.updated` below for what each kind means.
 *
 * Absent means a structural change, which is the BROAD case — so a kind added
 * here is narrow by default and no existing consumer widens to include it by
 * accident. {@link invalidatesRoomState} is the predicate to test against,
 * rather than comparing to a kind directly.
 */
export type RoomChangeKind = "activity" | "comments" | "workspace" | "permissions";

/**
 * Whether this change may have moved anything beyond the room's own traffic.
 *
 * Expressed as "which kinds are BROAD" rather than "which are narrow", so
 * adding a kind cannot silently widen a consumer that has not been taught about
 * it. Every narrow kind — activity, comments — answers `false` here, and a
 * consumer that cares about one of them checks for it by name as well.
 */
export const invalidatesRoomState = (changed?: RoomChangeKind): boolean =>
  changed === undefined || changed === "permissions";

/**
 * Discriminated union over every event a data layer can emit through
 * `MatrixDataLayer.subscribe`.
 *
 * Variants are discriminated by the `type` field. `session.state` has multiple
 * variants sharing the same `type` so the `error` field can be required only
 * when `state === "error"` — TypeScript narrows correctly on the inner `state`
 * after `type` is matched.
 *
 * The sync loop (Rust SlidingSync on mobile, matrix-js-sdk SlidingSync on web)
 * is the sole source of these events. Hooks never re-emit derived events; the
 * central event router in `src/lib/query.ts` translates them into TanStack
 * Query cache updates.
 */
export type DataLayerEvent =
  // Session lifecycle. Error variant carries the underlying AppError; the
  // others are pure state transitions.
  | { type: "session.state"; state: "connecting" }
  | { type: "session.state"; state: "online" }
  | { type: "session.state"; state: "offline" }
  | { type: "session.state"; state: "error"; error: AppError }
  // Room list / detail mutations. Carries only `roomId`: the central router
  // (the sole subscriber) re-fetches what changed via query invalidation — it
  // never read a DTO off the event. `changed: "activity"` marks a high-frequency
  // message/unread update so the router can invalidate narrowly (the room list +
  // that room) instead of every room-scoped family; omitted means a structural
  // change (membership, power levels, settings, space children) that invalidates
  // broadly. `room.removed` covers leaves and tombstones.
  // `changed` narrows what moved so consumers need not invalidate everything:
  //   "activity"    — messages, receipts, unread counts. Cheap and constant.
  //   "comments"    — a board comment arrived. Its own kind rather than
  //                   "activity" because the board surface must re-read on it
  //                   and nothing else should: calling it activity makes
  //                   comments invisible to the only consumer that wants them,
  //                   and calling it structural re-derives the room's whole
  //                   state surface once per comment.
  //   "workspace"   — a workspace (CryptPad) pad was created/updated on the
  //                   encrypted timeline. Its own kind for the same reason as
  //                   comments: only the workspace list re-reads on it.
  //   "permissions" — `m.room.power_levels`. A consumer showing capability-gated
  //                   affordances must FAIL CLOSED on this and re-read, which it
  //                   cannot do if permission changes are indistinguishable from
  //                   a topic edit.
  //   omitted       — any other structural change (membership, settings, space
  //                   children) that invalidates broadly.
  | { type: "room.updated"; roomId: string; changed?: RoomChangeKind }
  | { type: "room.removed"; roomId: string }
  | { type: "space.updated"; space: SpaceDTO }
  // Timeline mutations. `txnId` on the EventDTO lets the central router
  // reconcile local echoes against incoming server-confirmed events.
  | { type: "timeline.event"; roomId: string; event: EventDTO }
  | { type: "timeline.reaction"; roomId: string; eventId: string; reaction: ReactionDTO }
  | { type: "timeline.redaction"; roomId: string; eventId: string }
  | { type: "timeline.edit"; roomId: string; eventId: string; newContent: MessageContentDTO }
  // A crypto trust/verification change (own cross-signing, a sender's device
  // trust) can alter authenticity shields on already-rendered messages across
  // ANY open room — no single roomId. The router invalidates every timeline so
  // getTimeline re-computes shields (E2EE, M5 follow-up).
  | { type: "timeline.trust_changed" }
  // Per-room ephemera.
  | { type: "typing.changed"; roomId: string; userIds: string[] }
  | { type: "presence.changed"; userId: string; status: PresenceStatus; lastActive: number }
  // The OS-issued push token rotated or was revoked; the data layer should
  // re-acquire it. The frontend never sees a raw token.
  | { type: "push.token_invalidated" }
  // Global (per-user) account data changed — carries only the event type, like
  // room.updated carries only a roomId: the router re-reads the affected blob via
  // query invalidation, never off the event. A second device's write reaches this
  // client through sync, so a per-user surface (e.g. channel sections) stays live.
  | { type: "account_data.updated"; eventType: string }
  // Dev-only: emitted in debug builds for in-app audit verification tools.
  | { type: "audit.emitted"; entry: AuditEntryDTO }
  // Workspace documents are user-owned and NOT room-scoped, so this carries no
  // roomId — every workspace surface re-reads on it.
  | { type: "workspace.updated" };

/**
 * Helper that extracts the variant of `DataLayerEvent` matching a given `type`
 * discriminator. Used by `MatrixDataLayer.subscribe` so the handler's argument
 * is narrowed to the right variant — including the multi-variant
 * `session.state` case, which the handler must further narrow on `state`.
 *
 * Example:
 *   dataLayer.subscribe("room.updated", (e) => {
 *     // e is { type: "room.updated"; roomId: string; changed?: "activity" }
 *   });
 */
export type EventByType<T extends DataLayerEvent["type"]> = Extract<DataLayerEvent, { type: T }>;
