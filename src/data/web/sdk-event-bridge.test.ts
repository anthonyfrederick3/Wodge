import { describe, it, expect, vi } from "vitest";
import {
  ClientEvent,
  EventStatus,
  RoomEvent,
  MatrixEventEvent,
  RoomStateEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomState,
} from "matrix-js-sdk";
import type { DataLayerEvent, EventByType } from "@chat/contracts/events";
import { wireSdkEvents } from "./sdk-event-bridge";
import { ReactionCache } from "./adapters/reactions";

/**
 * Hand-rolled MatrixClient stub that records on/off pairings so the test can
 * (a) emit events to the registered handlers and (b) assert detach symmetry.
 * The matrix-js-sdk EventEmitter shape is overkill for what the bridge
 * exercises — this stub fits in one screen.
 */
/**
 * Per-room event emitter helpers. `RoomEvent.UnreadNotifications` is fired
 * on the Room instance, not the client, so the bridge attaches a listener
 * per Room. Tests need a Room stub that records on/off and lets the test
 * fire emissions via `_emit`.
 */
type RoomEmitter = Room & {
  _emit: (event: string, ...args: unknown[]) => void;
  _listenerCount: (event: string) => number;
};

function stubRoom(opts?: {
  roomId?: string;
  name?: string;
  isSpace?: boolean;
  liveEvents?: MatrixEvent[];
}): RoomEmitter {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const state = {
    getStateEvents: (): null => null,
  };
  const room = {
    roomId: opts?.roomId ?? "!r:server",
    name: opts?.name ?? "Room",
    getJoinedMemberCount: () => 2,
    isSpaceRoom: () => opts?.isSpace ?? false,
    getLastActiveTimestamp: () => 1_000_000,
    getLiveTimeline: () => ({ getState: () => state, getEvents: () => opts?.liveEvents ?? [] }),
    findEventById: () => null,
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({ getEvents: () => [] }) }),
    getAvatarUrl: () => null,
    // getMember is called by eventToDto when the bridge forwards a
    // live RoomEvent.Timeline. Always null is fine; the adapter falls
    // back to the senderId localpart.
    getMember: () => null,
    on(event: string, handler: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set<(...args: unknown[]) => void>();
      set.add(handler);
      listeners.set(event, set);
      return this;
    },
    off(event: string, handler: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(handler);
      return this;
    },
    _emit(event: string, ...args: unknown[]) {
      const set = listeners.get(event);
      if (!set) return;
      for (const h of set) h(...args);
    },
    _listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
  return room as unknown as RoomEmitter;
}

/**
 * Hand-rolled MatrixClient stub that records on/off pairings so the test can
 * (a) emit events to the registered handlers and (b) assert detach symmetry.
 * The matrix-js-sdk EventEmitter shape is overkill for what the bridge
 * exercises — this stub fits in one screen.
 */
