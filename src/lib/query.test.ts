import { describe, it, expect, vi } from "vitest";
import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import { createCaptureSink, createLogger } from "./log";
import { QUERY_KEYS, STALE_TIMES, createQueryClient, installDataLayerEventHandlers } from "./query";

describe("STALE_TIMES", () => {
  it("matches the design spec values", () => {
    expect(STALE_TIMES.list).toBe(5 * 60_000);
    expect(STALE_TIMES.detail).toBe(30_000);
    expect(STALE_TIMES.timeline).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("createQueryClient", () => {
  it("returns a fresh instance each call so tests do not share cache", () => {
    const a = createQueryClient();
    const b = createQueryClient();
    expect(a).not.toBe(b);
  });

  it("applies the conservative detail staleTime by default", () => {
    const client = createQueryClient();
    const defaults = client.getDefaultOptions();
    expect(defaults.queries?.staleTime).toBe(STALE_TIMES.detail);
  });

  it("disables TanStack-side retries so the data layer's retry policy is the only retry layer", () => {
    const client = createQueryClient();
    const defaults = client.getDefaultOptions();
    expect(defaults.queries?.retry).toBe(false);
    expect(defaults.mutations?.retry).toBe(false);
  });

  it("disables refetchOnWindowFocus — freshness is driven by data-layer events", () => {
    const client = createQueryClient();
    expect(client.getDefaultOptions().queries?.refetchOnWindowFocus).toBe(false);
  });
});

describe("installDataLayerEventHandlers", () => {
  it("invalidates the session query when a session.state event fires", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "session.state", state: "online" });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.session });
  });

  it("detaches every handler when the returned unsubscribe is called", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const unsub = installDataLayerEventHandlers(dataLayer, client);
    unsub();
    dataLayer.simulate({ type: "session.state", state: "offline" });

    expect(invalidate).not.toHaveBeenCalled();
  });

  it("invalidates regardless of the specific session.state variant", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "session.state", state: "connecting" });
    dataLayer.simulate({
      type: "session.state",
      state: "error",
      error: { code: "NotAuthenticated", message: "expired", recoverable: false },
    });

    // Each variant invalidates the session (session.state also refreshes the
    // encryption key); assert the session key fired once per event, robust to the
    // other keys the handler refreshes.
    const sessionInvalidations = invalidate.mock.calls.filter(
      ([arg]) => (arg as { queryKey?: readonly unknown[] }).queryKey?.[0] === "session",
    ).length;
    expect(sessionInvalidations).toBe(2);
  });

  it("emits a structured log entry per session.state event when a logger is provided", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const captureSink = createCaptureSink();
    const logger = createLogger({ sinks: [captureSink] });

    installDataLayerEventHandlers(dataLayer, client, logger);
    dataLayer.simulate({ type: "session.state", state: "online" });
    dataLayer.simulate({ type: "session.state", state: "offline" });

    expect(captureSink.entries).toHaveLength(2);
    expect(captureSink.entries[0]?.payload).toMatchObject({
      event: "session.state",
      state: "online",
    });
    expect(captureSink.entries[1]?.payload).toMatchObject({
      event: "session.state",
      state: "offline",
    });
  });

  it("logs room.updated, room.removed, and timeline.reaction when a logger is provided", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const captureSink = createCaptureSink();
    const logger = createLogger({ sinks: [captureSink] });

    installDataLayerEventHandlers(dataLayer, client, logger);
    dataLayer.simulate({
      type: "room.updated",
      roomId: "!r:server",
    });
    dataLayer.simulate({ type: "room.removed", roomId: "!r:server" });
    dataLayer.simulate({
      type: "timeline.reaction",
      roomId: "!r:server",
      eventId: "$e",
      reaction: { emoji: "👍", count: 1, userIds: ["@a:s"], reactedByMe: true },
    });

    const events = captureSink.entries.map((e) => (e.payload as { event?: string }).event);
    expect(events).toContain("room.updated");
    expect(events).toContain("room.removed");
    expect(events).toContain("timeline.reaction");
  });

  it("is a no-op for logging when no logger is provided (logger is optional)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    // No logger argument — must not throw.
    installDataLayerEventHandlers(dataLayer, client);
    expect(() => {
      dataLayer.simulate({ type: "session.state", state: "online" });
    }).not.toThrow();
  });

  it("invalidates the rooms query family when a room.updated event fires", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "room.updated",
      roomId: "!r:server",
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.rooms });
  });

  it("also invalidates the per-room detail key on room.updated (open RoomView refreshes)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "room.updated",
      roomId: "!r:server",
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.room("!r:server") });
  });

  it("also invalidates the open timeline on room.updated (native sync's only refresh signal)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "room.updated", roomId: "!r:server" });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.timeline("!r:server") });
  });

  it("also invalidates the members + powerLevels keys on room.updated (open info panel refreshes)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "room.updated",
      roomId: "!r:server",
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.members("!r:server") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.bannedMembers("!r:server") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.powerLevels("!r:server") });
  });

  it("invalidates both the session-wide and room-scoped audit keys on audit.emitted", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "audit.emitted",
      entry: {
        ts: "2026-06-25T00:00:00.000Z",
        version: 1,
        requestId: "r1",
        actor: { userId: "@me:server", deviceId: "DEV1" },
        action: "ban_member",
        result: "success",
        sessionId: "s1",
        prevHash: "sha256:0",
        target: { roomId: "!r:server" },
      },
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.auditLog(null) });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.auditLog("!r:server") });
  });

  it("invalidates only the session-wide audit key when the entry has no room target", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "audit.emitted",
      entry: {
        ts: "2026-06-25T00:00:00.000Z",
        version: 1,
        requestId: "r2",
        actor: { userId: "@me:server", deviceId: "DEV1" },
        action: "login",
        result: "success",
        sessionId: "s1",
        prevHash: "sha256:0",
      },
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.auditLog(null) });
    // No room target → no room-scoped invalidation. The only auditLog invalidate
    // is the session-wide one.
    const auditCalls = invalidate.mock.calls.filter(
      (c) => Array.isArray(c[0]?.queryKey) && c[0].queryKey[0] === "auditLog",
    );
    expect(auditCalls).toHaveLength(1);
  });

  it("also invalidates the invites query on room.updated (a new invite arrives as a room)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "room.updated",
      roomId: "!r:server",
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.invites });
  });

  it("also invalidates the spaces + spaceTree queries on room.updated", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "room.updated",
      roomId: "!eng:server",
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.spaces });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.spaceTree("!eng:server") });
  });

  it("narrows invalidation for an 'activity' room.updated (message/unread)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "room.updated", roomId: "!r:server", changed: "activity" });

    // The room list + that room's detail update (re-sort / unread / preview)…
    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.rooms });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.room("!r:server") });
    // …but the room-state families are NOT churned at message rate.
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.members("!r:server") });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.powerLevels("!r:server") });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.spaces });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.invites });
  });

  it("invalidates the rooms query family when a room.removed event fires", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "room.removed", roomId: "!gone:server" });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.rooms });
  });

  it("also invalidates the invites query on room.removed (decline drops the invite)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "room.removed", roomId: "!gone:server" });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.invites });
  });

  it("also invalidates the per-room detail key on room.removed", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "room.removed", roomId: "!gone:server" });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.room("!gone:server") });
  });

  it("drops room-scoped caches (timeline/members/powerLevels) on room.removed", () => {
    // Regression: leaving then rejoining the same id must not reuse stale data.
    // The timeline matters most — staleTime: Infinity means an invalidate alone
    // could leave a page that never refetches.
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    installDataLayerEventHandlers(dataLayer, client);

    const roomId = "!gone:server";
    // Seed as the hooks would — the timeline key carries the page limit.
    client.setQueryData([...QUERY_KEYS.timeline(roomId), 50], {
      roomId,
      events: [],
      prevCursor: null,
      nextCursor: null,
    });
    client.setQueryData(QUERY_KEYS.members(roomId), []);
    client.setQueryData(QUERY_KEYS.bannedMembers(roomId), []);
    client.setQueryData(QUERY_KEYS.powerLevels(roomId), {
      defaultUserLevel: 0,
      events: {},
      users: {},
      redact: 50,
      ownLevel: 0,
    });

    dataLayer.simulate({ type: "room.removed", roomId });

    expect(client.getQueryData([...QUERY_KEYS.timeline(roomId), 50])).toBeUndefined();
    expect(client.getQueryData(QUERY_KEYS.members(roomId))).toBeUndefined();
    expect(client.getQueryData(QUERY_KEYS.bannedMembers(roomId))).toBeUndefined();
    expect(client.getQueryData(QUERY_KEYS.powerLevels(roomId))).toBeUndefined();
  });

  it("QUERY_KEYS.room(id) returns the stable detail key shape", () => {
    // Pinning this so a future refactor (e.g. moving to a Map key shape)
    // becomes a TS / test change that surfaces every consumer.
    expect(QUERY_KEYS.room("!r:server")).toEqual(["room", "!r:server"]);
  });

  it("QUERY_KEYS.timeline(id) returns the stable per-room timeline key", () => {
    expect(QUERY_KEYS.timeline("!r:server")).toEqual(["timeline", "!r:server"]);
  });

  it("invalidates the per-room timeline key on timeline.event", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "timeline.event",
      roomId: "!r:server",
      event: {
        id: "$e:server",
        roomId: "!r:server",
        senderId: "@alice:s",
        senderDisplayName: "Alice",
        ts: 1_000_000,
        content: { kind: "text", plain: "hi" },
        reactions: [],
        status: "sent",
      },
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.timeline("!r:server") });
  });

  it("invalidates the per-room timeline key on timeline.redaction", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "timeline.redaction", roomId: "!r:server", eventId: "$e:server" });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.timeline("!r:server") });
  });

  it("invalidates the per-room timeline key on timeline.edit", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "timeline.edit",
      roomId: "!r:server",
      eventId: "$e:server",
      newContent: { kind: "text", plain: "edited" },
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.timeline("!r:server") });
  });

  it("invalidates the per-room timeline key on timeline.reaction", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "timeline.reaction",
      roomId: "!r:server",
      eventId: "$e:server",
      reaction: { emoji: "👍", count: 1, userIds: ["@alice:s"], reactedByMe: true },
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.timeline("!r:server") });
  });

  it("does not invalidate the rooms or session keys on timeline.event (key isolation)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "timeline.event",
      roomId: "!r:server",
      event: {
        id: "$e:server",
        roomId: "!r:server",
        senderId: "@alice:s",
        senderDisplayName: "Alice",
        ts: 1_000_000,
        content: { kind: "text", plain: "hi" },
        reactions: [],
        status: "sent",
      },
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.timeline("!r:server") });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.rooms });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.session });
  });

  it("does not invalidate the rooms key on session.state (key isolation)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "session.state", state: "online" });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.session });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.rooms });
  });

  it("invalidates the per-room typing key on typing.changed (and nothing else)", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "typing.changed",
      roomId: "!r:server",
      userIds: ["@alice:s"],
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.typing("!r:server") });
    // Typing is high-frequency: it must NOT churn the room list, detail, or
    // timeline queries (key isolation).
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.rooms });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.room("!r:server") });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.timeline("!r:server") });
  });

  it("invalidates channelSections on a matching account_data.updated", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({
      type: "account_data.updated",
      eventType: "us.teambespin.chat.channel_sections",
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: QUERY_KEYS.channelSections });
  });

  it("ignores an account_data.updated for an unrelated event type", () => {
    const dataLayer = new InMemoryDataLayer();
    const client = createQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    installDataLayerEventHandlers(dataLayer, client);
    dataLayer.simulate({ type: "account_data.updated", eventType: "m.push_rules" });

    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: QUERY_KEYS.channelSections });
  });
});
