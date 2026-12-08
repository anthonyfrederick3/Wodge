import { MutationCache, QueryClient } from "@tanstack/react-query";
import type { MatrixDataLayer, Unsubscribe } from "@chat/contracts/data-layer";
import type { Logger } from "./log";
import { pushToast } from "./toast";
import { invalidatesRoomState } from "@chat/contracts/events";

/**
 * TanStack Query keys used by hooks. Listed in one place so accidental drift
 * between "the hook that fetches" and "the central event router that
 * invalidates" is a single-line review check rather than a debugging session.
 */
export const QUERY_KEYS = {
  workspaceDocs: ["workspace", "docs"] as const,
  workspaceRoom: (roomId: string) => ["workspace", "room", roomId] as const,
  session: ["session"] as const,
  /**
   * Session E2EE status (`getEncryptionState`). Invalidated on `session.state`
   * (login/logout) alongside `session`, and after `bootstrapEncryption` sets up
   * cross-signing/backup. See `useEncryptionState`.
   */
  encryption: ["encryption"] as const,
  /**
   * Whether the signed-in account is a SERVER admin (`isServerAdmin` — the M8
   * admin-surface gate probe). Session-scoped; the logout purge drops it.
   */
  serverAdmin: ["serverAdmin"] as const,
  /**
   * The homeserver's accounts (`listUsers`, server admins only). Mounted only
   * by the manage console's Users view; invalidated by the user-admin
   * mutations. Session-scoped via the logout purge.
   */
  serverUsers: ["serverUsers"] as const,
  /**
   * The homeserver's rooms (`listAllRooms`, server admins only) — the manage
   * console's org-wide oversight view; invalidated by `destroyRoom`.
   * Session-scoped via the logout purge.
   */
  serverRooms: ["serverRooms"] as const,
  /**
   * The user's own sessions (`listOwnDevices`), keyed per account. The key MUST
   * carry the user id: the cache outlives a same-browser logout → login, and a
   * static key would serve the previous account's device list (names, verdicts,
   * last-seen IPs) to the next account while refetching. Mounted only while the
   * devices dialog is open — `useOwnDevices` keeps it fresh with a short
   * refetch interval there (no bridged SDK event; the list is a management
   * surface, not a live cache) and `useSignOutDevice` invalidates the family
   * (prefix `["devices"]`) on success.
   */
  devices: (userId: string) => ["devices", userId] as const,
  /**
   * Latest connection state (`session.state` event). The central router writes
   * it via `setQueryData`; `useConnectionStatus` reads it to drive the offline
   * banner. Distinct from `session` (which holds the logged-in SessionDTO) —
   * a connection can drop without the session ending.
   */
  connection: ["connection"] as const,
  rooms: ["rooms"] as const,
  /**
   * The user's channel-sections blob (`getGlobalAccountData` for
   * `us.teambespin.chat.channel_sections`). Invalidated on an
   * `account_data.updated` whose event type matches, so a second device's write
   * (arriving through sync) refreshes the sidebar. See `useChannelSections`.
   */
  channelSections: ["channelSections"] as const,
  /**
   * Pending room invites (`listInvites`). Invalidated on `room.updated` /
   * `room.removed` — a new invite arrives as a room (bridged to `room.updated`),
   * and accepting/declining flips membership (also `room.updated` / removed), so
   * the invites surface refreshes on the same signals as the room list.
   */
  invites: ["invites"] as const,
  /**
   * The user's spaces (`listSpaces`). Spaces are themselves rooms, so a new /
   * renamed / left space surfaces as `room.updated` / `room.removed` — the router
   * invalidates this on those, same as the room list.
   */
  spaces: ["spaces"] as const,
  /**
   * Resolved tree (immediate children) of a single space (`getSpaceTree`).
   * Invalidated per space id on `room.updated` (a space's `m.space.child` edits
   * fire `room.updated` on the space itself).
   */
  spaceTree: (id: string) => ["spaceTree", id] as const,
  /**
   * Hierarchy-backed child rooms of a space (`getSpaceRooms`) — the member-side
   * discover/join view. Invalidated on *any* `room.updated` / `room.removed`
   * (prefix-matched against `["spaceRooms"]`): joining a child fires the event on
   * the child, not the space, so per-id invalidation would miss the join.
   */
  spaceRooms: (id: string) => ["spaceRooms", id] as const,
  /**
   * Detail key for a single room. `room.updated` invalidates this key per
   * room id so a room rename / topic / member-count change refreshes the
   * open RoomView header, not just the list. `room.removed` invalidates
   * it too, which forces a refetch that throws NotFound and lets the UI
   * react (M3 will wire this to "pop back to list" automatically; for now
   * it surfaces as an error state).
   */
  room: (id: string) => ["room", id] as const,
  /**
   * Timeline page for a single room. Invalidated on every `timeline.event`,
   * `timeline.reaction`, `timeline.edit`, and `timeline.redaction` so live
   * messages, reactions, edits, and deletions refresh the open RoomView body. The hook reads this via `useTimeline`; the central
   * router writes via `invalidateQueries`. Timelines have `staleTime: Infinity`
   * so the only thing that triggers a refetch is this invalidate.
   */
  timeline: (id: string) => ["timeline", id] as const,
  /**
   * Typing state for a single room (`getTyping`). Invalidated on
   * `typing.changed` — deliberately NOT folded into `room.updated{activity}`:
   * typing is high-frequency and must not churn the room list or unread
   * queries. See `useTyping`.
   */
  typing: (id: string) => ["typing", id] as const,
  /**
   * Member list for a single room. Invalidated on `room.updated` (membership
   * changes surface through `RoomStateEvent.Members` → `room.updated`), so the
   * open room-info panel refreshes when people join/leave or roles change.
   */
  members: (id: string) => ["members", id] as const,
  /** Banned members for a room. Invalidated on `room.updated` (ban/unban). */
  bannedMembers: (id: string) => ["bannedMembers", id] as const,
  /**
   * Power-level state for a single room. Invalidated on `room.updated` too
   * (a power-levels state change surfaces as `room.updated`), keeping the
   * member roles / ownLevel in sync.
   */
  powerLevels: (id: string) => ["powerLevels", id] as const,
  /**
   * Audit log entries. Scoped by room id, or `null` for the whole-session log.
   * Invalidated on `audit.emitted` so an open viewer reflects a just-recorded
   * action.
   */
  auditLog: (id: string | null) => ["auditLog", id] as const,
} as const;

