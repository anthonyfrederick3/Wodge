import { describe, it, expect, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

// Build a WebDataLayer with an injected fake client already "logged in".
// `client` is a hand-built partial; we cast once via `as unknown as MatrixClient`.
function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

function fakeRoomWithEvent(eventId: string) {
  return {
    roomId: "!r:agency.gov",
    findEventById: (id: string) => (id === eventId ? { getId: () => eventId } : null),
  };
}

function signedOutLayer() {
  return new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
}

describe("WebDataLayer.addReaction", () => {
  it("rejects empty emoji with InvalidInput", async () => {
    const layer = loggedInLayer({ getRoom: () => null, getUserId: () => SESSION.userId });
    await expect(layer.addReaction("!r:agency.gov", "$e", "")).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("rejects with NotAuthenticated when no client is set", async () => {
    await expect(signedOutLayer().addReaction("!r:agency.gov", "$e", "👍")).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });

  it("rejects an unknown event with NotFound", async () => {
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$other"),
      getUserId: () => SESSION.userId,
    });
    await expect(layer.addReaction("!r:agency.gov", "$missing", "👍")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("rejects whitespace-only emoji with InvalidInput", async () => {
    const layer = loggedInLayer({ getRoom: () => null, getUserId: () => SESSION.userId });
    await expect(layer.addReaction("!r:agency.gov", "$e", "   ")).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("sends an m.reaction with the annotation relation", async () => {
    const sendEvent = vi.fn().mockResolvedValue({ event_id: "$r" });
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$e"),
      getUserId: () => SESSION.userId,
      sendEvent,
      // No existing reactions → the dup guard lets the send through.
      relations: vi.fn().mockResolvedValue({ events: [], nextBatch: null }),
    });
    await layer.addReaction("!r:agency.gov", "$e", "👍");
    expect(sendEvent).toHaveBeenCalledWith("!r:agency.gov", "m.reaction", {
      "m.relates_to": { rel_type: "m.annotation", event_id: "$e", key: "👍" },
    });
  });

  it("is a no-op when the user already reacted with that emoji", async () => {
    const sendEvent = vi.fn().mockResolvedValue({ event_id: "$r" });
    const relations = vi.fn().mockResolvedValue({
      events: [
        {
          getId: () => "$mine",
          getSender: () => SESSION.userId,
          isRedacted: () => false,
          getRelation: () => ({ key: "👍" }),
        },
      ],
      nextBatch: null,
    });
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$e"),
      getUserId: () => SESSION.userId,
      sendEvent,
      relations,
    });
    await layer.addReaction("!r:agency.gov", "$e", "👍");
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it("translates an SDK send failure into a clean NetworkError", async () => {
    const sendEvent = vi.fn().mockRejectedValue(new Error("offline"));
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$e"),
      getUserId: () => SESSION.userId,
      sendEvent,
      relations: vi.fn().mockResolvedValue({ events: [], nextBatch: null }),
    });
    await expect(layer.addReaction("!r:agency.gov", "$e", "👍")).rejects.toMatchObject({
      code: "NetworkError",
      message: "Couldn't add this reaction.",
    });
  });

  it("translates a /relations dup-guard lookup failure into a clean NetworkError", async () => {
    const sendEvent = vi.fn();
    const relations = vi.fn().mockRejectedValue(new Error("offline"));
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$e"),
      getUserId: () => SESSION.userId,
      sendEvent,
      relations,
    });
    await expect(layer.addReaction("!r:agency.gov", "$e", "👍")).rejects.toMatchObject({
      code: "NetworkError",
      message: "Couldn't add this reaction.",
    });
    expect(sendEvent).not.toHaveBeenCalled();
  });
});

