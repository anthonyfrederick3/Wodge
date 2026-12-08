import { runCommentStoreConformance } from "@board-kit/contracts/conformance";
import type { CommentPage } from "@board-kit/contracts";
import type { BoardCommentEventDTO } from "@chat/contracts/dtos/rooms";
import { boardCommentWire, parseBoardCommentContent } from "@chat/contracts/boards/parse";
import { createMatrixCommentStore, type CommentStoreDeps } from "./comments";

/**
 * The Matrix store against the SHARED contract.
 *
 * The same suite board-kit's in-memory store runs. That is the point: the two
 * are tested against fakes of each other everywhere else, so this is the only
 * thing stopping them from agreeing on nothing.
 *
 * The world below is a fake ROOM TIMELINE, not a fake store — it appends what
 * it is given and hands it back, as a room does. Every comment goes through the
 * real wire encoder and the real parser on the way, so a shape the adapters
 * would reject is rejected here too. Everything the suite checks is therefore
 * decided by `comments.ts`, not by the fake.
 */

const ROOM = "!r:example.org";

/** One room's board-comment timeline, shared by every author in the world. */
const fakeRoom = () => {
  const events: BoardCommentEventDTO[] = [];
  const watchers = new Set<() => void>();
  let sequence = 0;
  let reads = 0;

  const notify = (): void => {
    for (const handler of [...watchers]) {
      if (!watchers.has(handler)) continue;
      try {
        handler();
      } catch {
        // A broken listener must not undo a send that has already happened.
      }
    }
  };

  const depsFor = (author: string): CommentStoreDeps => ({
    // A copy per call, as a real adapter returns from its own parse.
    listBoardComments: () => {
      reads += 1;
      return Promise.resolve({
        comments: events.map((event) => ({ ...event, content: { ...event.content } })),
        complete: true,
        canExtend: false,
      });
    },
    // This fake IS the room's whole history, so it is already at the start —
    // and the port asks for the same answer rather than a refusal.
    loadOlderComments: () => {
      reads += 1;
      return Promise.resolve({
        comments: events.map((event) => ({ ...event, content: { ...event.content } })),
        complete: true,
        canExtend: false,
      });
    },

    sendBoardComment: (roomId, content) => {
      if (roomId !== ROOM) return Promise.reject(new Error(`Unexpected room: ${roomId}`));
      // Through the real encoder and the real parser: whatever a store sends
      // has to survive the round trip every adapter performs.
      const parsed = parseBoardCommentContent(boardCommentWire(content));
      if (!parsed) return Promise.reject(new Error("Malformed comment content"));
      sequence += 1;
      const eventId = `$c${String(sequence)}:example.org`;
      events.push({ eventId, sender: author, ts: sequence, content: parsed });
      notify();
      return Promise.resolve(eventId);
    },

    watchRoom: (_roomId, handler) => {
      watchers.add(handler);
      return () => {
        watchers.delete(handler);
      };
    },
  });

  return {
    depsFor,
    /** Ordinary room traffic: the room stirred, but no comment was sent. */
    stir: notify,
    reads: () => reads,
    watcherCount: () => watchers.size,

    /**
     * Comments sharing ONE `origin_server_ts`, appended newest-id first.
     *
     * Exactly what a homeserver produces for a burst of writes: the timestamp
     * has millisecond resolution and no uniqueness guarantee, and `/messages`
     * hands events back in the order the room holds them, not in the order the
     * contract lists them.
     */
    atOneInstant: (boardId: string, nodeId: string, count: number) => {
      sequence += 1;
      const at = sequence;
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) {
        sequence += 1;
        ids.push(`$c${String(sequence)}:example.org`);
      }
      for (const eventId of [...ids].reverse()) {
        events.push({
          eventId,
          sender: "@alice:example.org",
          ts: at,
          content: { boardId, nodeId, body: `posted at ${String(at)}` },
        });
      }
      notify();
      return Promise.resolve(ids);
    },
  };
};

runCommentStoreConformance("createMatrixCommentStore", () => {
  const room = fakeRoom();
  return {
    as: (author: string) => createMatrixCommentStore(room.depsFor(author), ROOM),
    atOneInstant: room.atOneInstant,
  };
});