/**
 * Stale times per the design spec (Section 7, "Cache invalidation principles"):
 *
 *   - lists:      5 minutes
 *   - detail:    30 seconds
 *   - timelines: Infinity (timelines are pure event-driven; refetch only on
 *                explicit user action like pull-to-refresh)
 *
 * Individual queries override these defaults via meta or per-query options.
 * Hooks express their staleness intent by query key shape (e.g. ["rooms", ...]
 * is a list, ["room", id] is a detail, ["timeline", roomId] is event-driven).
 */
export const STALE_TIMES = {
  list: 5 * 60_000,
  detail: 30_000,
  timeline: Number.POSITIVE_INFINITY,
} as const;

/**
 * Build a fresh `QueryClient`. Tests create their own per-test instance so
 * caches do not leak between tests; the app constructs a single instance at
 * boot in `src/main.tsx`.
 *
 * Defaults applied here:
 * - `staleTime` of 30 seconds for queries that don't specify otherwise
 *   (detail-shaped, the conservative default).
 * - Retries off for queries by default; the data layer's own retry policy
 *   (`lib/retry.ts`, coming in a later chunk) handles transport-level
 *   retries, so adding TanStack-side retries would double-retry.
 * - Refetch-on-window-focus off; we drive freshness via data-layer events.
 * - A MutationCache surfaces every mutation failure as an error toast in one
 *   place, so a homeserver rejection (e.g. Forbidden despite client-side
 *   gating) is never silent. Mutations that render their own inline error opt
 *   out via `meta: { suppressErrorToast: true }`.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _vars, _ctx, mutation) => {
        if (mutation.meta?.suppressErrorToast === true) return;
        pushToast(toastMessageFor(error));
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: STALE_TIMES.detail,
        retry: false,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

/** A user-facing message for a failed mutation. DataLayerErrors already carry a clean one. */
function toastMessageFor(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 0 ? message : "Something went wrong";
}