describe("WebDataLayer.removeReaction", () => {
  it("redacts every matching self reaction", async () => {
    const redactEvent = vi.fn().mockResolvedValue({});
    const reactionView = (id: string, sender: string) => ({
      getId: () => id,
      getSender: () => sender,
      isRedacted: () => false,
      getRelation: () => ({ key: "👍" }),
    });
    const relations = vi.fn().mockResolvedValue({
      events: [
        reactionView("$r1", "@alice:agency.gov"),
        reactionView("$r2", "@alice:agency.gov"),
        reactionView("$r3", "@bob:agency.gov"),
      ],
      nextBatch: null,
    });
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$e"),
      getUserId: () => "@alice:agency.gov",
      redactEvent,
      relations,
    });
    await layer.removeReaction("!r:agency.gov", "$e", "👍");
    expect(redactEvent.mock.calls.map((c) => c[1] as string)).toEqual(["$r1", "$r2"]);
  });

  it("rejects empty or whitespace-only emoji with InvalidInput", async () => {
    const layer = loggedInLayer({ getRoom: () => null, getUserId: () => SESSION.userId });
    await expect(layer.removeReaction("!r:agency.gov", "$e", "")).rejects.toMatchObject({
      code: "InvalidInput",
    });
    await expect(layer.removeReaction("!r:agency.gov", "$e", "  ")).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("translates an SDK redact failure into a clean NetworkError", async () => {
    const redactEvent = vi.fn().mockRejectedValue(new Error("offline"));
    const relations = vi.fn().mockResolvedValue({
      events: [
        {
          getId: () => "$mine",
          getSender: () => "@alice:agency.gov",
          isRedacted: () => false,
          getRelation: () => ({ key: "👍" }),
        },
      ],
      nextBatch: null,
    });
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$e"),
      getUserId: () => "@alice:agency.gov",
      redactEvent,
      relations,
    });
    await expect(layer.removeReaction("!r:agency.gov", "$e", "👍")).rejects.toMatchObject({
      code: "NetworkError",
      message: "Couldn't remove this reaction.",
    });
  });

  it("translates a /relations lookup failure into a clean NetworkError", async () => {
    const redactEvent = vi.fn();
    const relations = vi.fn().mockRejectedValue(new Error("offline"));
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$e"),
      getUserId: () => "@alice:agency.gov",
      redactEvent,
      relations,
    });
    await expect(layer.removeReaction("!r:agency.gov", "$e", "👍")).rejects.toMatchObject({
      code: "NetworkError",
      message: "Couldn't remove this reaction.",
    });
    expect(redactEvent).not.toHaveBeenCalled();
  });

  it("rejects with NotAuthenticated when no client is set", async () => {
    await expect(
      signedOutLayer().removeReaction("!r:agency.gov", "$e", "👍"),
    ).rejects.toMatchObject({
      code: "NotAuthenticated",
    });
  });

  it("paginates /relations across pages when redacting", async () => {
    const redactEvent = vi.fn().mockResolvedValue({});
    const reactionView = (id: string, sender: string) => ({
      getId: () => id,
      getSender: () => sender,
      isRedacted: () => false,
      getRelation: () => ({ key: "👍" }),
    });
    const relations = vi
      .fn()
      .mockResolvedValueOnce({
        events: [reactionView("$r1", "@alice:agency.gov")],
        nextBatch: "p2",
      })
      .mockResolvedValueOnce({
        events: [reactionView("$r2", "@alice:agency.gov")],
        nextBatch: null,
      });
    const layer = loggedInLayer({
      getRoom: () => fakeRoomWithEvent("$e"),
      getUserId: () => "@alice:agency.gov",
      redactEvent,
      relations,
    });
    await layer.removeReaction("!r:agency.gov", "$e", "👍");
    // Second call carried the `from` cursor from page 1's nextBatch.
    expect(relations.mock.calls[1]?.[4]).toEqual({ from: "p2" });
    expect(redactEvent.mock.calls.map((c) => c[1] as string)).toEqual(["$r1", "$r2"]);
  });
});

