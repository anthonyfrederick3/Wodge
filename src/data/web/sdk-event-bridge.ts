import {
  ClientEvent,
  EventStatus,
  MatrixEventEvent,
  RoomEvent,
  RoomMemberEvent,
  RoomStateEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomMember,
  type RoomState,
} from "matrix-js-sdk";
import type { ReceivedToDeviceMessage } from "matrix-js-sdk/lib/sync-accumulator";
import type { DataLayerEvent, EventByType } from "@chat/contracts/events";
import { BOARD_COMMENT_EVENT_TYPE } from "./board-state-event";
import { eventToDto, newContentFromEdit } from "./adapters/events";
import {
  ReactionCache,
  aggregateReactions,
  bundledAnnotations,
  loadedReactionsForRoom,
  reactionFromEvent,
} from "./adapters/reactions";
import { matrixHttpStatus } from "./matrix-error";

export type Emit = (event: DataLayerEvent) => void;

/**
 * When the bridge last observed a typing-state change, per client and room.
 * The SDK keeps no timestamp on a member's typing flag, so the bridge stamps
 * each `RoomMemberEvent.Typing` it forwards; `getTyping` reads it back via
 * {@link lastTypingObservation}. Weak-keyed on the client so a torn-down
 * session's stamps collect with it.
 */
const typingObservedAt = new WeakMap<MatrixClient, Map<string, number>>();

/** When the layer last observed a typing-state change for `roomId`, or 0 if never. */
export function lastTypingObservation(client: MatrixClient, roomId: string): number {
  return typingObservedAt.get(client)?.get(roomId) ?? 0;
}

/**
 * What a room's held comment history must be told, ahead of the emit that
 * tells everyone else.
 *
 * A held history is not a subscriber, because subscribers are UI: a board
 * surface re-listing because of `room.updated{comments}` would be served the
 * very history that has not yet heard about the change it is re-listing for.
 * Every call here therefore happens BEFORE the event it accompanies.
 *
 * Three signals rather than one, because what the history must do about them
 * differs and cannot be inferred from the event:
 */
export interface CommentSignals {
  /** A comment landed or changed: what is held is behind the room's recent end. */
  changed(roomId: string): void;
  /**
   * Room keys arrived.
   *
   * What is held was parsed from events this client could read at the time, and
   * one it could NOT read was skipped — on any page of any window already
   * walked. Topping up re-reads the newest page only, and the continuation went
   * past that comment long ago, so it would stay missing for the session.
   */
  keysArrived(roomId: string): void;
  /**
   * An event was redacted.
   *
   * The one change a comment top-up cannot infer: it fetches the recent end and
   * merges, so an event that is simply ABSENT from what comes back is
   * indistinguishable from one outside the range it asked for.
   */
  removed(roomId: string, eventId: string): void;
}

/** To-device messages that carry a Megolm session for a room. */
const ROOM_KEY_TYPES = new Set(["m.room_key", "m.forwarded_room_key"]);

/**
 * Wire matrix-js-sdk's sync stream into `DataLayerEvent` emissions. Returns a
 * detach function that removes every listener it added.
 *
 * The bridge over-emits intentionally: any state mutation that could affect
 * a row in `listRooms` fires `room.updated`. The central event router in
 * `lib/query.ts` translates each emit into a single `invalidateQueries({
 * queryKey: ["rooms"] })`, and TanStack Query coalesces concurrent
 * invalidations into one refetch — so noisier-than-needed events are
 * harmless. Under-emitting (a row that goes stale) would be a real bug.
 *
 * SDK event → emitted DataLayerEvent:
 *   - `ClientEvent.Sync` (transitions only) → `session.state`
 *   - `ClientEvent.Room`                    → `room.updated`
 *   - `ClientEvent.DeleteRoom`              → `room.removed`
 *   - `RoomEvent.Timeline`                  → `room.updated` (+ `timeline.event` for live messages)
 *   - `RoomEvent.LocalEchoUpdated`          → `room.updated` + `timeline.event` (pending → sent/failed)
 *   - `RoomEvent.Name`                      → `room.updated`
 *   - `RoomEvent.Receipt`                   → `room.updated` (some unread cases)
 *   - `RoomMemberEvent.Typing`              → `typing.changed` (m.typing ephemeral)
 *   - `RoomStateEvent.Events`               → `room.updated` (topic/avatar/encryption/power)
 *   - `RoomStateEvent.Members`              → `room.updated` (memberCount)
 *   - `ClientEvent.ReceivedToDeviceMessage` → `room.updated` (comments, on a room key)
 *   - per-Room `RoomEvent.UnreadNotifications` → `room.updated` (badge counts)
 *
 * The last one is special: the SDK fires it on the Room instance and is
 * NOT in the client-level `RoomEvents` union (see
 * `matrix-js-sdk/lib/client.d.ts`). The bridge attaches a per-room
 * listener to every Room currently in the client's local store at attach
 * time, and adds/removes listeners as rooms enter/leave via
 * `ClientEvent.Room` / `ClientEvent.DeleteRoom`. Without this, badge
 * counts go stale now that polling is gone.
 */
