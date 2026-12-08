import { describe, it, expect } from "vitest";
import { ClientEvent, RoomEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { BOARD_COMMENT_EVENT_TYPE } from "@chat/contracts/boards/parse";
import { WebDataLayer } from "./WebDataLayer";

/**
 * What the web layer accepts off the wire as a board comment.
 *
 * `events_default` is 0, so anyone in the room may send one, and every field
 * here comes from another client. The shared parser covers the content; the
 * TIMESTAMP is the one that does not go through it, and it is what board-kit's
 * listing order is built on.
 */

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

/** A comment as `/messages` returns it — the shape the window crawl reads. */
const commentEvent = (eventId: string, ts: number) => ({
  event_id: eventId,
  sender: "@alice:agency.gov",
  origin_server_ts: ts,
  type: BOARD_COMMENT_EVENT_TYPE,
  content: { board_id: "b1", node_id: "n1", body: `body of ${eventId}` },
});

const layerOver = (events: ReturnType<typeof commentEvent>[]) => {
  const room = {
    roomId: "!r:agency.gov",
    // Empty, so nothing reaches the assertions except through the crawl below.
    getLiveTimeline: () => ({ getEvents: () => [] }),
    hasEncryptionStateEvent: () => false,
  } as unknown as Room;
  const client = {
    getRoom: () => room,
    // One page, and no continuation — so the window reaches the room's start.
    createMessagesRequest: () => Promise.resolve({ chunk: events }),
    decryptEventIfNeeded: () => Promise.resolve(undefined),
  } as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => client });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = client;
  internal.session = SESSION;
  return layer;
};

describe("WebDataLayer.listBoardComments", () => {
  it("returns a well-formed comment", async () => {
    const layer = layerOver([commentEvent("$ok", 1_760_000_000_000)]);
    expect((await layer.listBoardComments("!r:agency.gov")).comments.map((c) => c.eventId)).toEqual(
      ["$ok"],
    );
  });

  it("takes in a sent comment ONCE, never its local echo as well", async () => {
    // The echo carries a TEMPORARY id, and this cache snapshots ids rather
    // than holding the SDK's event objects — so an echo captured here stayed
    // under its placeholder id while the SDK replaced it in place, and the
    // real event then arrived as a SECOND comment. Two in the thread, one on
    // the server; signing out "fixed" it, which is what a cache-only
    // duplicate looks like.
    const live: {
      id: string;
      ts: number;
      status: string | null;
    }[] = [];
    const room = {
      roomId: "!r:agency.gov",
      getLiveTimeline: () => ({
        getEvents: () =>
          live.map((e) => ({
            getType: () => BOARD_COMMENT_EVENT_TYPE,
            getId: () => e.id,
            getSender: () => "@me:agency.gov",
            getTs: () => e.ts,
            isRedacted: () => false,
            getContent: () => ({ board_id: "b1", node_id: "n1", body: "mine" }),
            status: e.status,
          })),
      }),
      hasEncryptionStateEvent: () => false,
    } as unknown as Room;
    const client = {
      getRoom: () => room,
      createMessagesRequest: () => Promise.resolve({ chunk: [] }),
      decryptEventIfNeeded: () => Promise.resolve(undefined),
      sendEvent: () => {
        // The SDK's own sequence: the echo appears immediately under a
        // placeholder id, and the confirmed event replaces it in place.
        live.push({ id: "~!r:agency.gov:txn-1", ts: 1_760_000_000_001, status: "sending" });
        return Promise.resolve({ event_id: "$real" });
      },
    } as unknown as MatrixClient;
    const layer = new WebDataLayer({ createClient: () => client });
    const internal = layer as unknown as {
      client: MatrixClient | null;
      session: SessionDTO | null;
    };
    internal.client = client;
    internal.session = SESSION;

    await layer.listBoardComments("!r:agency.gov");
    await layer.sendBoardComment("!r:agency.gov", { boardId: "b1", nodeId: "n1", body: "mine" });
    // A room update while the echo is still pending: the cache tops up here,
    // and taking the echo would freeze its placeholder id.
    (layer as unknown as { markCommentsStale: (roomId: string) => void }).markCommentsStale(
      "!r:agency.gov",
    );
    await Promise.resolve();

    // The echo is replaced in place by the confirmed event, exactly as the
    // SDK does it.
    live[0] = { id: "$real", ts: 1_760_000_000_001, status: null };
    (layer as unknown as { markCommentsStale: (roomId: string) => void }).markCommentsStale(
      "!r:agency.gov",
    );
    await Promise.resolve();

    expect((await layer.listBoardComments("!r:agency.gov")).comments.map((c) => c.eventId)).toEqual(
      ["$real"],
    );
  });

  it("drops one whose timestamp the comment order cannot compare", async () => {
    const layer = layerOver([
      commentEvent("$huge", Number.MAX_SAFE_INTEGER + 2),
      commentEvent("$nan", Number.NaN),
      commentEvent("$fraction", 1.5),
      commentEvent("$negative", -1),
      commentEvent("$ok", 1_760_000_000_000),
    ]);

    // Outside the finite safe range the order stops being total: two distinct
    // timestamps subtract to zero, `NaN` compares false against everything, and
    // a comment with no fixed place in the history breaks the paging boundary
    // that is defined as a position in it.
    expect((await layer.listBoardComments("!r:agency.gov")).comments.map((c) => c.eventId)).toEqual(
      ["$ok"],
    );
  });
});