/**
 * Central event router. Subscribes to data-layer events and translates them
 * into TanStack Query cache mutations so hooks stay simple (they just call
 * `useQuery`; cache freshness is driven by events, not by component logic).
 *
 * Mount once near the boot of the app, after both the data layer and the
 * query client exist. Returns an `unsubscribe` function for symmetry; tests
 * call it to detach handlers between cases.
 *
 * This file owns the entire data-layer ↔ cache contract. Adding a new event
 * is a coordinated change: declare its routing here, declare the query keys
 * it touches in `QUERY_KEYS`, then write the hook that consumes the key.
 */
export function installDataLayerEventHandlers(
  dataLayer: MatrixDataLayer,
  queryClient: QueryClient,
  logger?: Logger,
): () => void {
  const unsubs: Unsubscribe[] = [];

  // Any session-state transition invalidates the cached session DTO so
  // useSession re-fetches. `void` here is deliberate — fire-and-forget
  // invalidation is the right semantic: the next consumer renders against
  // whatever the data layer reports next.
  unsubs.push(
    dataLayer.subscribe("session.state", (event) => {
      logger?.info(
        { event: "session.state", state: event.state, module: "lib/query" },
        "Session state changed",
      );
      // Push the live connection state into the cache so useConnectionStatus
      // (offline banner) updates without each component subscribing directly.
      queryClient.setQueryData(QUERY_KEYS.connection, event);
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.session });
      // E2EE status is session-scoped (crypto comes up after login, is torn down
      // on logout) — refresh it on the same signal.
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.encryption });
    }),
  );

  // Room mutations invalidate two key families per event:
  //
  //   1) ["rooms"]              — prefix-matches every per-filter useRooms
  //                                cache entry; TanStack coalesces concurrent
  //                                invalidations into one refetch per active
  //                                query, so the bridge's intentionally noisy
  //                                emits don't translate to noisy network.
  //   2) ["room", event.id]     — the open RoomView's detail query. Without
  //                                this, room renames / topic / member-count
  //                                changes update the list while the open
  //                                header stays stale (caught in review).
  //   3) ["members", id] /       — the open room-info panel. Membership and
  //      ["powerLevels", id]        power-level changes both surface as
  //                                room.updated (via RoomStateEvent.Members /
  //                                .Events), so refresh the member list + roles.
  unsubs.push(
    dataLayer.subscribe("room.updated", (event) => {
      logger?.debug(
        {
          event: "room.updated",
          roomId: event.roomId,
          changed: event.changed,
          module: "lib/query",
        },
        "Room updated",
      );
      // Always: the room list (re-sort / preview / unread badge) and that room's
      // detail (header name / unread).
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.rooms });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.room(event.roomId) });
      // …and the open timeline. The Web layer also emits granular timeline.* events, so
      // this is redundant there; but the native sync bridge emits ONLY room.updated (no
      // per-event timeline signals), so without this an open native timeline never refreshes
      // on sync — incoming messages + redactions would stay stale. React Query dedupes the
      // redundant web refetch, so the cost is negligible for the correctness it buys native.
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.timeline(event.roomId) });
      // A narrow change — a message, a board comment — touches nothing else, so
      // skip the room-state families rather than re-deriving the whole
      // space/member/power surface at message rate.
      //
      // Asked as "is this broad?" rather than "is this activity?": a kind added
      // to the contract is then narrow here by default, instead of silently
      // widening this to invalidate everything.
      if (!invalidatesRoomState(event.changed)) return;
      // Structural change (membership, power, settings, space children): the
      // broader room-scoped families may have moved too.
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.invites });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.spaces });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.spaceTree(event.roomId) });
      // Any room change can flip a child's join status / membership counts in a
      // space's discover view — prefix-invalidate the whole family.
      void queryClient.invalidateQueries({ queryKey: ["spaceRooms"] });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.members(event.roomId) });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.bannedMembers(event.roomId) });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.powerLevels(event.roomId) });
    }),
  );
  unsubs.push(
    dataLayer.subscribe("room.removed", (event) => {
      logger?.debug(
        { event: "room.removed", roomId: event.roomId, module: "lib/query" },
        "Room removed",
      );
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.rooms });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.invites });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.spaces });
      void queryClient.invalidateQueries({ queryKey: ["spaceRooms"] });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.room(event.roomId) });
      // The room is gone — drop its room-scoped caches outright so rejoining the
      // same id fetches fresh state instead of reusing stale data. The timeline
      // matters most: it has staleTime: Infinity, so an invalidate alone could
      // leave a stale page that never refetches.
      queryClient.removeQueries({ queryKey: QUERY_KEYS.timeline(event.roomId) });
      queryClient.removeQueries({ queryKey: QUERY_KEYS.members(event.roomId) });
      queryClient.removeQueries({ queryKey: QUERY_KEYS.bannedMembers(event.roomId) });
      queryClient.removeQueries({ queryKey: QUERY_KEYS.powerLevels(event.roomId) });
      queryClient.removeQueries({ queryKey: QUERY_KEYS.spaceTree(event.roomId) });
    }),
  );

  // Live messages, reactions, redactions, and edits all invalidate the open
  // timeline page so useTimeline re-fetches (getTimeline re-aggregates current
  // state: reactions, redacted "Message deleted", edited content). Timeline
  // staleTime is Infinity, so this invalidate is the only thing that refetches.
  // Each handler stays concrete (so the event shape is typed); this shared tail
  // does the log + invalidate.
  const invalidateTimeline = (
    roomId: string,
    eventType: string,
    eventId: string,
    label: string,
  ) => {
    logger?.debug({ event: eventType, roomId, eventId, module: "lib/query" }, label);
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.timeline(roomId) });
  };

  unsubs.push(
    dataLayer.subscribe("timeline.event", (e) => {
      invalidateTimeline(e.roomId, "timeline.event", e.event.id, "Timeline event");
    }),
    dataLayer.subscribe("timeline.reaction", (e) => {
      invalidateTimeline(e.roomId, "timeline.reaction", e.eventId, "Timeline reaction");
    }),
    dataLayer.subscribe("timeline.redaction", (e) => {
      invalidateTimeline(e.roomId, "timeline.redaction", e.eventId, "Timeline redaction");
    }),
    dataLayer.subscribe("timeline.edit", (e) => {
      invalidateTimeline(e.roomId, "timeline.edit", e.eventId, "Timeline edit");
    }),
    dataLayer.subscribe("timeline.trust_changed", () => {
      // A verification/trust change can flip shields in any open room — no
      // roomId to scope to, so refresh every timeline (getTimeline re-shields).
      logger?.debug({ event: "timeline.trust_changed", module: "lib/query" }, "Trust changed");
      void queryClient.invalidateQueries({ queryKey: ["timeline"] });
    }),
  );

  // Typing changes refresh only the room's typing query — the payload already
  // carries the REPLACE-semantics list, but the hook reads via getTyping like
  // every other query, so the router invalidates rather than setQueryData.
  unsubs.push(
    dataLayer.subscribe("typing.changed", (e) => {
      logger?.debug(
        { event: "typing.changed", roomId: e.roomId, module: "lib/query" },
        "Typing changed",
      );
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.typing(e.roomId) });
    }),
  );

  // A per-user account-data write (this device's, echoed through sync, or a
  // second device's) refreshes the channel-sections surface — but only when the
  // event type is the one that surface reads, so unrelated account data (push
  // rules, direct-message map, …) doesn't churn it.
  unsubs.push(
    dataLayer.subscribe("account_data.updated", (e) => {
      // keep in sync with channelSections.ts CHANNEL_SECTIONS_TYPE
      if (e.eventType === "us.teambespin.chat.channel_sections") {
        logger?.debug(
          { event: "account_data.updated", eventType: e.eventType, module: "lib/query" },
          "Account data updated",
        );
        void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.channelSections });
      }
    }),
  );

  // A newly recorded audit entry refreshes any open viewer — both the
  // whole-session log and the entry's room-scoped log.
  unsubs.push(
    dataLayer.subscribe("audit.emitted", (e) => {
      logger?.debug(
        { event: "audit.emitted", action: e.entry.action, module: "lib/query" },
        "Audit entry recorded",
      );
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.auditLog(null) });
      const roomId = e.entry.target?.roomId;
      if (roomId !== undefined) {
        void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.auditLog(roomId) });
      }
    }),
  );

  return () => {
    for (const u of unsubs) u();
  };
}