export function wireSdkEvents(
  client: MatrixClient,
  emit: Emit,
  reactionCache: ReactionCache = new ReactionCache(),
  comments?: CommentSignals,
): () => void {
  const cleanups: (() => void)[] = [];

  // Reaction relation lifecycle. The map preserves each reaction's target so a
  // redaction (which clears m.relates_to) can still resolve its message. Seeded
  // from already-loaded reactions so a message with a loaded reaction but no
  // bundled count still renders its pill.
  const reactionTargets = new Map<string, { targetId: string; key: string }>();
  for (const room of client.getRooms()) {
    for (const { targetId, reaction } of loadedReactionsForRoom(room)) {
      reactionCache.seedReaction(targetId, reaction);
      reactionTargets.set(reaction.reactionId, { targetId, key: reaction.key });
    }
  }

  const emitReaction = (room: Room, targetId: string, key: string): void => {
    const target = room.findEventById(targetId);
    const bundled = target ? bundledAnnotations(target) : [];
    const entry = reactionCache.entry(targetId);
    const agg = aggregateReactions(bundled, entry.reactions, entry.coveredKeys, client.getUserId());
    const reaction = agg.find((r) => r.emoji === key) ?? {
      emoji: key,
      count: 0,
      userIds: [],
      reactedByMe: false,
    };
    emit({ type: "timeline.reaction", roomId: room.roomId, eventId: targetId, reaction });
  };

  // An m.replace edit updates its target (the SDK aggregates the new content
  // onto the original) — emit timeline.edit for the target so the open page
  // re-aggregates, and signal the caller to skip the timeline.event path.
  const emitEditIfReplace = (event: MatrixEvent, room: Room): boolean => {
    const relation = event.getRelation();
    if (relation?.rel_type !== "m.replace" || !relation.event_id) return false;
    emit({
      type: "timeline.edit",
      roomId: room.roomId,
      eventId: relation.event_id,
      newContent: newContentFromEdit(event),
    });
    return true;
  };
  // Dedup session.state emits at the *mapped* level. The SDK fires distinct
  // SyncState transitions (PREPARED → SYNCING) that both collapse to
  // "online"; emitting twice is harmless to TanStack invalidation but
  // produces noisy log lines and is a foot-gun for any future
  // session.state-driven UI.
  //
  // "error" participates in the dedup state (not exempt from updating it).
  // Sequence PREPARED → ERROR → SYNCING: ERROR sets the marker to "error",
  // then SYNCING ("online" !== "error") re-emits — subscribers see the
  // recovery. Consecutive ERROR→ERROR transitions still re-emit because
  // each fresh ERROR may carry distinct cause info.
  let lastSessionState: "connecting" | "online" | "offline" | "error" | null = null;
  // Track whether we've been disconnected since the last successful online, so
  // a recovery (offline/error → … → online, possibly via "connecting") drains
  // the outbound queue exactly once. Initial sync (null → online) doesn't set
  // it, so startup doesn't trigger a drain.
  let wasDisconnected = false;

  const onSync = (state: SyncState, prev: SyncState | null): void => {
    if (state === prev) return;
    const mapped = mapSyncState(state);
    if (!mapped) return;
    if (mapped.state === "offline" || mapped.state === "error") wasDisconnected = true;
    if (mapped.state === "error") {
      // Pass through every ERROR — cause may differ across emits.
      lastSessionState = "error";
      emit(mapped);
      return;
    }
    if (mapped.state === lastSessionState) return;
    lastSessionState = mapped.state;
    emit(mapped);
    if (mapped.state === "online" && wasDisconnected) {
      wasDisconnected = false;
      drainOutbound(client);
    }
  };
  client.on(ClientEvent.Sync, onSync);
  cleanups.push(() => {
    client.off(ClientEvent.Sync, onSync);
  });

  // Global (per-user) account data changed — the SDK fires this for our own
  // writes echoed back through sync AND for a second device's writes. Forward
  // only the type; the router re-reads the affected blob via query invalidation
  // (it never reads content off the event), so a per-user surface stays live.
  const onAccountData = (event: MatrixEvent): void => {
    emit({ type: "account_data.updated", eventType: event.getType() });
  };
  client.on(ClientEvent.AccountData, onAccountData);
  cleanups.push(() => {
    client.off(ClientEvent.AccountData, onAccountData);
  });

  // Room-update emits carry only the room id — the router (the sole subscriber)
  // re-fetches what changed via query invalidation; it never read a DTO off the
  // event, so we no longer build a throwaway RoomDTO per event.
  //
  // Structural changes (new room, membership, rename, power/topic/avatar) emit
  // broadly; high-frequency message/unread changes are tagged `activity` so the
  // router invalidates narrowly (the room list + that room) instead of every
  // room-scoped family.
  const emitRoomUpdated = (room: Room): void => {
    emit({ type: "room.updated", roomId: room.roomId });
  };

  // Coalesce activity emits per room within a microtask (leading edge). A single
  // /sync burst fires many Timeline / Receipt / UnreadNotifications events for
  // the same room, each of which would otherwise emit its own
  // `room.updated{activity}` → one router invalidation apiece. We emit the first
  // synchronously (so the list reflects the change without a tick of latency)
  // and suppress further activity for that room until the microtask drains —
  // collapsing the burst to one invalidation per room instead of N. Different
  // rooms keep their own first emit. Structural `room.updated` (rename,
  // membership, topic, …) is never coalesced: it's rare and must land promptly.
  const activityEmittedThisTick = new Set<string>();
  let activityResetScheduled = false;
  const emitRoomActivity = (room: Room): void => {
    if (activityEmittedThisTick.has(room.roomId)) return;
    activityEmittedThisTick.add(room.roomId);
    if (!activityResetScheduled) {
      activityResetScheduled = true;
      queueMicrotask(() => {
        activityResetScheduled = false;
        activityEmittedThisTick.clear();
      });
    }
    emit({ type: "room.updated", roomId: room.roomId, changed: "activity" });
  };

  /**
   * Tells the board surface that a comment landed.
   *
   * Read AFTER decryption. In an encrypted room a comment arrives as
   * `m.room.encrypted` and its real type only becomes visible once the SDK has
   * decrypted it — so classifying from the raw sync event would silently drop
   * every comment in exactly the rooms where discussion is most sensitive.
   *
   * Separate from the activity signal rather than replacing it: the room list
   * still wants its `lastActivityTs` and preview refreshed, and the comment
   * store still needs a signal nothing else reacts to.
   */
  const emitCommentSignal = (roomId: string, event: MatrixEvent): void => {
    if (event.getType() !== BOARD_COMMENT_EVENT_TYPE) return;
    // Told BEFORE the emit: a board surface that re-lists because of this event
    // would otherwise be handed the history that has not yet been told, and the
    // comment another user just posted would sit unseen until something else
    // happened to the room.
    comments?.changed(roomId);
    emit({ type: "room.updated", roomId, changed: "comments" });
  };

  const onDecrypted = (event: MatrixEvent): void => {
    const roomId = event.getRoomId();
    if (roomId === undefined) return;
    emitCommentSignal(roomId, event);
  };
  client.on(MatrixEventEvent.Decrypted, onDecrypted);
  cleanups.push(() => {
    client.off(MatrixEventEvent.Decrypted, onDecrypted);
  });

  /**
   * Tells the app a room key arrived, so events it could not read get another
   * chance.
   *
   * A room key arrives as a TO-DEVICE message. It is not in any room's
   * timeline, so none of the listeners above ever sees it and nothing is
   * emitted — which means a comment that arrived before its key would stay
   * invisible until some unrelated change happened to touch the room.
   *
   * `comments` rather than a structural change, matching the native bridge: the
   * router refreshes the room, its timeline and the board surface on this,
   * without re-deriving the room's whole permission and membership surface for
   * a key.
   */
  const onToDeviceMessage = (payload: ReceivedToDeviceMessage): void => {
    if (!ROOM_KEY_TYPES.has(payload.message.type)) return;
    // Read as `unknown`: to-device content is another device's, and the SDK
    // types it as an index signature of `any`. A malformed or room-less key
    // would otherwise be filed against the string "undefined".
    const roomId: unknown = (payload.message.content as Record<string, unknown>).room_id;
    if (typeof roomId !== "string" || roomId === "") return;
    // Told BEFORE the emit, for the reason in `emitCommentSignal` — and this
    // one matters more, because what it must do is re-walk rather than top up.
    comments?.keysArrived(roomId);
    emit({ type: "room.updated", roomId, changed: "comments" });
  };
  client.on(ClientEvent.ReceivedToDeviceMessage, onToDeviceMessage);
  cleanups.push(() => {
    client.off(ClientEvent.ReceivedToDeviceMessage, onToDeviceMessage);
  });

  // Per-room UnreadNotifications listeners. Keyed by roomId so we can
  // detach the right one on ClientEvent.DeleteRoom and on bridge detach.
  const perRoomDetach = new Map<string, () => void>();
  const attachUnreadListener = (room: Room): void => {
    // Defensive: if a listener is already attached for this roomId (e.g.
    // ClientEvent.Room fired for a room we already attached at init), drop
    // the old one first so we don't accumulate listeners across re-emits.
    perRoomDetach.get(room.roomId)?.();
    const handler = (): void => {
      emitRoomActivity(room);
    };
    room.on(RoomEvent.UnreadNotifications, handler);
    perRoomDetach.set(room.roomId, () => {
      room.off(RoomEvent.UnreadNotifications, handler);
    });
  };
  for (const room of client.getRooms()) attachUnreadListener(room);

  const onRoom = (room: Room): void => {
    attachUnreadListener(room);
    emitRoomUpdated(room);
  };
  client.on(ClientEvent.Room, onRoom);
  cleanups.push(() => {
    client.off(ClientEvent.Room, onRoom);
  });

  const onDeleteRoom = (roomId: string): void => {
    perRoomDetach.get(roomId)?.();
    perRoomDetach.delete(roomId);
    emit({ type: "room.removed", roomId });
  };
  client.on(ClientEvent.DeleteRoom, onDeleteRoom);
  cleanups.push(() => {
    client.off(ClientEvent.DeleteRoom, onDeleteRoom);
  });

  const onTimeline = (
    event: MatrixEvent,
    room: Room | undefined,
    toStartOfTimeline: boolean | undefined,
    removed: boolean,
  ): void => {
    if (!room) return;
    // Always refresh the list row (lastActivityTs / lastMessage preview)
    // even for backfill, so a freshly scrolled-into-view room shows the
    // right preview. A message is "activity" → narrow invalidation.
    emitRoomActivity(room);
    // An unencrypted comment is already readable here; an encrypted one is not,
    // and reaches the board surface through `onDecrypted` above instead.
    emitCommentSignal(room.roomId, event);
    // `timeline.event` is the bridge between live messages and the
    // ["timeline", roomId] cache. Skip backfilled history (those are
    // re-renders of state the UI has already seen). For everything else,
    // convert to an EventDTO — eventToDto returns null for non-message state
    // events, which drop out here.
    if (toStartOfTimeline === true) return;
    // A removed event (e.g. a cancelled outbound echo) must still invalidate
    // the timeline page so the bubble disappears; emit timeline.event so the
    // router refetches (getTimeline no longer returns it).
    if (removed) {
      const removedDto = eventToDto(event, room, undefined, undefined, client.baseUrl);
      if (removedDto) emit({ type: "timeline.event", roomId: room.roomId, event: removedDto });
      return;
    }
    // Reactions never become message DTOs: record the target, patch the cache,
    // and emit timeline.reaction so the open page re-aggregates.
    if (event.getType() === "m.reaction") {
      const mapped = reactionFromEvent(event);
      if (mapped) {
        reactionCache.seedReaction(mapped.targetId, mapped.reaction);
        reactionTargets.set(mapped.reaction.reactionId, {
          targetId: mapped.targetId,
          key: mapped.reaction.key,
        });
        emitReaction(room, mapped.targetId, mapped.reaction.key);
      }
      return;
    }
    if (emitEditIfReplace(event, room)) return;
    const dto = eventToDto(event, room, undefined, undefined, client.baseUrl);
    if (dto) emit({ type: "timeline.event", roomId: room.roomId, event: dto });
  };
  client.on(RoomEvent.Timeline, onTimeline);
  cleanups.push(() => {
    client.off(RoomEvent.Timeline, onTimeline);
  });

  // Local echo lifecycle: sendMessage's optimistic DTO carries
  // status="pending" and a txnId. The SDK fires LocalEchoUpdated when
  // the echo's status changes (SENDING → SENT after server ack, → NOT_SENT
  // on failure). Forward each transition as a fresh `timeline.event` so
  // the central router invalidates the cached page; eventToDto maps the
  // SDK status to the contract's SendStatus and carries the txnId
  // through, which is how consumers (and the contract test suite)
  // reconcile pending vs canonical entries.
  const onLocalEchoUpdated = (event: MatrixEvent, room: Room, oldEventId?: string): void => {
    emitRoomActivity(room);
    // Reaction echoes: ack flips pending→sent, failure marks NOT_SENT (excluded
    // from the count by reactionFromEvent). Re-key the cache from the local id
    // to the canonical id using the SDK's local-id-replacement signal.
    if (event.getType() === "m.reaction") {
      const newId = event.getId();
      if (oldEventId !== undefined && newId !== undefined && oldEventId !== newId) {
        reactionCache.rekey(oldEventId, newId);
        const tracked = reactionTargets.get(oldEventId);
        if (tracked) {
          reactionTargets.delete(oldEventId);
          reactionTargets.set(newId, tracked);
        }
      }
      const mapped = reactionFromEvent(event);
      if (mapped) {
        reactionCache.seedReaction(mapped.targetId, mapped.reaction);
        reactionTargets.set(mapped.reaction.reactionId, {
          targetId: mapped.targetId,
          key: mapped.reaction.key,
        });
      } else if (newId !== undefined) {
        // Failed/cancelled echo: drop it from the cache so it stops counting.
        reactionCache.removeReaction(newId);
      }
      const target = mapped
        ? { targetId: mapped.targetId, key: mapped.reaction.key }
        : ((newId !== undefined ? reactionTargets.get(newId) : undefined) ??
          (oldEventId !== undefined ? reactionTargets.get(oldEventId) : undefined));
      if (target) emitReaction(room, target.targetId, target.key);
      return;
    }
    if (emitEditIfReplace(event, room)) return;
    const dto = eventToDto(event, room, undefined, undefined, client.baseUrl);
    if (dto) emit({ type: "timeline.event", roomId: room.roomId, event: dto });
  };
  client.on(RoomEvent.LocalEchoUpdated, onLocalEchoUpdated);
  cleanups.push(() => {
    client.off(RoomEvent.LocalEchoUpdated, onLocalEchoUpdated);
  });

  const onName = (room: Room): void => {
    emitRoomUpdated(room);
  };
  client.on(RoomEvent.Name, onName);
  cleanups.push(() => {
    client.off(RoomEvent.Name, onName);
  });

  // Read receipts (own or others') change the unread count surfaced in the
  // row. Without this the badge stays stale until something else triggers
  // a refetch.
  const onReceipt = (_event: MatrixEvent, room: Room): void => {
    emitRoomActivity(room);
  };
  client.on(RoomEvent.Receipt, onReceipt);
  cleanups.push(() => {
    client.off(RoomEvent.Receipt, onReceipt);
  });

  // Typing notifications (m.typing ephemeral). The SDK applies each one to
  // the room members' `typing` flags BEFORE this fires, so the member set is
  // already the new REPLACE-semantics list. Emitted with the payload (unlike
  // room.updated) because the list IS the event — a re-read would just build
  // the same array. High-frequency, so it deliberately does NOT touch
  // emitRoomActivity: typing must never churn the room list / unread queries.
  const onTyping = (_event: MatrixEvent, member: RoomMember): void => {
    const room = client.getRoom(member.roomId);
    if (!room) return;
    const userIds = room
      .getMembers()
      .filter((m) => m.typing)
      .map((m) => m.userId);
    let stamps = typingObservedAt.get(client);
    if (stamps === undefined) {
      stamps = new Map();
      typingObservedAt.set(client, stamps);
    }
    stamps.set(room.roomId, Date.now());
    emit({ type: "typing.changed", roomId: room.roomId, userIds });
  };
  client.on(RoomMemberEvent.Typing, onTyping);
  cleanups.push(() => {
    client.off(RoomMemberEvent.Typing, onTyping);
  });

  // m.room.topic, m.room.avatar, m.room.encryption, m.room.power_levels —
  // all the displayed fields beyond name come from state events. RoomState
  // carries the roomId so we can resolve the Room and DTO-ify it. If the
  // Room isn't in the client's local store yet (rare race), skip rather
  // than fabricate a row.
  const onStateEvent = (event: MatrixEvent, state: RoomState): void => {
    const room = client.getRoom(state.roomId);
    if (!room) return;
    // Power levels are called out so consumers gating on capabilities can fail
    // closed on exactly that change, rather than on every topic edit.
    if (event.getType() === "m.room.power_levels") {
      emit({ type: "room.updated", roomId: room.roomId, changed: "permissions" });
      return;
    }
    emitRoomUpdated(room);
  };
  client.on(RoomStateEvent.Events, onStateEvent);
  cleanups.push(() => {
    client.off(RoomStateEvent.Events, onStateEvent);
  });

  const onStateMembers = (_event: MatrixEvent, state: RoomState): void => {
    const room = client.getRoom(state.roomId);
    if (room) emitRoomUpdated(room);
  };
  client.on(RoomStateEvent.Members, onStateMembers);
  cleanups.push(() => {
    client.off(RoomStateEvent.Members, onStateMembers);
  });

  // Reaction withdrawal: the redacted event id is looked up in reactionTargets
  // (the only reliable way to find its message after redaction clears the
  // relation). Re-aggregate, emit, then forget the mapping.
  const onRedaction = (redaction: MatrixEvent, room: Room): void => {
    const redactedId = (redaction.event as { redacts?: string }).redacts;
    if (redactedId === undefined) return;
    const target = reactionTargets.get(redactedId);
    if (target) {
      // A withdrawn reaction: re-aggregate the message it annotated.
      reactionCache.removeReaction(redactedId);
      reactionTargets.delete(redactedId);
      emitReaction(room, target.targetId, target.key);
      return;
    }
    // Otherwise a message (or other event) was redacted — refresh the page so
    // the bubble re-renders as "Message deleted".
    //
    // Passed to the comment history unconditionally, because nothing here can
    // tell whether the redacted event was a comment: a redaction carries only
    // the id, and the event it names may not be loaded at all. The history
    // ignores ids it is not holding, whereas a type test that guessed wrong
    // would leave a deleted comment on the board until the session ended.
    comments?.removed(room.roomId, redactedId);
    emit({ type: "timeline.redaction", roomId: room.roomId, eventId: redactedId });
  };
  client.on(RoomEvent.Redaction, onRedaction);
  cleanups.push(() => {
    client.off(RoomEvent.Redaction, onRedaction);
  });

  return () => {
    for (const detach of perRoomDetach.values()) detach();
    perRoomDetach.clear();
    reactionTargets.clear();
    activityEmittedThisTick.clear();
    for (const off of cleanups) off();
  };
}