function makeStubClient(
  rooms: Room[] = [],
  resendEvent: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(undefined),
): MatrixClient & {
  _emit: (event: string, ...args: unknown[]) => void;
  _listenerCount: (event: string) => number;
} {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const roomsById = new Map<string, Room>();
  for (const r of rooms) roomsById.set(r.roomId, r);
  const stub = {
    baseUrl: "https://hs.example",
    getUserId: () => "@alice:agency.gov",
    getRoom(id: string): Room | null {
      return roomsById.get(id) ?? null;
    },
    getRooms(): Room[] {
      return [...roomsById.values()];
    },
    resendEvent,
    on(event: string, handler: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set<(...args: unknown[]) => void>();
      set.add(handler);
      listeners.set(event, set);
      return this;
    },
    off(event: string, handler: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(handler);
      return this;
    },
    _emit(event: string, ...args: unknown[]) {
      const set = listeners.get(event);
      if (!set) return;
      for (const h of set) h(...args);
    },
    _listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
  return stub as unknown as MatrixClient & {
    _emit: (event: string, ...args: unknown[]) => void;
    _listenerCount: (event: string) => number;
  };
}

function stubRoomState(roomId: string): RoomState {
  return { roomId } as unknown as RoomState;
}

describe("wireSdkEvents", () => {
  it("emits session.state online on SYNCING when previous state was not SYNCING", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared);

    expect(emit).toHaveBeenCalledWith({
      type: "session.state",
      state: "online",
    } satisfies DataLayerEvent);
  });

  it("emits session.state online on PREPARED (first sync)", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Prepared, null);

    expect(emit).toHaveBeenCalledWith({ type: "session.state", state: "online" });
  });

  it("emits session.state connecting on CATCHUP (transition from SYNCING)", () => {
    // CATCHUP and RECONNECTING both map to "connecting"; consecutive runs
    // of the two collapse to one emit via the mapped-level dedup. The
    // de-dup case is covered by the dedicated dedup tests below; this case
    // just pins the SDK state → mapped state translation.
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Catchup, SyncState.Syncing);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({ type: "session.state", state: "connecting" });
  });

  it("emits session.state offline on STOPPED", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Stopped, SyncState.Syncing);

    expect(emit).toHaveBeenCalledWith({ type: "session.state", state: "offline" });
  });

  it("emits session.state error with a NetworkError AppError on ERROR", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Error, SyncState.Syncing);

    expect(emit).toHaveBeenCalledWith({
      type: "session.state",
      state: "error",
      error: { code: "NetworkError", message: "Sync failed", recoverable: true },
    });
  });

  it("ignores Sync events where state === prev (avoids noisy re-emits)", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);

    expect(emit).not.toHaveBeenCalled();
  });

  it("dedups consecutive PREPARED→SYNCING transitions that both collapse to online", () => {
    // The real SDK emits PREPARED then SYNCING during initial sync. Both
    // map to "online" — without mapped-level dedup we'd emit session.state
    // twice. Confirmed against the dev console showing the double emit.
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Prepared, null);
    client._emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({ type: "session.state", state: "online" });
  });

  it("re-emits session.state when the mapped state actually changes", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Prepared, null);
    client._emit(ClientEvent.Sync, SyncState.Reconnecting, SyncState.Syncing);
    client._emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);

    expect(emit).toHaveBeenNthCalledWith(1, { type: "session.state", state: "online" });
    expect(emit).toHaveBeenNthCalledWith(2, { type: "session.state", state: "connecting" });
    expect(emit).toHaveBeenNthCalledWith(3, { type: "session.state", state: "online" });
  });

  it("does not dedup repeat ERROR transitions across recoveries (each error may carry distinct cause info)", () => {
    // The SDK's state === prev guard already drops literally-consecutive
    // ERROR→ERROR, so this exercises the realistic shape: ERROR is fired
    // each time the SDK transitions back into it from another state.
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Error, SyncState.Syncing);
    client._emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
    client._emit(ClientEvent.Sync, SyncState.Error, SyncState.Syncing);

    expect(emit).toHaveBeenCalledTimes(3);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ type: "session.state", state: "error" });
    expect(emit.mock.calls[1]?.[0]).toMatchObject({ type: "session.state", state: "online" });
    expect(emit.mock.calls[2]?.[0]).toMatchObject({ type: "session.state", state: "error" });
  });

  it("re-emits online after ERROR (recovery is not suppressed by dedup)", () => {
    // Regression: previously the dedup state ignored "error" so a sequence
    // PREPARED → ERROR → SYNCING dropped the recovery online emit because
    // lastSessionState was still "online". Subscribers never saw the
    // recovery transition.
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Sync, SyncState.Prepared, null);
    client._emit(ClientEvent.Sync, SyncState.Error, SyncState.Prepared);
    client._emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);

    expect(emit).toHaveBeenCalledTimes(3);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ type: "session.state", state: "online" });
    expect(emit.mock.calls[1]?.[0]).toMatchObject({ type: "session.state", state: "error" });
    expect(emit.mock.calls[2]?.[0]).toMatchObject({ type: "session.state", state: "online" });
  });

  it("emits a structural room.updated (the room id, no 'activity' tag) on ClientEvent.Room", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Room, stubRoom({ roomId: "!new:server", name: "New" }));

    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0] as DataLayerEvent;
    expect(event.type).toBe("room.updated");
    if (event.type === "room.updated") {
      expect(event.roomId).toBe("!new:server");
      // A new room is a structural change → broad invalidation (not "activity").
      expect(event.changed).toBeUndefined();
    }
  });

  it("emits room.removed on ClientEvent.DeleteRoom with the room id", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.DeleteRoom, "!gone:server");

    expect(emit).toHaveBeenCalledWith({ type: "room.removed", roomId: "!gone:server" });
  });

  it("emits both room.updated and timeline.event for a live RoomEvent.Timeline", () => {
    // Live message: toStartOfTimeline=false, removed=false. The bridge
    // should fire both list-row refresh AND the per-timeline event so
    // ["timeline", roomId] is invalidated.
    const room = stubRoom({ roomId: "!t:server", name: "Live" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear(); // init-time emits aren't under test here

    const matrixEvent = {
      getId: () => "$evt:server",
      getSender: () => "@alice:server",
      getRoomId: () => "!t:server",
      getType: () => "m.room.message",
      getTs: () => 1_000_000,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: "yo" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => undefined,
      status: null,
    };
    client._emit(RoomEvent.Timeline, matrixEvent, room, false, false, {});

    const types = emit.mock.calls.map((c) => (c[0] as DataLayerEvent).type);
    expect(types).toContain("room.updated");
    expect(types).toContain("timeline.event");
    // A message is tagged "activity" so the router invalidates narrowly.
    const roomUpdated = emit.mock.calls
      .map((c) => c[0] as DataLayerEvent)
      .find((e) => e.type === "room.updated");
    expect(roomUpdated?.type === "room.updated" ? roomUpdated.changed : undefined).toBe("activity");

    const tlEmit = emit.mock.calls.find(
      (c) => (c[0] as DataLayerEvent).type === "timeline.event",
    )?.[0] as DataLayerEvent;
    if (tlEmit.type !== "timeline.event") throw new Error("type narrow");
    expect(tlEmit.roomId).toBe("!t:server");
    expect(tlEmit.event.id).toBe("$evt:server");
  });

  it("coalesces a burst of activity for the same room into one room.updated per microtask", async () => {
    // A /sync burst fires many Receipt/Timeline/UnreadNotifications events for
    // one room synchronously. The bridge emits the first room.updated{activity}
    // and suppresses the rest until the microtask drains, so the router
    // invalidates once instead of N times. The next tick emits afresh.
    const room = stubRoom({ roomId: "!busy:server", name: "Busy" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    // Three receipts in one synchronous run → a single activity emit.
    client._emit(RoomEvent.Receipt, {}, room);
    client._emit(RoomEvent.Receipt, {}, room);
    client._emit(RoomEvent.Receipt, {}, room);
    const activity = (calls: typeof emit.mock.calls) =>
      calls
        .map((c) => c[0] as DataLayerEvent)
        .filter((e) => e.type === "room.updated" && e.changed === "activity");
    expect(activity(emit.mock.calls)).toHaveLength(1);
    expect(activity(emit.mock.calls)[0]).toMatchObject({ roomId: "!busy:server" });

    // After the microtask drains, the room is eligible to emit again.
    await Promise.resolve();
    client._emit(RoomEvent.Receipt, {}, room);
    expect(activity(emit.mock.calls)).toHaveLength(2);
  });

  it("does not coalesce activity across different rooms (each keeps its first emit)", () => {
    const a = stubRoom({ roomId: "!a:server" });
    const b = stubRoom({ roomId: "!b:server" });
    const client = makeStubClient([a, b]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    client._emit(RoomEvent.Receipt, {}, a);
    client._emit(RoomEvent.Receipt, {}, b);
    const rooms = emit.mock.calls
      .map((c) => c[0] as DataLayerEvent)
      .filter((e) => e.type === "room.updated" && e.changed === "activity")
      .map((e) => (e.type === "room.updated" ? e.roomId : ""));
    expect(rooms).toEqual(["!a:server", "!b:server"]);
  });

  it("skips timeline.event for backfilled events (toStartOfTimeline=true) but still emits room.updated", () => {
    // Backfill scrolling history into view shouldn't masquerade as new
    // messages; the per-timeline invalidate would refetch in a loop.
    const room = stubRoom({ roomId: "!b:server", name: "Backfill" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    const matrixEvent = {
      getId: () => "$old:server",
      getSender: () => "@alice:server",
      getRoomId: () => "!b:server",
      getType: () => "m.room.message",
      getTs: () => 1_000_000,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: "old" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => undefined,
      status: null,
    };
    client._emit(RoomEvent.Timeline, matrixEvent, room, true, false, {});

    const types = emit.mock.calls.map((c) => (c[0] as DataLayerEvent).type);
    expect(types).toContain("room.updated");
    expect(types).not.toContain("timeline.event");
  });

  it("emits timeline.event for a removed event (cancelled echo) so the page refetches", () => {
    // A cancelled outbound echo fires RoomEvent.Timeline with removed=true.
    // getTimeline no longer returns it, so we must emit timeline.event to
    // invalidate ["timeline", roomId] — otherwise the failed bubble lingers.
    const room = stubRoom({ roomId: "!r:server", name: "Removed" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    const matrixEvent = {
      getId: () => "$gone:server",
      getSender: () => "@alice:server",
      getRoomId: () => "!r:server",
      getType: () => "m.room.message",
      getTs: () => 1_000_000,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: "x" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => "chat-cancelled",
      status: "cancelled",
    };
    client._emit(RoomEvent.Timeline, matrixEvent, room, false, true, {});

    const types = emit.mock.calls.map((c) => (c[0] as DataLayerEvent).type);
    expect(types).toContain("room.updated");
    expect(types).toContain("timeline.event");
  });

  it("does not emit timeline.event for a removed non-message state event", () => {
    // A non-membership state event (m.room.name etc.) → eventToDto returns null, so no timeline
    // emit (nothing to render in the message page). Membership changes DO emit (separate test).
    const room = stubRoom({ roomId: "!r:server", name: "RemovedState" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    const matrixEvent = {
      getId: () => "$gonestate:server",
      getSender: () => "@alice:server",
      getRoomId: () => "!r:server",
      getType: () => "m.room.name",
      getTs: () => 1_000_000,
      isRedacted: () => false,
      getContent: () => ({ name: "Renamed" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => undefined,
      status: null,
    };
    client._emit(RoomEvent.Timeline, matrixEvent, room, false, true, {});

    const types = emit.mock.calls.map((c) => (c[0] as DataLayerEvent).type);
    expect(types).toContain("room.updated");
    expect(types).not.toContain("timeline.event");
  });

  it("does not emit timeline.event for non-message, non-membership state events (eventToDto returns null)", () => {
    // Non-membership state (m.room.topic etc.) flows through Timeline too; eventToDto drops it. We
    // want room.updated to still fire (state changed) but not pollute the per-timeline invalidation.
    const room = stubRoom({ roomId: "!s:server", name: "State" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    const matrixEvent = {
      getId: () => "$st:server",
      getSender: () => "@alice:server",
      getRoomId: () => "!s:server",
      getType: () => "m.room.topic",
      getTs: () => 1_000_000,
      isRedacted: () => false,
      getContent: () => ({ topic: "New topic" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => undefined,
      status: null,
    };
    client._emit(RoomEvent.Timeline, matrixEvent, room, false, false, {});

    const types = emit.mock.calls.map((c) => (c[0] as DataLayerEvent).type);
    expect(types).toContain("room.updated");
    expect(types).not.toContain("timeline.event");
  });

  it("DOES emit timeline.event for a membership change (m.room.member join)", () => {
    // Membership changes render as inline system notices, so they must reach the timeline live.
    const room = stubRoom({ roomId: "!m:server", name: "Members" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    const matrixEvent = {
      getId: () => "$join:server",
      getSender: () => "@bob:server",
      getRoomId: () => "!m:server",
      getType: () => "m.room.member",
      getStateKey: () => "@bob:server",
      getTs: () => 1_000_000,
      isRedacted: () => false,
      getContent: () => ({ membership: "join", displayname: "Bob" }),
      getPrevContent: () => ({}),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => undefined,
      status: null,
    };
    client._emit(RoomEvent.Timeline, matrixEvent, room, false, false, {});

    const timelineEvent = emit.mock.calls
      .map((c) => c[0] as DataLayerEvent)
      .find((e) => e.type === "timeline.event");
    expect(timelineEvent).toBeDefined();
    expect((timelineEvent as { event: { content: unknown } }).event.content).toMatchObject({
      kind: "membership",
      change: "joined",
      userId: "@bob:server",
    });
  });

  // Note: "emits room.updated on RoomEvent.Timeline" used to live here.
  // The new "emits both room.updated and timeline.event for a live
  // RoomEvent.Timeline" case above is strictly stronger — it asserts the
  // room.updated AND the timeline.event AND the DTO contents — so the
  // single-emit assertion would now drift out of date as we add more
  // cases that fire on the same Timeline event.

  it("ignores RoomEvent.Timeline when room is undefined (defensive)", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(RoomEvent.Timeline, {}, undefined, undefined, false, {});

    expect(emit).not.toHaveBeenCalled();
  });

  it("emits room.updated AND timeline.event on RoomEvent.LocalEchoUpdated (pending → sent transition)", () => {
    // Sequence: user sends → SDK fires Timeline (status SENDING), bridge
    // emits room.updated + timeline.event { status: "pending" }. Server
    // acks → SDK fires LocalEchoUpdated (status SENT), bridge emits
    // room.updated + timeline.event { status: "sent" }. The central
    // router invalidates ["timeline", roomId] on each, so the cached
    // page transitions from local echo to canonical entry without the
    // composer having to wire optimistic updates manually.
    const room = stubRoom({ roomId: "!le:server", name: "Echo" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    const ackedEcho = {
      getId: () => "$canonical:server",
      getSender: () => "@alice:server",
      getRoomId: () => "!le:server",
      getType: () => "m.room.message",
      getTs: () => 1_000_000,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: "hi" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => "chat-abc-123",
      status: "sent",
    };
    client._emit(RoomEvent.LocalEchoUpdated, ackedEcho, room, "local:txn", "sending");

    const types = emit.mock.calls.map((c) => (c[0] as DataLayerEvent).type);
    expect(types).toContain("room.updated");
    expect(types).toContain("timeline.event");

    const tlEmit = emit.mock.calls.find(
      (c) => (c[0] as DataLayerEvent).type === "timeline.event",
    )?.[0] as DataLayerEvent;
    if (tlEmit.type !== "timeline.event") throw new Error("type narrow");
    expect(tlEmit.event.txnId).toBe("chat-abc-123");
    expect(tlEmit.event.id).toBe("$canonical:server");
  });

  it("emits timeline.event with status='failed' on LocalEchoUpdated → NOT_SENT", () => {
    const room = stubRoom({ roomId: "!le:server", name: "Failed" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    const failedEcho = {
      getId: () => "$local:server",
      getSender: () => "@alice:server",
      getRoomId: () => "!le:server",
      getType: () => "m.room.message",
      getTs: () => 1_000_000,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: "hi" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getTxnId: () => "chat-xyz",
      status: "not_sent",
      error: { message: "M_FORBIDDEN: not allowed" },
    };
    client._emit(RoomEvent.LocalEchoUpdated, failedEcho, room, undefined, "sending");

    const tlEmit = emit.mock.calls.find(
      (c) => (c[0] as DataLayerEvent).type === "timeline.event",
    )?.[0] as DataLayerEvent;
    if (tlEmit.type !== "timeline.event") throw new Error("type narrow");
    expect(tlEmit.event.status).toBe("failed");
    expect(tlEmit.event.failure).toEqual({ reason: "M_FORBIDDEN: not allowed" });
    expect(tlEmit.event.txnId).toBe("chat-xyz");
  });

  it("emits room.updated on RoomEvent.Name (rename)", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(RoomEvent.Name, stubRoom({ roomId: "!n:server", name: "Renamed" }));

    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("emits room.updated on RoomEvent.Receipt (unread count changed)", () => {
    const room = stubRoom({ roomId: "!r:server", name: "Receipted" });
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(RoomEvent.Receipt, {}, room);

    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0] as DataLayerEvent;
    if (event.type !== "room.updated") throw new Error("expected room.updated");
    expect(event.roomId).toBe("!r:server");
  });

  it("emits room.updated on RoomStateEvent.Events (topic/avatar/encryption change)", () => {
    // RoomStateEvent.Events fires with RoomState which carries roomId;
    // the bridge resolves the Room via client.getRoom.
    const room = stubRoom({ roomId: "!s:server", name: "Has state" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    // A real MatrixEvent always answers getType(); the bridge reads it to tell
    // a power-level change from a topic edit.
    client._emit(
      RoomStateEvent.Events,
      { getType: () => "m.room.topic" },
      stubRoomState("!s:server"),
      null,
    );

    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0] as DataLayerEvent;
    if (event.type !== "room.updated") throw new Error("expected room.updated");
    expect(event.roomId).toBe("!s:server");
  });

  it('marks a power-level change as changed: "permissions"', () => {
    const room = stubRoom({ roomId: "!s:server", name: "Has state" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(
      RoomStateEvent.Events,
      { getType: () => "m.room.power_levels" },
      stubRoomState("!s:server"),
      null,
    );
    // Consumers gating on capabilities must be able to fail closed on exactly
    // this change, rather than on every topic edit.
    expect(emit).toHaveBeenCalledWith({
      type: "room.updated",
      roomId: "!s:server",
      changed: "permissions",
    });
  });

  it("skips RoomStateEvent.Events when getRoom returns null (defensive)", () => {
    // Race: state event fires before the Room enters the local store. Bail
    // rather than fabricate a half-empty DTO.
    const client = makeStubClient([]); // no rooms registered → getRoom returns null
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(RoomStateEvent.Events, {}, stubRoomState("!missing:server"), null);

    expect(emit).not.toHaveBeenCalled();
  });

  it("emits room.updated on RoomStateEvent.Members (memberCount change)", () => {
    const room = stubRoom({ roomId: "!m:server", name: "Members" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(RoomStateEvent.Members, {}, stubRoomState("!m:server"), {});

    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0] as DataLayerEvent;
    if (event.type !== "room.updated") throw new Error("expected room.updated");
    expect(event.roomId).toBe("!m:server");
  });

  it("attaches a per-room UnreadNotifications listener to rooms already in the client at bridge init", () => {
    // RoomEvent.UnreadNotifications is fired on the Room instance and is
    // not in the client-level RoomEvents union. Without per-room
    // listeners the badge goes stale; this confirms the bridge subscribes
    // at init time for every pre-existing Room.
    const room = stubRoom({ roomId: "!u:server", name: "Unread" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    expect(room._listenerCount(RoomEvent.UnreadNotifications)).toBe(1);

    room._emit(RoomEvent.UnreadNotifications);

    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0] as DataLayerEvent;
    if (event.type !== "room.updated") throw new Error("expected room.updated");
    expect(event.roomId).toBe("!u:server");
  });

  it("attaches a per-room UnreadNotifications listener to rooms added after init", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    const room = stubRoom({ roomId: "!late:server", name: "Joined later" });
    client._emit(ClientEvent.Room, room);

    // ClientEvent.Room emits room.updated once and also attaches the
    // per-room listener. Firing UnreadNotifications now reaches the bridge.
    expect(emit).toHaveBeenCalledTimes(1);
    room._emit(RoomEvent.UnreadNotifications);
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it("detaches the per-room UnreadNotifications listener on ClientEvent.DeleteRoom", () => {
    const room = stubRoom({ roomId: "!gone:server", name: "Departing" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    expect(room._listenerCount(RoomEvent.UnreadNotifications)).toBe(1);

    client._emit(ClientEvent.DeleteRoom, "!gone:server");
    expect(room._listenerCount(RoomEvent.UnreadNotifications)).toBe(0);

    // Late emits from the now-detached room must not reach the bridge.
    emit.mockClear();
    room._emit(RoomEvent.UnreadNotifications);
    expect(emit).not.toHaveBeenCalled();
  });

  it("does not double-attach if ClientEvent.Room fires for a room already tracked", () => {
    // Defensive: SDK *could* re-fire ClientEvent.Room for the same Room.
    // The bridge should not accumulate two listeners on it.
    const room = stubRoom({ roomId: "!dup:server", name: "Dup" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    client._emit(ClientEvent.Room, room);
    client._emit(ClientEvent.Room, room);

    expect(room._listenerCount(RoomEvent.UnreadNotifications)).toBe(1);
  });

  it("bridge detach removes every per-room listener", () => {
    const a = stubRoom({ roomId: "!a:server", name: "A" });
    const b = stubRoom({ roomId: "!b:server", name: "B" });
    const client = makeStubClient([a, b]);
    const detach = wireSdkEvents(client, vi.fn());

    expect(a._listenerCount(RoomEvent.UnreadNotifications)).toBe(1);
    expect(b._listenerCount(RoomEvent.UnreadNotifications)).toBe(1);

    detach();

    expect(a._listenerCount(RoomEvent.UnreadNotifications)).toBe(0);
    expect(b._listenerCount(RoomEvent.UnreadNotifications)).toBe(0);
  });

  it("emits account_data.updated carrying the event type on ClientEvent.AccountData", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    wireSdkEvents(client, emit);

    const accountDataEvent = {
      getType: () => "us.teambespin.chat.channel_sections",
    } as unknown as MatrixEvent;
    client._emit(ClientEvent.AccountData, accountDataEvent);

    expect(emit).toHaveBeenCalledWith({
      type: "account_data.updated",
      eventType: "us.teambespin.chat.channel_sections",
    } satisfies DataLayerEvent);
  });

  it("detach removes every listener it added (no leaks across login cycles)", () => {
    const client = makeStubClient();
    const emit = vi.fn();
    const detach = wireSdkEvents(client, emit);

    // Pre-check: bridge subscribed to each event type at least once.
    expect(client._listenerCount(ClientEvent.Sync)).toBe(1);
    expect(client._listenerCount(ClientEvent.AccountData)).toBe(1);
    expect(client._listenerCount(ClientEvent.Room)).toBe(1);
    expect(client._listenerCount(ClientEvent.DeleteRoom)).toBe(1);
    expect(client._listenerCount(RoomEvent.Timeline)).toBe(1);
    expect(client._listenerCount(RoomEvent.LocalEchoUpdated)).toBe(1);
    expect(client._listenerCount(RoomEvent.Name)).toBe(1);
    expect(client._listenerCount(RoomEvent.Receipt)).toBe(1);
    expect(client._listenerCount(RoomStateEvent.Events)).toBe(1);
    expect(client._listenerCount(RoomStateEvent.Members)).toBe(1);

    detach();

    expect(client._listenerCount(ClientEvent.Sync)).toBe(0);
    expect(client._listenerCount(ClientEvent.AccountData)).toBe(0);
    expect(client._listenerCount(ClientEvent.Room)).toBe(0);
    expect(client._listenerCount(ClientEvent.DeleteRoom)).toBe(0);
    expect(client._listenerCount(RoomEvent.Timeline)).toBe(0);
    expect(client._listenerCount(RoomEvent.LocalEchoUpdated)).toBe(0);
    expect(client._listenerCount(RoomEvent.Name)).toBe(0);
    expect(client._listenerCount(RoomEvent.Receipt)).toBe(0);
    expect(client._listenerCount(RoomStateEvent.Events)).toBe(0);
    expect(client._listenerCount(RoomStateEvent.Members)).toBe(0);

    // After detach, further emits no longer reach the bridge's emit.
    client._emit(ClientEvent.DeleteRoom, "!x:server");
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("wireSdkEvents outbound drain on reconnect", () => {
  // A failed local echo: status NOT_SENT, with an optional HTTP status on the
  // error to distinguish transient (no/5xx) from hard (4xx) failures.
  function failedEcho(opts: { txnId: string; httpStatus?: number }): MatrixEvent {
    return {
      getTxnId: () => opts.txnId,
      getId: () => `~!r:server:${opts.txnId}`,
      status: EventStatus.NOT_SENT,
      error: opts.httpStatus === undefined ? null : { httpStatus: opts.httpStatus },
    } as unknown as MatrixEvent;
  }

  function goOffline(client: ReturnType<typeof makeStubClient>) {
    client._emit(ClientEvent.Sync, SyncState.Stopped, SyncState.Syncing);
  }
  function goOnline(client: ReturnType<typeof makeStubClient>) {
    client._emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Stopped);
  }

  it("resends a transient-failed echo when sync recovers (offline → online)", () => {
    const echo = failedEcho({ txnId: "t1" }); // null error = connection failure
    const room = stubRoom({ roomId: "!r:server", liveEvents: [echo] });
    const resendEvent = vi.fn().mockResolvedValue(undefined);
    const client = makeStubClient([room], resendEvent);
    wireSdkEvents(client, vi.fn());

    goOffline(client);
    goOnline(client);

    expect(resendEvent).toHaveBeenCalledWith(echo, room);
  });

  it("resends an echo that failed with a 5xx (transient server error)", () => {
    const echo = failedEcho({ txnId: "t1", httpStatus: 502 });
    const room = stubRoom({ roomId: "!r:server", liveEvents: [echo] });
    const resendEvent = vi.fn().mockResolvedValue(undefined);
    const client = makeStubClient([room], resendEvent);
    wireSdkEvents(client, vi.fn());

    goOffline(client);
    goOnline(client);

    expect(resendEvent).toHaveBeenCalledWith(echo, room);
  });

  it("does NOT resend an echo that failed with a 4xx (hard failure)", () => {
    const echo = failedEcho({ txnId: "t1", httpStatus: 403 });
    const room = stubRoom({ roomId: "!r:server", liveEvents: [echo] });
    const resendEvent = vi.fn().mockResolvedValue(undefined);
    const client = makeStubClient([room], resendEvent);
    wireSdkEvents(client, vi.fn());

    goOffline(client);
    goOnline(client);

    expect(resendEvent).not.toHaveBeenCalled();
  });

  it("does not drain on the initial sync (null → online, never disconnected)", () => {
    const echo = failedEcho({ txnId: "t1" });
    const room = stubRoom({ roomId: "!r:server", liveEvents: [echo] });
    const resendEvent = vi.fn().mockResolvedValue(undefined);
    const client = makeStubClient([room], resendEvent);
    wireSdkEvents(client, vi.fn());

    client._emit(ClientEvent.Sync, SyncState.Prepared, null);

    expect(resendEvent).not.toHaveBeenCalled();
  });

  it("drains only once per disconnect (a second online without a new drop does not re-resend)", () => {
    const echo = failedEcho({ txnId: "t1" });
    const room = stubRoom({ roomId: "!r:server", liveEvents: [echo] });
    const resendEvent = vi.fn().mockResolvedValue(undefined);
    const client = makeStubClient([room], resendEvent);
    wireSdkEvents(client, vi.fn());

    goOffline(client);
    goOnline(client);
    // online → connecting → online without an offline in between: connecting is
    // not a disconnect, so no second drain.
    client._emit(ClientEvent.Sync, SyncState.Reconnecting, SyncState.Syncing);
    client._emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);

    expect(resendEvent).toHaveBeenCalledTimes(1);
  });

  it("ignores SENT events in the live timeline (only NOT_SENT echoes resend)", () => {
    const sent = {
      getTxnId: () => "t0",
      status: EventStatus.SENT,
      error: null,
    } as unknown as MatrixEvent;
    const echo = failedEcho({ txnId: "t1" });
    const room = stubRoom({ roomId: "!r:server", liveEvents: [sent, echo] });
    const resendEvent = vi.fn().mockResolvedValue(undefined);
    const client = makeStubClient([room], resendEvent);
    wireSdkEvents(client, vi.fn());

    goOffline(client);
    goOnline(client);

    expect(resendEvent).toHaveBeenCalledTimes(1);
    expect(resendEvent).toHaveBeenCalledWith(echo, room);
  });
});

describe("wireSdkEvents reactions", () => {
  function reactionEvent(id: string, key: string, status: EventStatus | null = null): MatrixEvent {
    return {
      getType: () => "m.reaction",
      getId: () => id,
      getSender: () => "@alice:agency.gov",
      isRedacted: () => false,
      status,
      getRelation: () => ({ rel_type: "m.annotation", event_id: "$target", key }),
    } as unknown as MatrixEvent;
  }

  function reactionEvents(client: MatrixClient & { _emit: (e: string, ...a: unknown[]) => void }) {
    const events: EventByType<"timeline.reaction">[] = [];
    return {
      events,
      attach: (cache: ReactionCache) =>
        wireSdkEvents(
          client,
          (e) => {
            if (e.type === "timeline.reaction") events.push(e);
          },
          cache,
        ),
    };
  }

  it("emits timeline.reaction when an m.reaction arrives on the timeline", () => {
    const room = stubRoom({ roomId: "!r:server" });
    const client = makeStubClient([room]);
    const { events, attach } = reactionEvents(client);
    attach(new ReactionCache());
    client._emit(RoomEvent.Timeline, reactionEvent("$r", "👍"), room, undefined, false);
    expect(events).toContainEqual({
      type: "timeline.reaction",
      roomId: "!r:server",
      eventId: "$target",
      reaction: { emoji: "👍", count: 1, userIds: ["@alice:agency.gov"], reactedByMe: true },
    });
  });

  it("emits timeline.reaction with count 0 when a reaction is redacted", () => {
    const room = stubRoom({ roomId: "!r:server" });
    const client = makeStubClient([room]);
    const { events, attach } = reactionEvents(client);
    attach(new ReactionCache());
    // Add first so the bridge learns the reaction → target mapping, then redact.
    client._emit(RoomEvent.Timeline, reactionEvent("$r", "👍"), room, undefined, false);
    const redaction = { event: { redacts: "$r" } } as unknown as MatrixEvent;
    client._emit(RoomEvent.Redaction, redaction, room);
    expect(events.at(-1)).toEqual({
      type: "timeline.reaction",
      roomId: "!r:server",
      eventId: "$target",
      reaction: { emoji: "👍", count: 0, userIds: [], reactedByMe: false },
    });
  });

  it("emits timeline.redaction when a non-reaction (message) is redacted", () => {
    const room = stubRoom({ roomId: "!r:server" });
    const client = makeStubClient([room]);
    const events: DataLayerEvent[] = [];
    wireSdkEvents(client, (e) => {
      events.push(e);
    });
    const redaction = { event: { redacts: "$msg" } } as unknown as MatrixEvent;
    client._emit(RoomEvent.Redaction, redaction, room);
    expect(events).toContainEqual({
      type: "timeline.redaction",
      roomId: "!r:server",
      eventId: "$msg",
    });
  });

  it("excludes a failed reaction echo from the count", () => {
    const room = stubRoom({ roomId: "!r:server" });
    const client = makeStubClient([room]);
    const { events, attach } = reactionEvents(client);
    attach(new ReactionCache());
    // Pending echo first (counted), then the SDK marks it NOT_SENT.
    client._emit(
      RoomEvent.Timeline,
      reactionEvent("$r", "👍", EventStatus.SENDING),
      room,
      undefined,
      false,
    );
    client._emit(
      RoomEvent.LocalEchoUpdated,
      reactionEvent("$r", "👍", EventStatus.NOT_SENT),
      room,
      "$r",
    );
    expect(events.at(-1)?.reaction).toEqual({
      emoji: "👍",
      count: 0,
      userIds: [],
      reactedByMe: false,
    });
  });

  it("seeds the cache from already-loaded reactions at attach (no bundled count)", () => {
    const cache = new ReactionCache();
    const loadedReaction = {
      getType: () => "m.reaction",
      getId: () => "$loaded",
      getSender: () => "@bob:agency.gov",
      isRedacted: () => false,
      status: null,
      getRelation: () => ({ rel_type: "m.annotation", event_id: "$target", key: "👍" }),
    } as unknown as MatrixEvent;
    const room = stubRoom({ roomId: "!r:server" });
    (room as unknown as { getUnfilteredTimelineSet: () => unknown }).getUnfilteredTimelineSet =
      () => ({ getLiveTimeline: () => ({ getEvents: () => [loadedReaction] }) });
    const client = makeStubClient([room]);
    wireSdkEvents(client, () => undefined, cache);
    // The loaded reaction is in the cache even though no /relations fetch ran and
    // the message carries no bundled annotation count.
    const entry = cache.entry("$target");
    expect(entry.reactions).toHaveLength(1);
    expect(entry.coveredKeys.has("👍")).toBe(true);
  });
});

describe("wireSdkEvents edits", () => {
  function editEvent(targetId: string, newBody: string): MatrixEvent {
    return {
      getType: () => "m.room.message",
      getId: () => "$edit",
      getSender: () => "@alice:agency.gov",
      isRedacted: () => false,
      status: null,
      getRelation: () => ({ rel_type: "m.replace", event_id: targetId }),
      getContent: () => ({
        msgtype: "m.text",
        body: `* ${newBody}`,
        "m.new_content": { msgtype: "m.text", body: newBody },
        "m.relates_to": { rel_type: "m.replace", event_id: targetId },
      }),
    } as unknown as MatrixEvent;
  }

  it("emits timeline.edit (not timeline.event) when an m.replace arrives on the timeline", () => {
    const room = stubRoom({ roomId: "!r:server" });
    const client = makeStubClient([room]);
    const events: DataLayerEvent[] = [];
    wireSdkEvents(client, (e) => {
      events.push(e);
    });
    client._emit(RoomEvent.Timeline, editEvent("$orig", "new text"), room, undefined, false);
    expect(events).toContainEqual({
      type: "timeline.edit",
      roomId: "!r:server",
      eventId: "$orig",
      newContent: { kind: "text", plain: "new text" },
    });
    expect(events.some((e) => e.type === "timeline.event")).toBe(false);
  });

  it("emits timeline.edit on a LocalEchoUpdated edit echo", () => {
    const room = stubRoom({ roomId: "!r:server" });
    const client = makeStubClient([room]);
    const events: DataLayerEvent[] = [];
    wireSdkEvents(client, (e) => {
      events.push(e);
    });
    client._emit(RoomEvent.LocalEchoUpdated, editEvent("$orig", "fixed"), room, "$edit");
    expect(events).toContainEqual({
      type: "timeline.edit",
      roomId: "!r:server",
      eventId: "$orig",
      newContent: { kind: "text", plain: "fixed" },
    });
  });
});

describe("wireSdkEvents — board comments", () => {
  const commentEvent = (type: string) => ({
    getId: () => "$c:server",
    getSender: () => "@alice:server",
    getRoomId: () => "!t:server",
    getType: () => type,
    getTs: () => 1_000_000,
    isRedacted: () => false,
    getContent: () => ({ board_id: "b1", node_id: "n1", body: "hi" }),
    getUnsigned: () => ({}),
    getRelation: () => null,
    replacingEvent: () => null,
    getTxnId: () => undefined,
    status: null,
  });

  const changesFor = (emit: ReturnType<typeof vi.fn>): (string | undefined)[] =>
    emit.mock.calls
      .map((c) => c[0] as DataLayerEvent)
      .filter((e) => e.type === "room.updated")
      .map((e) => (e as { changed?: string }).changed);

  it("signals a comment arriving unencrypted on the timeline", () => {
    const room = stubRoom({ roomId: "!t:server", name: "Live" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    client._emit(
      RoomEvent.Timeline,
      commentEvent("us.teambespin.chat.board_comment"),
      room,
      false,
      false,
      {},
    );

    // Both: the room list still wants its preview refreshed, and the board
    // surface needs a signal nothing else reacts to.
    expect(changesFor(emit)).toContain("comments");
    expect(changesFor(emit)).toContain("activity");
  });

  it("signals a comment only once its encrypted event is decrypted", () => {
    const room = stubRoom({ roomId: "!t:server", name: "Live" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    // As it arrives from sync: the real type is not visible yet.
    const encrypted = commentEvent("m.room.encrypted");
    client._emit(RoomEvent.Timeline, encrypted, room, false, false, {});
    expect(changesFor(emit)).not.toContain("comments");

    // Comments follow the ROOM's encryption, so in an encrypted room this is
    // the only moment the board surface can learn one arrived. Classifying
    // from the raw sync event would drop every comment in exactly the rooms
    // where the discussion is most sensitive.
    emit.mockClear();
    client._emit(MatrixEventEvent.Decrypted, commentEvent("us.teambespin.chat.board_comment"));

    expect(changesFor(emit)).toContain("comments");
  });

  it("says nothing about an ordinary message that decrypts", () => {
    const room = stubRoom({ roomId: "!t:server", name: "Live" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    wireSdkEvents(client, emit);
    emit.mockClear();

    client._emit(MatrixEventEvent.Decrypted, commentEvent("m.room.message"));

    // Every message in an encrypted room passes through here; treating them as
    // comments would re-read the timeline per message, which is the cost this
    // whole classification exists to avoid.
    expect(changesFor(emit)).not.toContain("comments");
  });

  it("stops signalling once the bridge is detached", () => {
    const room = stubRoom({ roomId: "!t:server", name: "Live" });
    const client = makeStubClient([room]);
    const emit = vi.fn();
    const detach = wireSdkEvents(client, emit);
    detach();
    emit.mockClear();

    client._emit(MatrixEventEvent.Decrypted, commentEvent("us.teambespin.chat.board_comment"));

    expect(emit).not.toHaveBeenCalled();
  });
});

describe("wireSdkEvents — what the held comment history is told", () => {
  const commentEvent = (type: string) => ({
    getId: () => "$c:server",
    getSender: () => "@alice:server",
    getRoomId: () => "!t:server",
    getType: () => type,
    getTs: () => 1_000_000,
    isRedacted: () => false,
    getContent: () => ({ board_id: "b1", node_id: "n1", body: "hi" }),
    getUnsigned: () => ({}),
    getRelation: () => null,
    replacingEvent: () => null,
    getTxnId: () => undefined,
    status: null,
  });

  /**
   * The signals, plus the order they landed in relative to the emits.
   *
   * The order is the point. A board surface re-lists BECAUSE of the emit, so a
   * history told afterwards is one the surface has already read past.
   */
  const signals = () => {
    const order: string[] = [];
    const changed = vi.fn((roomId: string) => order.push(`changed:${roomId}`));
    const keysArrived = vi.fn((roomId: string) => order.push(`keys:${roomId}`));
    const removed = vi.fn((roomId: string, eventId: string) =>
      order.push(`removed:${roomId}/${eventId}`),
    );
    const emit = vi.fn((event: DataLayerEvent) => {
      const changedField = (event as { changed?: string }).changed;
      return order.push(
        `emit:${event.type}${changedField === undefined ? "" : `:${changedField}`}`,
      );
    });
    return { comments: { changed, keysArrived, removed }, emit, order };
  };

  const roomKey = (type: string, content: Record<string, unknown>) => ({
    message: { type, content, sender: "@alice:server" },
    encryptionInfo: null,
  });

  it("tells the history a remote comment landed, before anyone else hears", () => {
    const room = stubRoom({ roomId: "!t:server", name: "Live" });
    const client = makeStubClient([room]);
    const s = signals();
    wireSdkEvents(client, s.emit, new ReactionCache(), s.comments);
    s.order.length = 0;

    client._emit(
      RoomEvent.Timeline,
      commentEvent("us.teambespin.chat.board_comment"),
      room,
      false,
      false,
      {},
    );

    // Only the LOCAL send path used to reach the cache, so a comment from
    // another user never got into a held history at all: the surface re-listed
    // and was served exactly what it already had.
    expect(s.comments.changed).toHaveBeenCalledWith("!t:server");
    expect(s.order.indexOf("changed:!t:server")).toBeLessThan(
      s.order.indexOf("emit:room.updated:comments"),
    );
  });

  it("tells the history when an encrypted comment finally decrypts", () => {
    const room = stubRoom({ roomId: "!t:server", name: "Live" });
    const client = makeStubClient([room]);
    const s = signals();
    wireSdkEvents(client, s.emit, new ReactionCache(), s.comments);

    // In an encrypted room this is the only moment the comment's real type is
    // visible; classifying from the raw sync event would drop every comment in
    // exactly the rooms where the discussion is most sensitive.
    client._emit(MatrixEventEvent.Decrypted, commentEvent("us.teambespin.chat.board_comment"));

    expect(s.comments.changed).toHaveBeenCalledWith("!t:server");
  });

  it("tells the history to walk again when a room key arrives", () => {
    const client = makeStubClient();
    const s = signals();
    wireSdkEvents(client, s.emit, new ReactionCache(), s.comments);
    s.order.length = 0;

    client._emit(
      ClientEvent.ReceivedToDeviceMessage,
      roomKey("m.room_key", { room_id: "!t:server", session_id: "s1" }),
    );

    // A room key is a TO-DEVICE message: it is in no room's timeline, so
    // without this listener nothing at all is emitted and a comment that
    // arrived before its key stays invisible until something unrelated happens
    // to the room. WALK, not top up — what the key made readable sits wherever
    // it already sat, on any page of any window already walked.
    expect(s.comments.keysArrived).toHaveBeenCalledWith("!t:server");
    expect(s.comments.changed).not.toHaveBeenCalled();
    expect(s.emit).toHaveBeenCalledWith({
      type: "room.updated",
      roomId: "!t:server",
      changed: "comments",
    });
    expect(s.order.indexOf("keys:!t:server")).toBeLessThan(
      s.order.indexOf("emit:room.updated:comments"),
    );
  });

  it("treats a forwarded room key the same way", () => {
    const client = makeStubClient();
    const s = signals();
    wireSdkEvents(client, s.emit, new ReactionCache(), s.comments);

    // Same session, reached by a different route — another of this user's
    // devices sharing what it holds. What it makes readable is just as old.
    client._emit(
      ClientEvent.ReceivedToDeviceMessage,
      roomKey("m.forwarded_room_key", { room_id: "!t:server", session_id: "s1" }),
    );

    expect(s.comments.keysArrived).toHaveBeenCalledWith("!t:server");
  });

  it("says nothing for a to-device message that carries no room key", () => {
    const client = makeStubClient();
    const s = signals();
    wireSdkEvents(client, s.emit, new ReactionCache(), s.comments);

    // Verification traffic, key requests, secret sharing — every device-to-
    // device message the account exchanges passes through here, and re-walking
    // a room's history for each would be a crawl per to-device round trip.
    client._emit(
      ClientEvent.ReceivedToDeviceMessage,
      roomKey("m.key.verification.request", { room_id: "!t:server" }),
    );

    expect(s.comments.keysArrived).not.toHaveBeenCalled();
    expect(s.emit).not.toHaveBeenCalled();
  });

  it("ignores a room key that names no room", () => {
    const client = makeStubClient();
    const s = signals();
    wireSdkEvents(client, s.emit, new ReactionCache(), s.comments);

    // Another device's message, so the content is untrusted: without this the
    // walk would be filed against the string "undefined".
    client._emit(ClientEvent.ReceivedToDeviceMessage, roomKey("m.room_key", { session_id: "s1" }));

    expect(s.comments.keysArrived).not.toHaveBeenCalled();
    expect(s.emit).not.toHaveBeenCalled();
  });

  it("tells the history a redacted event is gone", () => {
    const room = stubRoom({ roomId: "!t:server", name: "Live" });
    const client = makeStubClient([room]);
    const s = signals();
    wireSdkEvents(client, s.emit, new ReactionCache(), s.comments);
    s.order.length = 0;

    client._emit(RoomEvent.Redaction, { event: { redacts: "$gone:server" } }, room);

    // A comment-only top-up cannot infer a deletion: it fetches the recent end
    // and MERGES, so an event simply absent from what comes back is
    // indistinguishable from one outside the range it asked for. The redacted
    // comment would sit on the board until the session ended.
    expect(s.comments.removed).toHaveBeenCalledWith("!t:server", "$gone:server");
    expect(s.order.indexOf("removed:!t:server/$gone:server")).toBeLessThan(
      s.order.indexOf("emit:timeline.redaction"),
    );
  });

  it("stops telling it anything once the bridge is detached", () => {
    const client = makeStubClient();
    const s = signals();
    const detach = wireSdkEvents(client, s.emit, new ReactionCache(), s.comments);

    expect(client._listenerCount(ClientEvent.ReceivedToDeviceMessage)).toBe(1);
    detach();
    expect(client._listenerCount(ClientEvent.ReceivedToDeviceMessage)).toBe(0);

    client._emit(
      ClientEvent.ReceivedToDeviceMessage,
      roomKey("m.room_key", { room_id: "!t:server" }),
    );

    // A retired session's keys must not repair the next account's histories.
    expect(s.comments.keysArrived).not.toHaveBeenCalled();
  });
});