describe("WebDataLayer.getTimeline reaction hydration", () => {
  it("hydrates reacted messages from paginated /relations and aggregates", async () => {
    const messageEvent = {
      getId: () => "$m",
      getSender: () => "@bob:agency.gov",
      getRoomId: () => "!r:agency.gov",
      getType: () => "m.room.message",
      isRedacted: () => false,
      getTs: () => 1000,
      getTxnId: () => undefined,
      status: null,
      getContent: () => ({ msgtype: "m.text", body: "hi" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getServerAggregatedRelation: () => ({ chunk: [{ type: "m.reaction", key: "👍", count: 1 }] }),
    };
    const reactionChild = (id: string, sender: string) => ({
      getType: () => "m.reaction",
      getId: () => id,
      getSender: () => sender,
      isRedacted: () => false,
      status: null,
      getRelation: () => ({ rel_type: "m.annotation", event_id: "$m", key: "👍" }),
    });
    const relations = vi
      .fn()
      .mockResolvedValueOnce({
        events: [reactionChild("$r1", "@alice:agency.gov")],
        nextBatch: "p2",
      })
      .mockResolvedValueOnce({
        events: [reactionChild("$r2", "@bob:agency.gov")],
        nextBatch: null,
      });
    const room = {
      roomId: "!r:agency.gov",
      getLiveTimeline: () => ({ getEvents: () => [messageEvent], getPaginationToken: () => null }),
      getMember: () => null,
    };
    const layer = loggedInLayer({
      getRoom: () => room,
      getUserId: () => "@alice:agency.gov",
      relations,
    });
    const page = await layer.getTimeline("!r:agency.gov", null, 50);
    // Both relation pages were fetched (the second carried the `from` cursor).
    expect(relations).toHaveBeenCalledTimes(2);
    expect(relations.mock.calls[1]?.[4]).toEqual({ from: "p2" });
    // Aggregated to 2 distinct users, with reactedByMe true (alice reacted).
    expect(page.events[0]?.reactions).toEqual([
      {
        emoji: "👍",
        count: 2,
        userIds: ["@alice:agency.gov", "@bob:agency.gov"],
        reactedByMe: true,
      },
    ]);
  });

  it("skips hydration for messages with no bundled annotations", async () => {
    const plain = {
      getId: () => "$m",
      getSender: () => "@bob:agency.gov",
      getRoomId: () => "!r:agency.gov",
      getType: () => "m.room.message",
      isRedacted: () => false,
      getTs: () => 1000,
      getTxnId: () => undefined,
      status: null,
      getContent: () => ({ msgtype: "m.text", body: "hi" }),
      getUnsigned: () => ({}),
      getRelation: () => null,
      replacingEvent: () => null,
      getServerAggregatedRelation: () => undefined,
    };
    const relations = vi.fn();
    const room = {
      roomId: "!r:agency.gov",
      getLiveTimeline: () => ({ getEvents: () => [plain], getPaginationToken: () => null }),
      getMember: () => null,
    };
    const layer = loggedInLayer({
      getRoom: () => room,
      getUserId: () => "@alice:agency.gov",
      relations,
    });
    const page = await layer.getTimeline("!r:agency.gov", null, 50);
    expect(relations).not.toHaveBeenCalled();
    expect(page.events[0]?.reactions).toEqual([]);
  });
});

describe("WebDataLayer reaction-cache lifecycle", () => {
  it("clears cached reaction state on teardown (no cross-session carryover)", async () => {
    const layer = loggedInLayer({
      getUserId: () => SESSION.userId,
      stopClient: () => undefined,
      logout: () => Promise.resolve({}),
    });
    layer.reactionCache.seedReaction("$target", {
      reactionId: "$r1",
      sender: "@alice:agency.gov",
      key: "👍",
      pending: false,
    });
    layer.reactionCache.markComplete("$target");
    expect(layer.reactionCache.entry("$target").reactions).toHaveLength(1);

    await layer.logout();

    // The next session starts from an empty cache — reaction state (who
    // reacted to what) is session-scoped like every other cache on the layer.
    expect(layer.reactionCache.entry("$target").reactions).toHaveLength(0);
    expect(layer.reactionCache.entry("$target").complete).toBe(false);
  });
});