/**
 * On reconnect, resend local echoes that failed while disconnected. The SDK
 * doesn't auto-resend NOT_SENT events, so we drive it — but only for transient
 * failures (no HTTP status = connection error, or 5xx). Hard failures (4xx like
 * Forbidden/TooLarge) stay NOT_SENT for the user to retry or cancel manually,
 * since resending them would just fail again.
 */
function drainOutbound(client: MatrixClient): void {
  for (const room of client.getRooms()) {
    for (const event of room.getLiveTimeline().getEvents()) {
      if (event.status === EventStatus.NOT_SENT && isRetryableSendError(event)) {
        void client.resendEvent(event, room).catch(() => undefined);
      }
    }
  }
}

function isRetryableSendError(event: MatrixEvent): boolean {
  const status = matrixHttpStatus(event.error);
  return status === undefined || status >= 500;
}

/**
 * Translate a `matrix-js-sdk` `SyncState` into the shape the rest of the app
 * understands. Returns `null` for states we deliberately don't surface
 * (none today, but the switch is exhaustive so a new SyncState lands as a
 * TS error rather than a silent drop).
 */
function mapSyncState(state: SyncState): EventByType<"session.state"> | null {
  switch (state) {
    case SyncState.Prepared:
    case SyncState.Syncing:
      return { type: "session.state", state: "online" };
    case SyncState.Catchup:
    case SyncState.Reconnecting:
      return { type: "session.state", state: "connecting" };
    case SyncState.Stopped:
      return { type: "session.state", state: "offline" };
    case SyncState.Error:
      return {
        type: "session.state",
        state: "error",
        error: {
          code: "NetworkError",
          message: "Sync failed",
          recoverable: true,
        },
      };
  }
}