/** Mirrors `PAGES_PER_WINDOW` in the layer: what one "load older" step walks. */
const WINDOW_PAGES = 5;

describe("WebDataLayer comment history", () => {
  /** A room whose `/messages` hands back the given pages in order. */
  const paged = (pages: { chunk: unknown[]; end?: string }[]) => {
    const requests: (string | null)[] = [];
    let index = 0;
    const room = {
      roomId: "!r:agency.gov",
      getLiveTimeline: () => ({ getEvents: () => [] }),
      hasEncryptionStateEvent: () => false,
    } as unknown as Room;
    const client = {
      getRoom: () => room,
      createMessagesRequest: (_roomId: string, token: string | null) => {
        requests.push(token);
        const page = pages[index] ?? { chunk: [] };
        index += 1;
        return Promise.resolve(page);
      },
      decryptEventIfNeeded: () => Promise.resolve(undefined),
      leave: () => Promise.resolve(undefined),
    } as unknown as MatrixClient;
    const layer = new WebDataLayer({ createClient: () => client });
    const internal = layer as unknown as {
      client: MatrixClient | null;
      session: SessionDTO | null;
    };
    internal.client = client;
    internal.session = SESSION;
    return { layer, requests };
  };

  /**
   * A window's worth of pages, each offering the next.
   *
   * Sized to the layer's own window rather than to one page: a "load older"
   * step walks several `/messages` pages, because in an encrypted room the
   * server cannot pick comments out of ordinary traffic.
   */
  const aWindowOf = (comments: unknown[]) =>
    Array.from({ length: WINDOW_PAGES }, (_unused, i) => ({
      chunk: i === 0 ? comments : [],
      end: `t${String(i + 1)}`,
    }));

  it("does not claim to reach the start while the server offers more", async () => {
    const { layer } = paged(aWindowOf([commentEvent("$b", 2)]));

    const held = await layer.listBoardComments("!r:agency.gov");

    // The window ran out of BUDGET, not out of history. Reporting complete here
    // is what licenses "No comments here yet" over a live discussion.
    expect(held.comments.map((c) => c.eventId)).toEqual(["$b"]);
    expect(held.complete).toBe(false);
  });

  it("walks one window further back on request", async () => {
    const { layer, requests } = paged([
      ...aWindowOf([commentEvent("$b", 2)]),
      // The next window reaches the start: nothing older offered.
      { chunk: [commentEvent("$a", 1)] },
    ]);
    await layer.listBoardComments("!r:agency.gov");

    const older = await layer.loadOlderBoardComments("!r:agency.gov");

    // Continued from the server's own token, and now at the start.
    expect(older.comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
    expect(older.complete).toBe(true);
    expect(requests).toEqual([null, "t1", "t2", "t3", "t4", "t5"]);
  });

  it("holds what it walked rather than re-walking it", async () => {
    const { layer, requests } = paged([{ chunk: [commentEvent("$a", 1)] }]);
    await layer.listBoardComments("!r:agency.gov");
    await layer.listBoardComments("!r:agency.gov");

    // The board surface asks on every refresh, and a walk per ask would fetch
    // the room's history again for comments already held.
    expect(requests).toHaveLength(1);
  });

  it("forgets a room the user leaves", async () => {
    const { layer, requests } = paged([
      { chunk: [commentEvent("$a", 1)] },
      { chunk: [commentEvent("$a", 1)] },
    ]);
    await layer.listBoardComments("!r:agency.gov");

    await layer.leaveRoom("!r:agency.gov");
    await layer.listBoardComments("!r:agency.gov");

    // Held comments are room content. Keeping them past a leave means the user
    // still reads a discussion they no longer have access to.
    expect(requests).toHaveLength(2);
  });

  it("forgets everything at logout", async () => {
    const { layer, requests } = paged([
      { chunk: [commentEvent("$a", 1)] },
      { chunk: [commentEvent("$a", 1)] },
    ]);
    await layer.listBoardComments("!r:agency.gov");

    await layer.logout().catch(() => undefined);
    // Signed in again, as a different account would be.
    const internal = layer as unknown as {
      client: MatrixClient | null;
      session: SessionDTO | null;
    };
    internal.client = (layer as unknown as { createClient: () => MatrixClient }).createClient();
    internal.session = SESSION;
    await layer.listBoardComments("!r:agency.gov");

    // A different account signing in next would otherwise read the previous
    // one's discussions straight out of memory.
    expect(requests).toHaveLength(2);
  });
});

describe("WebDataLayer comment history — staying current", () => {
  it("includes a comment sent after the history was already held", async () => {
    // The timeline the client is already syncing, which is the top-up source.
    const live: ReturnType<typeof commentEvent>[] = [];
    const room = {
      roomId: "!r:agency.gov",
      getLiveTimeline: () => ({
        getEvents: () =>
          live.map((raw) => ({
            getType: () => raw.type,
            getId: () => raw.event_id,
            getSender: () => raw.sender,
            getTs: () => raw.origin_server_ts,
            isRedacted: () => false,
            getContent: () => raw.content,
            // Server-confirmed, as the SDK reports one: the cache admits
            // only these, so the double has to say which it is.
            status: null,
          })),
      }),
      hasEncryptionStateEvent: () => false,
    } as unknown as Room;
    const client = {
      getRoom: () => room,
      // The window walk found one comment and reached the room's start.
      createMessagesRequest: () =>
        Promise.resolve({ chunk: [commentEvent("$old", 1_760_000_000_000)] }),
      decryptEventIfNeeded: () => Promise.resolve(undefined),
      sendEvent: (_roomId: string, _type: string, content: Record<string, unknown>) => {
        live.push({
          event_id: "$new",
          sender: "@me:agency.gov",
          origin_server_ts: 1_760_000_000_001,
          type: BOARD_COMMENT_EVENT_TYPE,
          content: content as ReturnType<typeof commentEvent>["content"],
        });
        return Promise.resolve({ event_id: "$new" });
      },
    } as unknown as MatrixClient;
    const layer = new WebDataLayer({ createClient: () => client });
    const internal = layer as unknown as {
      client: MatrixClient | null;
      session: SessionDTO | null;
    };
    internal.client = client;
    internal.session = SESSION;

    expect((await layer.listBoardComments("!r:agency.gov")).comments.map((c) => c.eventId)).toEqual(
      ["$old"],
    );
    await layer.sendBoardComment("!r:agency.gov", { boardId: "b1", nodeId: "n1", body: "mine" });

    // The history serves what it HOLDS, and the comment just sent is not in it.
    // Without being told the room moved on, the writer looks at a thread
    // without their own comment in it until something else happens to it.
    expect((await layer.listBoardComments("!r:agency.gov")).comments.map((c) => c.eventId)).toEqual(
      ["$old", "$new"],
    );
  });
});

/**
 * The comment history and the room's own traffic, wired together.
 *
 * These go through the SDK bridge rather than calling the cache, because the
 * wiring IS what is under test: everything below was already true of the cache
 * in isolation and false of the layer, which heard about none of it.
 */
describe("WebDataLayer comment history — what the room's own traffic does to it", () => {
  const ROOM_ID = "!r:agency.gov";

  /** A comment as it sits in the live timeline — the top-up's source. */
  const liveComment = (raw: ReturnType<typeof commentEvent>) => ({
    getId: () => raw.event_id,
    getSender: () => raw.sender,
    getRoomId: () => ROOM_ID,
    getType: () => raw.type,
    getTs: () => raw.origin_server_ts,
    isRedacted: () => false,
    getContent: () => raw.content,
    getUnsigned: () => ({}),
    getRelation: () => null,
    replacingEvent: () => null,
    getTxnId: () => undefined,
    status: null,
  });

  /**
   * A signed-in layer with the SDK bridge attached over a room that really
   * pages: every `/messages` request offers a fresh continuation, so the walk
   * stops on its page budget rather than on the room's start and the DEPTH a
   * rebuild has to restore is observable.
   */
  const wired = () => {
    const requests: (string | null)[] = [];
    /** What a page returns, by request index. */
    const chunks = new Map<number, unknown[]>();
    const live: ReturnType<typeof liveComment>[] = [];
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    const room = {
      roomId: ROOM_ID,
      getLiveTimeline: () => ({ getEvents: () => live }),
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({ getEvents: () => [] }) }),
      findEventById: () => null,
      getMember: () => null,
      hasEncryptionStateEvent: () => false,
      on() {
        return this;
      },
      off() {
        return this;
      },
    } as unknown as Room;

    const client = {
      baseUrl: "https://chat.agency.gov",
      getUserId: () => SESSION.userId,
      getRoom: () => room,
      getRooms: () => [room],
      createMessagesRequest: (_roomId: string, token: string | null) => {
        const index = requests.length;
        requests.push(token);
        return Promise.resolve({
          chunk: chunks.get(index) ?? [],
          end: `t${String(index + 1)}`,
        });
      },
      decryptEventIfNeeded: () => Promise.resolve(undefined),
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
    } as unknown as MatrixClient;

    const layer = new WebDataLayer({ createClient: () => client });
    const internal = layer as unknown as {
      client: MatrixClient | null;
      session: SessionDTO | null;
    };
    internal.client = client;
    internal.session = SESSION;
    layer.attachForTest(client);

    return {
      layer,
      requests,
      chunks,
      live,
      room,
      fire: (event: string, ...args: unknown[]) => {
        for (const handler of listeners.get(event) ?? []) handler(...args);
      },
    };
  };

  it("takes in a comment another user posted", async () => {
    const w = wired();
    w.chunks.set(0, [commentEvent("$old", 1_760_000_000_000)]);
    expect((await w.layer.listBoardComments(ROOM_ID)).comments.map((c) => c.eventId)).toEqual([
      "$old",
    ]);

    // Someone else comments. Only the LOCAL send path used to reach the cache,
    // so a remote comment never got into a held history at all: the board
    // surface re-listed on the event and was served what it already had.
    const remote = commentEvent("$theirs", 1_760_000_000_001);
    w.live.push(liveComment(remote));
    w.fire(RoomEvent.Timeline, liveComment(remote), w.room, false, false, {});

    expect((await w.layer.listBoardComments(ROOM_ID)).comments.map((c) => c.eventId)).toEqual([
      "$old",
      "$theirs",
    ]);
  });

  it("drops a comment that was redacted", async () => {
    const w = wired();
    w.chunks.set(0, [commentEvent("$a", 1_760_000_000_000), commentEvent("$b", 1_760_000_000_001)]);
    await w.layer.listBoardComments(ROOM_ID);

    w.fire(RoomEvent.Redaction, { event: { redacts: "$a" } }, w.room);

    // A comment-only top-up cannot infer a deletion: it fetches the recent end
    // and merges, so an event simply absent from what comes back is
    // indistinguishable from one outside the range it asked for. Without this
    // the deleted comment stays on the board until the session ends.
    expect((await w.layer.listBoardComments(ROOM_ID)).comments.map((c) => c.eventId)).toEqual([
      "$b",
    ]);
  });

  it("walks every window again when a room key arrives", async () => {
    const w = wired();
    await w.layer.listBoardComments(ROOM_ID);
    await w.layer.loadOlderBoardComments(ROOM_ID);
    const walked = w.requests.length;
    // The comment that was there all along and could not be read — in the
    // second window, which no top-up ever revisits.
    w.chunks.set(walked + WINDOW_PAGES + 1, [commentEvent("$wasUnreadable", 1_760_000_000_000)]);

    w.fire(ClientEvent.ReceivedToDeviceMessage, {
      message: { type: "m.room_key", content: { room_id: ROOM_ID }, sender: "@alice:agency.gov" },
      encryptionInfo: null,
    });

    const after = await w.layer.listBoardComments(ROOM_ID);
    // From the NEWEST end, and as deep as the reader had paged. Re-reading the
    // newest page instead leaves the recovered comment behind a continuation
    // the walk went past two windows ago.
    expect(w.requests[walked]).toBeNull();
    expect(w.requests).toHaveLength(walked + 2 * WINDOW_PAGES);
    expect(after.comments.map((c) => c.eventId)).toEqual(["$wasUnreadable"]);
  });
});