describe("createMatrixCommentStore — what only the Matrix shape decides", () => {
  it("treats a board id as opaque", async () => {
    const room = fakeRoom();
    const store = createMatrixCommentStore(room.depsFor("@alice:example.org"), ROOM);

    // The catalogue encodes a room in its ids, but this store already knows its
    // room. Decoding would add a second place to keep that convention — and
    // would reject the plain ids the shared contract is written against.
    const commentId = await store.post("plain-id", "n1", "still works");
    expect((await store.list("plain-id")).comments.map((c) => c.commentId)).toEqual([commentId]);
  });

  it("orders comments sharing a timestamp by event id", async () => {
    // A real server stamps `origin_server_ts` in milliseconds, so two comments
    // posted together share one. Without a tiebreak the order is whatever the
    // sort happened to do, and the contract requires a stable oldest-first.
    const listed: BoardCommentEventDTO[] = [
      {
        eventId: "$b:example.org",
        sender: "@alice:example.org",
        ts: 1000,
        content: { boardId: "b1", nodeId: "n1", body: "second" },
      },
      {
        eventId: "$a:example.org",
        sender: "@alice:example.org",
        ts: 1000,
        content: { boardId: "b1", nodeId: "n1", body: "first" },
      },
    ];
    const store = createMatrixCommentStore(
      {
        listBoardComments: () =>
          Promise.resolve({ comments: listed, complete: true, canExtend: false }),
        loadOlderComments: () =>
          Promise.resolve({ comments: listed, complete: true, canExtend: false }),
        sendBoardComment: () => Promise.reject(new Error("not used")),
        watchRoom: () => () => undefined,
      },
      ROOM,
    );

    expect((await store.list("b1")).comments.map((c) => c.body)).toEqual(["first", "second"]);
  });

  /** The cursor of a page that must have one. */
  const continues = (page: CommentPage): string => {
    if (page.reach !== "more") throw new Error(`expected more, got ${page.reach}`);
    return page.cursor;
  };

  describe("a source that does not reach the start of the room's history", () => {
    const held = (count: number) =>
      Array.from({ length: count }, (_unused, i) => ({
        eventId: `$c${String(i)}:example.org`,
        sender: "@alice:example.org",
        ts: 1000 + i,
        content: { boardId: "b1", nodeId: "n1", body: `comment ${String(i)}` },
      }));

    /**
     * `count` comments held, from a source that says its answer is short and
     * CANNOT extend — the native layer until its pagination lands.
     */
    const windowed = (count: number) =>
      createMatrixCommentStore(
        {
          listBoardComments: () =>
            Promise.resolve({ comments: held(count), complete: false, canExtend: false }),
          // Asked for more and gives back the same: a source with no paging.
          loadOlderComments: () =>
            Promise.resolve({ comments: held(count), complete: false, canExtend: false }),
          sendBoardComment: () => Promise.reject(new Error("not used")),
          watchRoom: () => () => undefined,
        },
        ROOM,
      );

    it("says its reach is unknown for a source that cannot page", async () => {
      const page = await windowed(3).list("b1");

      // The source states it is neither at the start nor able to reach it, so
      // there is nothing to offer and nothing to discover by asking.
      expect(page.comments).toHaveLength(3);
      expect(page.reach).toBe("unknown");
    });

    it("does not re-deliver comments across a window that held none of this board's", async () => {
      const at = (eventId: string, ts: number, boardId: string) => ({
        eventId,
        sender: "@alice:example.org",
        ts,
        content: { boardId, nodeId: "n1", body: `${eventId} on ${boardId}` },
      });
      // Each step reaches further back through the ROOM. The middle one adds
      // only another board's comment, which is ordinary: a window is a window
      // of the room's messages, not of this board's comments.
      const windows = [
        [at("$b", 20, "b1")],
        [at("$x", 15, "b2"), at("$b", 20, "b1")],
        [at("$a", 10, "b1"), at("$x", 15, "b2"), at("$b", 20, "b1")],
      ];
      let step = 0;
      const source = () =>
        Promise.resolve({
          comments: windows[step] ?? [],
          complete: step >= 2,
          canExtend: step < 2,
        });
      const store = createMatrixCommentStore(
        {
          listBoardComments: source,
          loadOlderComments: () => {
            step += 1;
            return source();
          },
          sendBoardComment: () => Promise.reject(new Error("not used")),
          watchRoom: () => () => undefined,
        },
        ROOM,
      );

      const first = await store.list("b1");
      expect(first.comments.map((c) => c.commentId)).toEqual(["$b"]);

      const second = await store.list("b1", continues(first));
      expect(second.comments).toEqual([]);

      const third = await store.list("b1", continues(second));

      // Only the newly reached comment. Losing the anchor across the empty page
      // restarts from the newest end, and `$b` — already delivered in the first
      // page — comes back a second time.
      expect(third.comments.map((c) => c.commentId)).toEqual(["$a"]);
    });

    it("keeps offering while a step back adds no comments for this board", async () => {
      // The case a comment COUNT gets wrong. A step back through an encrypted
      // room is several pages of ordinary traffic: the server's continuation
      // advances and nothing this board cares about comes with it.
      let steps = 0;
      const store = createMatrixCommentStore(
        {
          listBoardComments: () =>
            Promise.resolve({ comments: held(2), complete: false, canExtend: true }),
          loadOlderComments: () => {
            steps += 1;
            // Walked a window; no board comments in it, but more room to walk.
            return Promise.resolve({ comments: held(2), complete: false, canExtend: true });
          },
          sendBoardComment: () => Promise.reject(new Error("not used")),
          watchRoom: () => () => undefined,
        },
        ROOM,
      );

      const first = await store.list("b1");
      expect(first.reach).toBe("more");
      const second = await store.list("b1", continues(first));

      // Reading "nothing new arrived" as "cannot page" would take the control
      // away here and strand every comment behind the quiet stretch.
      expect(steps).toBe(1);
      expect(second.comments).toEqual([]);
      expect(second.reach).toBe("more");
    });

    /** Comments `from`..`to`, oldest first, as a source holding that range. */
    const range = (from: number, to: number) =>
      Array.from({ length: to - from }, (_unused, i) => ({
        eventId: `$c${String(from + i)}:example.org`,
        sender: "@alice:example.org",
        ts: 1000 + from + i,
        content: { boardId: "b1", nodeId: "n1", body: `comment ${String(from + i)}` },
      }));

    it("pages what a source hands back after being extended", async () => {
      // A source that reaches further BACK each time it is asked — the web
      // layer, walking `/messages` one window per step.
      let windows = 1;
      const source = () =>
        Promise.resolve(
          windows === 1
            ? { comments: range(60, 120), complete: false, canExtend: true }
            : { comments: range(0, 120), complete: true, canExtend: false },
        );
      const store = createMatrixCommentStore(
        {
          listBoardComments: source,
          loadOlderComments: () => {
            windows = 2;
            return source();
          },
          sendBoardComment: () => Promise.reject(new Error("not used")),
          watchRoom: () => () => undefined,
        },
        ROOM,
      );

      const first = await store.list("b1");
      expect(first.comments).toHaveLength(50);
      expect(first.reach).toBe("more");
      // Not asked yet: the reader has only opened the thread.
      expect(windows).toBe(1);

      const second = await store.list("b1", continues(first));

      // Ten comments were left below the first page, so this page needed the
      // source — and got a further window of it.
      expect(windows).toBe(2);
      expect(second.comments).toHaveLength(50);
      expect(second.reach).toBe("more");

      const third = await store.list("b1", continues(second));
      expect(third.comments.map((c) => c.commentId)).toEqual(range(0, 20).map((c) => c.eventId));
      expect(third.reach).toBe("start");
    });

    it("reaches the start when the source has walked the whole room", async () => {
      const store = createMatrixCommentStore(
        {
          listBoardComments: () =>
            Promise.resolve({ comments: [], complete: true, canExtend: false }),
          loadOlderComments: () =>
            Promise.resolve({ comments: [], complete: true, canExtend: false }),
          sendBoardComment: () => Promise.reject(new Error("not used")),
          watchRoom: () => () => undefined,
        },
        ROOM,
      );

      // The SAME held comments, a different claim about them — the store must
      // take that from its source and not from what it can see.
      expect((await store.list("b1")).reach).toBe("start");
    });
  });

  it("stays quiet through ordinary room traffic", async () => {
    const room = fakeRoom();
    const store = createMatrixCommentStore(room.depsFor("@alice:example.org"), ROOM);
    let notified = 0;
    store.subscribe("b1", () => {
      notified += 1;
    });
    // A message, a receipt, a topic change: Matrix can only say "this room
    // changed", and in a busy room that is constant. Passing it straight
    // through would re-render every open thread per message.
    room.stir();
    await Promise.resolve();
    await Promise.resolve();

    expect(notified).toBe(0);
  });

  it("reads the room once per signal, however many boards are watched", async () => {
    const room = fakeRoom();
    const store = createMatrixCommentStore(room.depsFor("@alice:example.org"), ROOM);
    store.subscribe("b1", () => undefined);
    store.subscribe("b2", () => undefined);
    store.subscribe("b3", () => undefined);
    const before = room.reads();

    room.stir();
    await Promise.resolve();
    await Promise.resolve();

    // One timeline serves every board in the room, so one read answers for all
    // of them. A read per subscriber would multiply the room's traffic by the
    // number of open threads.
    expect(room.reads() - before).toBe(1);
  });

  it("stops watching the room once the last board unsubscribes", () => {
    const room = fakeRoom();
    const store = createMatrixCommentStore(room.depsFor("@alice:example.org"), ROOM);
    const stopOne = store.subscribe("b1", () => undefined);
    const stopTwo = store.subscribe("b2", () => undefined);
    expect(room.watcherCount()).toBe(1);

    stopOne();
    expect(room.watcherCount()).toBe(1);
    stopTwo();

    // A leaked room watch is silent: it just keeps reading the timeline for a
    // surface nobody is showing.
    expect(room.watcherCount()).toBe(0);
  });
});
