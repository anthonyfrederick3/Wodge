import { describe, it, expect, vi } from "vitest";
import type { BoardCommentEventDTO } from "@chat/contracts/dtos/rooms";
import {
  createCommentHistory,
  type CommentHistory,
  type CommentHistoryDeps,
  type CommentWindow,
} from "./comment-history";

/**
 * Everything that can go wrong between "fetch a window of a room's comments"
 * and "hand the board layer a history it can page".
 *
 * What this holds becomes a page, and a page states its own reach — so a
 * partial history reported as reaching the room's start is a discussion the
 * user is told does not exist, and a stale one is a comment that never arrives.
 */

const ROOM = "!r:example.org";
const OTHER = "!other:example.org";

const comment = (eventId: string, ts: number, body = eventId): BoardCommentEventDTO => ({
  eventId,
  sender: "@alice:example.org",
  ts,
  content: { boardId: "b1", nodeId: "n1", body },
});

/** A loader whose calls can be held open and released individually. */
const gated = () => {
  const pending: {
    resolve: (events: BoardCommentEventDTO[]) => void;
    reject: (e: Error) => void;
  }[] = [];
  const calls = { all: 0, recent: 0, older: 0 };
  const aborts: boolean[] = [];
  const make =
    (kind: "all" | "recent" | "older") =>
    (_roomId: string, signal: AbortSignal): Promise<readonly BoardCommentEventDTO[]> => {
      calls[kind] += 1;
      const index = aborts.length;
      aborts.push(false);
      signal.addEventListener("abort", () => {
        aborts[index] = true;
      });
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    };
  const window = make("all");
  const older = make("older");
  const deps: CommentHistoryDeps = {
    // The gated loaders answer with comments alone; a window that reaches the
    // room's start is what these tests assert about, so no continuation.
    loadWindow: async (roomId, _windows, signal) => ({ comments: await window(roomId, signal) }),
    loadOlder: async (roomId, _token, signal) => ({ comments: await older(roomId, signal) }),
    loadRecent: make("recent"),
  };
  return {
    deps,
    calls,
    aborted: (index: number) => aborts[index] === true,
    settle: (index: number, events: BoardCommentEventDTO[]) => pending[index]?.resolve(events),
    fail: (index: number, error: Error) => pending[index]?.reject(error),
  };
};

/** A loader that answers immediately with a fixed history. */
const immediate = (byRoom: Record<string, BoardCommentEventDTO[]>) => {
  const calls = { all: 0, recent: 0 };
  const deps: CommentHistoryDeps = {
    loadWindow: (roomId) => {
      calls.all += 1;
      return Promise.resolve({ comments: byRoom[roomId] ?? [] });
    },
    loadOlder: () => Promise.reject(new Error("this fixture's window reaches the start")),
    loadRecent: (roomId) => {
      calls.recent += 1;
      return Promise.resolve(byRoom[roomId] ?? []);
    },
  };
  return { deps, calls };
};

/** A loader answering from fixed windows, newest first. */
const windowed = (windows: { comments: BoardCommentEventDTO[]; next?: string }[]) => {
  const asked: (string | undefined)[] = [];
  const at = (token: string | undefined) => {
    asked.push(token);
    const index = token === undefined ? 0 : Number(token);
    return Promise.resolve(windows[index] ?? { comments: [] });
  };
  const deps: CommentHistoryDeps = {
    loadWindow: () => at(undefined),
    loadOlder: (_roomId, token) => at(token),
    loadRecent: () => Promise.resolve([]),
  };
  return { deps, asked };
};

describe("createCommentHistory", () => {
  it("paginates once and serves later reads from what it holds", async () => {
    const { deps, calls } = immediate({ [ROOM]: [comment("$a", 1), comment("$b", 2)] });
    const history = createCommentHistory(deps);

    expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
    await history.read(ROOM);
    await history.read(ROOM);

    // The board surface asks on every refresh. A window walk per ask would
    // fetch the room's history again for comments already held.
    expect(calls.all).toBe(1);
  });

  it("returns comments oldest first, with a stable tiebreak", async () => {
    const { deps } = immediate({
      [ROOM]: [comment("$c", 2), comment("$a", 1), comment("$b", 2)],
    });
    const history = createCommentHistory(deps);
    expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$a", "$b", "$c"]);
  });

  it("breaks a tie the way the comment port does", async () => {
    // Event ids are base64, so both cases occur. `localeCompare` puts "a"
    // before "A" and a codepoint comparison puts "A" first — the port's order
    // is the codepoint one, and this cache feeds pages whose BOUNDARY is a
    // position in that order. Two different answers to one tie means the
    // paging layer's boundary is not where it thinks it is.
    const { deps } = immediate({ [ROOM]: [comment("$a", 1), comment("$A", 1)] });
    const history = createCommentHistory(deps);
    expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$A", "$a"]);
  });

  it("keeps rooms apart", async () => {
    const { deps } = immediate({ [ROOM]: [comment("$a", 1)], [OTHER]: [comment("$z", 1)] });
    const history = createCommentHistory(deps);
    expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$a"]);
    expect((await history.read(OTHER)).comments.map((c) => c.eventId)).toEqual(["$z"]);
  });

  describe("concurrent bootstraps", () => {
    it("collapses simultaneous reads into one crawl", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);

      const first = history.read(ROOM);
      const second = history.read(ROOM);
      g.settle(0, [comment("$a", 1)]);

      // Two board surfaces mounting together must not paginate the same
      // history twice for the same answer.
      expect(g.calls.all).toBe(1);
      expect((await first).comments.map((c) => c.eventId)).toEqual(["$a"]);
      expect((await second).comments.map((c) => c.eventId)).toEqual(["$a"]);
    });

    it("crawls again for a room read after the first crawl finished", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const first = history.read(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await first;

      await history.read(ROOM);

      expect(g.calls.all).toBe(1);
    });
  });

  describe("what a finished crawl may overwrite", () => {
    it("tops itself up for a comment that arrived while it was crawling", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);

      // A comment lands after the server assembled the pages this crawl is
      // walking. Its own answer is therefore already out of date.
      await history.refresh(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await Promise.resolve();
      // The bootstrap must ask for the recent window before resolving —
      // returning now would hand back a history the caller treats as complete
      // and mark the room loaded, so nothing looks again.
      await vi.waitFor(() => {
        expect(g.calls.recent).toBe(1);
      });
      g.settle(1, [comment("$b", 2)]);

      expect((await reading).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
    });

    it("does not top up a bootstrap nothing happened during", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await reading;

      // A second round trip on every first read would double the cost of the
      // thing this cache exists to make affordable.
      expect(g.calls.recent).toBe(0);
    });

    it("tops up again for a comment that arrived during the top-up", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      await history.refresh(ROOM);
      g.settle(0, [comment("$a", 1)]);

      await vi.waitFor(() => {
        expect(g.calls.recent).toBe(1);
      });
      // A third comment lands while the top-up itself is in flight. One pass
      // would clear the flag, this would set it again, and the history would
      // then be declared complete without it.
      await history.refresh(ROOM);
      g.settle(1, [comment("$b", 2)]);

      await vi.waitFor(() => {
        expect(g.calls.recent).toBe(2);
      });
      g.settle(2, [comment("$c", 3)]);

      expect((await reading).comments.map((c) => c.eventId)).toEqual(["$a", "$b", "$c"]);
    });

    it("crawls again when the top-up a bootstrap owed fails", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      await history.refresh(ROOM);
      g.settle(0, [comment("$a", 1)]);

      await vi.waitFor(() => {
        expect(g.calls.recent).toBe(1);
      });
      g.fail(1, new Error("homeserver unreachable"));
      await expect(reading).rejects.toThrow(/unreachable/);

      // The window DID merge before the top-up it still owed, so what is held
      // is real — but not CURRENT, and serving it omits whatever arrived while
      // the top-up was failing. The room stays dirty and the next read tops up
      // again rather than answering from memory.
      const retry = history.read(ROOM);
      g.settle(2, [comment("$b", 2)]);
      expect((await retry).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
      // A fresh WINDOW would be wrong here: the window landed, and fetching it
      // again asks the server for comments already held while still not
      // reaching anything older.
      expect(g.calls.all).toBe(1);
      expect(g.calls.recent).toBe(2);
    });

    it("drops a comment redacted between an abandoned attempt and its retry", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      await history.refresh(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await vi.waitFor(() => {
        expect(g.calls.recent).toBe(1);
      });
      g.fail(1, new Error("homeserver unreachable"));
      await expect(reading).rejects.toThrow();

      // Every load here is ADDITIVE, so an attempt's leftovers survive its
      // failure — which is right, because they are real comments that were
      // really fetched. What makes that safe is that a comment which has since
      // gone arrives as a redaction and is removed, rather than being expected
      // to fall out of a replacement.
      history.remove(ROOM, ["$a"]);
      const retry = history.read(ROOM);
      g.settle(2, [comment("$b", 2)]);

      expect((await retry).comments.map((c) => c.eventId)).toEqual(["$b"]);
    });

    it("leaves a room whose first window never landed alone on a later signal", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      g.fail(0, new Error("homeserver unreachable"));
      await expect(reading).rejects.toThrow();

      await history.refresh(ROOM);

      // There is nothing to bring up to date. Topping up would ask the server
      // for the recent end of a room this cache holds no window of, and then
      // hold that fragment as though a window had been read.
      expect(g.calls.recent).toBe(0);
      expect(g.calls.all).toBe(1);
    });

    it("tops up a room whose window landed even though its top-up failed", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      await history.refresh(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await vi.waitFor(() => {
        expect(g.calls.recent).toBe(1);
      });
      g.fail(1, new Error("homeserver unreachable"));
      await expect(reading).rejects.toThrow();

      const later = history.refresh(ROOM);
      g.settle(2, [comment("$b", 2)]);
      await later;

      // The window is held; only its currency is in doubt. A window load here
      // would re-fetch what is already held and still reach nothing older.
      expect(g.calls.all).toBe(1);
      expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
    });

    it("does not start a second crawl for a change during the first", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);

      await history.refresh(ROOM);
      await history.refresh(ROOM);

      // Racing crawls would each commit a different snapshot.
      expect(g.calls.all).toBe(1);
      expect(g.calls.recent).toBe(0);
      g.settle(0, []);
      await vi.waitFor(() => {
        expect(g.calls.recent).toBe(1);
      });
      g.settle(1, []);
      await reading;
    });

    it("does not resurrect a room forgotten while it was running", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);

      // The user leaves the room mid-crawl.
      history.forget(ROOM);
      g.settle(0, [comment("$a", 1)]);

      // The abandoned crawl REJECTS rather than resolving empty: its answer is
      // unknown, and an empty array here reads as "no comments" — the same lie
      // as a truncated crawl.
      await expect(reading).rejects.toThrow(/dropped while loading/);

      // Reading again loads a fresh window and sees only what it returns — the
      // forgotten room left nothing behind for it to merge into.
      const after = history.read(ROOM);
      g.settle(1, []);
      expect(await after).toEqual({ comments: [], complete: true });
      expect(g.calls.all).toBe(2);
    });

    it("does not hand an abandoned crawl's failure to the one that replaced it", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const abandoned = history.read(ROOM);

      // The user leaves and re-joins: the first crawl is abandoned, a second
      // starts for the same room.
      history.forget(ROOM);
      const replacement = history.read(ROOM);

      // The abandoned one now fails, as an aborted request does. Marking the
      // room dirty here would make the REPLACEMENT do a top-up it does not
      // need — and fail with it, for work belonging to a generation the cache
      // has already discarded.
      g.fail(0, new Error("aborted"));
      await expect(abandoned).rejects.toThrow();
      g.settle(1, [comment("$a", 1)]);

      expect((await replacement).comments.map((c) => c.eventId)).toEqual(["$a"]);
      expect(g.calls.recent).toBe(0);
    });

    it("does not hand an abandoned crawl's late success to its replacement", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const abandoned = history.read(ROOM);
      history.forget(ROOM);
      const replacement = history.read(ROOM);

      // The abandoned crawl reaches its generation check and rejects there.
      g.settle(0, [comment("$stale", 1)]);
      await expect(abandoned).rejects.toThrow(/dropped while loading/);
      g.settle(1, [comment("$a", 1)]);

      expect((await replacement).comments.map((c) => c.eventId)).toEqual(["$a"]);
      expect(g.calls.recent).toBe(0);
    });

    it("stops a crawl the caller has abandoned", () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      void history.read(ROOM);

      history.forget(ROOM);

      // Aborted rather than left running: a whole-history crawl for an answer
      // nobody may use is the most expensive thing this module does.
      expect(g.aborted(0)).toBe(true);
    });

    it("does not resurrect anything after a clear", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);

      // Logout, or a different account.
      history.clear();
      g.settle(0, [comment("$a", 1)]);

      await expect(reading).rejects.toThrow(/dropped while loading/);
      expect(g.aborted(0)).toBe(true);
    });
  });

  describe("failures", () => {
    it("rejects rather than returning what it managed to fetch", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);

      g.fail(0, new Error("homeserver unreachable"));

      // This cache's answer is what a page claiming to reach the start is built
      // on, so what it hands back is either the whole history or nothing at
      // all. Returning what arrived before the failure makes "No comments here
      // yet" a lie the reach union cannot catch.
      await expect(reading).rejects.toThrow(/unreachable/);
    });

    it("retries on the next read rather than caching the failure", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      await expect(
        (() => {
          const reading = history.read(ROOM);
          g.fail(0, new Error("homeserver unreachable"));
          return reading;
        })(),
      ).rejects.toThrow();

      const retry = history.read(ROOM);
      g.settle(1, [comment("$a", 1)]);

      // One bad request must not make a room's comments permanently
      // unavailable for the life of the session.
      expect(g.calls.all).toBe(2);
      expect((await retry).comments.map((c) => c.eventId)).toEqual(["$a"]);
    });
  });

  describe("topping up", () => {
    it("merges recent comments into a room already read", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await reading;

      const refreshing = history.refresh(ROOM);
      g.settle(1, [comment("$b", 2)]);
      await refreshing;

      expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
      // Topping up, not re-crawling: the whole point of holding the history.
      expect(g.calls.all).toBe(1);
      expect(g.calls.recent).toBe(1);
    });

    it("overlapping with what is held is harmless", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      g.settle(0, [comment("$a", 1), comment("$b", 2)]);
      await reading;

      const refreshing = history.refresh(ROOM);
      // A backward scan overlaps the tail by design; merging by event id is
      // what keeps that from duplicating.
      g.settle(1, [comment("$b", 2), comment("$c", 3)]);
      await refreshing;

      expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$a", "$b", "$c"]);
    });

    it("retries on the next read when a top-up fails", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const first = history.read(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await first;

      // A comment arrives, and the top-up it triggers fails.
      const refreshing = history.refresh(ROOM);
      g.fail(1, new Error("homeserver unreachable"));
      await expect(refreshing).rejects.toThrow(/unreachable/);

      // Completeness is about how far BACK the history reaches; it says
      // nothing about whether the room has moved since. Serving it here omits
      // the comment whose arrival triggered the failed top-up.
      const second = history.read(ROOM);
      g.settle(2, [comment("$b", 2)]);

      expect((await second).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
      expect(g.calls.all).toBe(1);
      expect(g.calls.recent).toBe(2);
    });

    it("serves from memory once a top-up has succeeded", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const first = history.read(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await first;

      const refreshing = history.refresh(ROOM);
      g.settle(1, [comment("$b", 2)]);
      await refreshing;
      await history.read(ROOM);

      // A clean, complete room costs nothing to read.
      expect(g.calls.recent).toBe(1);
    });

    it("leaves a room nobody has read alone", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);

      await history.refresh(ROOM);

      // Paginating here would fetch a whole history for a surface nobody is
      // showing, on a signal that arrives for every comment in every room.
      expect(g.calls.recent).toBe(0);
      expect(g.calls.all).toBe(0);
    });
  });

  describe("redactions", () => {
    it("drops a removed comment without re-crawling", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      g.settle(0, [comment("$a", 1), comment("$b", 2)]);
      await reading;

      history.remove(ROOM, ["$a"]);

      // The server has dropped it too, so a reload would simply not return it
      // — but until one happens the held copy would keep showing a comment
      // that no longer exists.
      expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$b"]);
      expect(g.calls.all).toBe(1);
    });

    it("does not let a crawl already in flight bring one back", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);

      // Redacted before the bootstrap commits: there is no history to delete
      // from yet, and the crawl still running is carrying the event.
      history.remove(ROOM, ["$a"]);
      g.settle(0, [comment("$a", 1), comment("$b", 2)]);

      expect((await reading).comments.map((c) => c.eventId)).toEqual(["$b"]);
    });

    it("does not let a top-up bring one back", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const reading = history.read(ROOM);
      g.settle(0, [comment("$a", 1), comment("$b", 2)]);
      await reading;

      const refreshing = history.refresh(ROOM);
      // The response was assembled before the redaction, so it still carries
      // the event. Merging it would undo a removal the user has already seen.
      history.remove(ROOM, ["$a"]);
      g.settle(1, [comment("$a", 1), comment("$c", 3)]);
      await refreshing;

      expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$b", "$c"]);
    });

    it("forgets its tombstones with the room", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const first = history.read(ROOM);
      g.settle(0, [comment("$a", 1)]);
      await first;
      history.remove(ROOM, ["$a"]);

      // Leaving and re-joining reads a fresh history from the server, which is
      // the authority on what still exists.
      history.forget(ROOM);
      const second = history.read(ROOM);
      g.settle(1, [comment("$a", 1)]);

      expect((await second).comments.map((c) => c.eventId)).toEqual(["$a"]);
    });

    it("holds no state for a signal about a room nobody has opened", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);

      // Wired to room traffic, this arrives for every room the user is in.
      await history.refresh(OTHER);

      // Nothing to mark stale, and marking it anyway would leave a permanent
      // room id here for every unopened room until logout — a slow leak that
      // nothing else surfaces, which is why the count is askable at all.
      expect(history.roomsTracked()).toBe(0);

      // The first read crawls afresh regardless, so nothing was lost.
      const reading = history.read(OTHER);
      g.settle(0, [comment("$a", 1)]);
      expect((await reading).comments.map((c) => c.eventId)).toEqual(["$a"]);
      expect(g.calls.recent).toBe(0);
    });

    it("remembers nothing for a room it is not holding", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);

      // Wired to room traffic this arrives for every room the user is in.
      // Remembering them all would grow a permanent set for rooms no board
      // surface has ever opened.
      history.remove(OTHER, ["$gone"]);

      const reading = history.read(OTHER);
      g.settle(0, [comment("$gone", 1)]);
      // A fresh crawl reads the server's own history, which no longer contains
      // a redacted event — so nothing was lost by forgetting.
      expect((await reading).comments.map((c) => c.eventId)).toEqual(["$gone"]);
    });

    it("ignores a room it does not hold", () => {
      const { deps } = immediate({});
      const history = createCommentHistory(deps);
      expect(() => {
        history.remove(ROOM, ["$a"]);
      }).not.toThrow();
    });
  });

  describe("forgetting", () => {
    it("does not let a top-up refill a room that was forgotten", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const first = history.read(ROOM);
      g.settle(0, [comment("$a", 1), comment("$b", 2)]);
      await first;

      history.forget(ROOM);
      // A comment signal for the room the user just left. A top-up here would
      // rebuild the room from a RECENT window and, if that counted as
      // completeness, a later read would serve those few as the whole history.
      await history.refresh(ROOM);

      const after = history.read(ROOM);
      g.settle(1, [comment("$a", 1), comment("$b", 2)]);
      expect((await after).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
      expect(g.calls.recent).toBe(0);
    });

    it("does not let a top-up refill anything after a clear", async () => {
      const g = gated();
      const history = createCommentHistory(g.deps);
      const first = history.read(ROOM);
      g.settle(0, [comment("$a", 1), comment("$b", 2)]);
      await first;

      history.clear();
      await history.refresh(ROOM);

      const after = history.read(ROOM);
      g.settle(1, [comment("$a", 1), comment("$b", 2)]);
      expect((await after).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
      expect(g.calls.recent).toBe(0);
    });

    it("re-crawls a room read again after being forgotten", async () => {
      const { deps, calls } = immediate({ [ROOM]: [comment("$a", 1)] });
      const history = createCommentHistory(deps);
      await history.read(ROOM);

      history.forget(ROOM);
      await history.read(ROOM);

      expect(calls.all).toBe(2);
    });

    it("leaves other rooms held", async () => {
      const { deps, calls } = immediate({
        [ROOM]: [comment("$a", 1)],
        [OTHER]: [comment("$z", 1)],
      });
      const history = createCommentHistory(deps);
      await history.read(ROOM);
      await history.read(OTHER);

      history.forget(ROOM);
      await history.read(OTHER);

      expect(calls.all).toBe(2);
    });

    it("re-crawls everything after a clear", async () => {
      const { deps, calls } = immediate({
        [ROOM]: [comment("$a", 1)],
        [OTHER]: [comment("$z", 1)],
      });
      const history = createCommentHistory(deps);
      await history.read(ROOM);
      await history.read(OTHER);

      history.clear();
      await history.read(ROOM);
      await history.read(OTHER);

      // Logout must not leave one account's discussion readable by the next.
      expect(calls.all).toBe(4);
    });
  });

  it("holds nothing for a room after it is forgotten", async () => {
    const { deps } = immediate({ [ROOM]: [comment("$a", 1)] });
    const history = createCommentHistory(deps);
    await history.read(ROOM);
    history.remove(ROOM, ["$a"]);
    expect(history.roomsTracked()).toBe(1);

    history.forget(ROOM);

    // History, completeness, staleness and tombstones all go together.
    expect(history.roomsTracked()).toBe(0);
  });

  it("holds nothing for a room forgotten mid-crawl, once that crawl settles", async () => {
    const g = gated();
    const history = createCommentHistory(g.deps);
    const abandoned = history.read(ROOM);
    expect(history.roomsTracked()).toBe(1);

    history.forget(ROOM);
    g.settle(0, [comment("$a", 1)]);
    await expect(abandoned).rejects.toThrow(/dropped while loading/);

    // A per-room counter would satisfy the earlier forget tests while keeping
    // an entry here for every room ever dropped — reporting zero and holding
    // them anyway. Load identity is removed with the load.
    expect(history.roomsTracked()).toBe(0);
  });

  it("holds nothing for a room whose crawl failed and was then forgotten", async () => {
    const g = gated();
    const history = createCommentHistory(g.deps);
    const failing = history.read(ROOM);
    g.fail(0, new Error("homeserver unreachable"));
    await expect(failing).rejects.toThrow();

    history.forget(ROOM);

    expect(history.roomsTracked()).toBe(0);
  });

  it("holds nothing at all after a clear", async () => {
    const { deps } = immediate({ [ROOM]: [comment("$a", 1)], [OTHER]: [comment("$z", 1)] });
    const history = createCommentHistory(deps);
    await history.read(ROOM);
    await history.read(OTHER);
    history.remove(ROOM, ["$a"]);

    history.clear();

    expect(history.roomsTracked()).toBe(0);
  });

  describe("what a reader may do with what it is handed", () => {
    const anchored = (): BoardCommentEventDTO => ({
      eventId: "$a",
      sender: "@alice:example.org",
      ts: 1,
      content: { boardId: "b1", nodeId: "n1", body: "original", point: { x: 12, y: 34 } },
    });

    it("does not hand out the collection it holds", async () => {
      const { deps } = immediate({ [ROOM]: [comment("$a", 1)] });
      const history = createCommentHistory(deps);

      const first = await history.read(ROOM);
      (first.comments as BoardCommentEventDTO[]).push(comment("$injected", 9));

      expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual(["$a"]);
    });

    it("does not hand out the comment it holds", async () => {
      const { deps } = immediate({ [ROOM]: [anchored()] });
      const history = createCommentHistory(deps);

      const [first] = (await history.read(ROOM)).comments;
      (first as { content: { body: string } }).content.body = "rewritten by a reader";

      // The cache outlives every reader, so an edit here would put words in
      // someone's mouth for every surface that reads afterwards.
      expect((await history.read(ROOM)).comments[0]?.content.body).toBe("original");
    });

    it("does not hand out the anchor it holds", async () => {
      const { deps } = immediate({ [ROOM]: [anchored()] });
      const history = createCommentHistory(deps);

      const [first] = (await history.read(ROOM)).comments;
      (first?.content.point as { x: number }).x = 999;

      expect((await history.read(ROOM)).comments[0]?.content.point).toEqual({ x: 12, y: 34 });
    });

    it("is unaffected by a loader mutating what it returned", async () => {
      const source = anchored();
      const { deps } = immediate({ [ROOM]: [source] });
      const history = createCommentHistory(deps);
      await history.read(ROOM);

      // The adapter's array is the adapter's; holding its objects would let
      // its next parse rewrite what this already served.
      (source.content as { body: string }).body = "rewritten by the adapter";
      (source.content.point as { x: number }).x = 999;

      expect((await history.read(ROOM)).comments[0]?.content.body).toBe("original");
      expect((await history.read(ROOM)).comments[0]?.content.point).toEqual({ x: 12, y: 34 });
    });
  });
});

describe("createCommentHistory — windows", () => {
  it("holds a window without claiming it reaches the room's start", async () => {
    const { deps } = windowed([{ comments: [comment("$b", 2)], next: "1" }]);
    const history = createCommentHistory(deps);

    // A continuation means the server has more to give. Reporting complete
    // here is what licenses "No comments here yet" over a live discussion.
    expect(await history.read(ROOM)).toEqual({
      comments: [comment("$b", 2)],
      complete: false,
    });
  });

  it("reaches the start when the server offers no continuation", async () => {
    const { deps } = windowed([{ comments: [comment("$b", 2)] }]);
    const history = createCommentHistory(deps);
    expect((await history.read(ROOM)).complete).toBe(true);
  });

  it("extends backwards through the continuation it was given", async () => {
    const { deps, asked } = windowed([
      { comments: [comment("$c", 3)], next: "1" },
      { comments: [comment("$b", 2)], next: "2" },
      { comments: [comment("$a", 1)] },
    ]);
    const history = createCommentHistory(deps);
    await history.read(ROOM);

    const second = await history.extend(ROOM);
    expect(second.comments.map((c) => c.eventId)).toEqual(["$b", "$c"]);
    expect(second.complete).toBe(false);

    const third = await history.extend(ROOM);
    expect(third.comments.map((c) => c.eventId)).toEqual(["$a", "$b", "$c"]);
    expect(third.complete).toBe(true);
    // Each window continues from the token the one before it returned — an
    // offset would slide by whatever arrived in between.
    expect(asked).toEqual([undefined, "1", "2"]);
  });

  it("answers rather than refusing once there is nothing older", async () => {
    const { deps, asked } = windowed([{ comments: [comment("$a", 1)] }]);
    const history = createCommentHistory(deps);
    await history.read(ROOM);

    const again = await history.extend(ROOM);

    // "There is nothing older" is the answer, and a reader who presses the
    // control once more is not making a mistake.
    expect(again).toEqual({ comments: [comment("$a", 1)], complete: true });
    expect(asked).toEqual([undefined]);
  });

  it("loads a first window for a caller who extends before reading", async () => {
    const { deps, asked } = windowed([{ comments: [comment("$b", 2)], next: "1" }]);
    const history = createCommentHistory(deps);

    expect((await history.extend(ROOM)).comments.map((c) => c.eventId)).toEqual(["$b"]);
    expect(asked).toEqual([undefined]);
  });

  it("keeps the continuation across a top-up", async () => {
    const asked: (string | undefined)[] = [];
    const deps: CommentHistoryDeps = {
      loadWindow: () => {
        asked.push(undefined);
        return Promise.resolve({ comments: [comment("$b", 2)], next: "older" });
      },
      loadOlder: (_roomId, token) => {
        asked.push(token);
        return Promise.resolve({ comments: [comment("$a", 1)] });
      },
      loadRecent: () => Promise.resolve([comment("$c", 3)]),
    };
    const history = createCommentHistory(deps);
    await history.read(ROOM);
    await history.refresh(ROOM);

    await history.extend(ROOM);

    // A top-up fetched the RECENT end and knows nothing about the far one.
    // Letting it clear the continuation strands every older comment in the
    // room, and letting it decide completeness claims the start was reached.
    expect(asked).toEqual([undefined, "older"]);
  });

  it("does not let extending swallow a comment that arrived", async () => {
    let recents = 0;
    const deps: CommentHistoryDeps = {
      loadWindow: () => Promise.resolve({ comments: [comment("$b", 2)], next: "older" }),
      loadOlder: () => Promise.resolve({ comments: [comment("$a", 1)] }),
      loadRecent: () => {
        recents += 1;
        // The first attempt fails, so the room is left knowing it has changed
        // and not yet holding what changed.
        return recents === 1
          ? Promise.reject(new Error("homeserver unreachable"))
          : Promise.resolve([comment("$c", 3)]);
      },
    };
    const history = createCommentHistory(deps);
    await history.read(ROOM);

    // Someone comments; the top-up that would fetch it fails.
    await history.refresh(ROOM).catch(() => undefined);
    // The reader presses "Load older" instead of reading again.
    const older = await history.extend(ROOM);

    // Walking BACKWARDS never looks at the recent end, so a load that clears
    // the pending signal leaves the new comment missing until something else
    // happens to mark the room again — which may be never.
    expect(older.comments.map((c) => c.eventId)).toEqual(["$a", "$b", "$c"]);
  });

  it("follows the continuation of a window load still in flight", async () => {
    let releaseWindow = (): void => undefined;
    let olders = 0;
    const deps: CommentHistoryDeps = {
      loadWindow: () =>
        new Promise((resolve) => {
          releaseWindow = () => {
            resolve({ comments: [comment("$b", 2)], next: "older" });
          };
        }),
      loadOlder: () => {
        olders += 1;
        return Promise.resolve({ comments: [comment("$a", 1)] });
      },
      loadRecent: () => Promise.resolve([]),
    };
    const history = createCommentHistory(deps);
    const reading = history.read(ROOM);
    // The reader presses "Load older" before the first window has landed.
    const older = history.extend(ROOM);
    releaseWindow();
    await reading;

    // Deciding before that load settles means deciding with no continuation to
    // follow — so this starts a second window load, collapses into the one
    // already running, and hands back the newest window as though it were the
    // older one.
    expect((await older).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
    expect(olders).toBe(1);
  });

  it("does not answer a request for older comments with a top-up in flight", async () => {
    let releaseRecent = (): void => undefined;
    let olders = 0;
    const deps: CommentHistoryDeps = {
      loadWindow: () => Promise.resolve({ comments: [comment("$b", 2)], next: "older" }),
      loadOlder: () => {
        olders += 1;
        return Promise.resolve({ comments: [comment("$a", 1)] });
      },
      loadRecent: () =>
        new Promise((resolve) => {
          releaseRecent = () => {
            resolve([]);
          };
        }),
    };
    const history = createCommentHistory(deps);
    await history.read(ROOM);
    // A refresh is running when the reader presses "Load older".
    const refreshing = history.refresh(ROOM);
    const older = history.extend(ROOM);
    releaseRecent();
    await refreshing;

    // Collapsing the two hands back the top-up's answer, which never followed
    // the continuation — so the older window is never fetched and the reader
    // is told there is nothing more.
    expect((await older).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
    expect(olders).toBe(1);
  });

  it("keeps the start it reached when the top-up it owed fails", async () => {
    let recents = 0;
    const deps: CommentHistoryDeps = {
      // Reaches the start: no continuation.
      loadWindow: () => Promise.resolve({ comments: [comment("$a", 1)] }),
      loadOlder: () => Promise.reject(new Error("nothing older to ask for")),
      loadRecent: () => {
        recents += 1;
        return recents === 1
          ? Promise.reject(new Error("homeserver unreachable"))
          : Promise.resolve([comment("$b", 2)]);
      },
    };
    const history = createCommentHistory(deps);
    const reading = history.read(ROOM);
    // A comment arrives while the window is loading, so a top-up is owed.
    await history.refresh(ROOM);
    await expect(reading).rejects.toThrow(/unreachable/);

    const after = await history.read(ROOM);

    // The window already proved there is nothing older, and the continuation
    // was cleared on the strength of it. Withholding the fact that replaces it
    // leaves the room with no token to follow and no start to report — a state
    // nothing can get it out of, because only a window load sets either and a
    // room holding a window never loads another.
    expect(after.complete).toBe(true);
    expect(after.comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
  });

  it("does not let two waiting callers talk over each other", async () => {
    let releaseRecent = (): void => undefined;
    const deps: CommentHistoryDeps = {
      loadWindow: () => Promise.resolve({ comments: [comment("$c", 3)], next: "1" }),
      loadOlder: (_roomId, token) =>
        Promise.resolve(
          token === "1"
            ? { comments: [comment("$b", 2)], next: "2" }
            : { comments: [comment("$a", 1)] },
        ),
      loadRecent: () =>
        new Promise((resolve) => {
          releaseRecent = () => {
            resolve([]);
          };
        }),
    };
    const history = createCommentHistory(deps);
    await history.read(ROOM);
    const refreshing = history.refresh(ROOM);

    // Both queued behind the same top-up, and released together when it ends.
    const first = history.extend(ROOM);
    const second = history.extend(ROOM);
    releaseRecent();
    await refreshing;

    // Deciding together, both read the same continuation and start loads; the
    // second takes ownership of the room from the first, which then fails as
    // though the user had left a room they are still looking at.
    expect((await first).comments.map((c) => c.eventId)).toEqual(["$b", "$c"]);
    expect((await second).comments.map((c) => c.eventId)).toEqual(["$a", "$b", "$c"]);
  });

  describe("a caller queued across a drop", () => {
    /** A room holding a window, with a top-up parked so callers queue behind it. */
    const queued = async () => {
      const calls = { windows: 0, olders: 0 };
      let releaseRecent = (): void => undefined;
      const deps: CommentHistoryDeps = {
        loadWindow: () => {
          calls.windows += 1;
          return Promise.resolve({ comments: [comment("$b", 2)], next: "older" });
        },
        loadOlder: () => {
          calls.olders += 1;
          return Promise.resolve({ comments: [comment("$a", 1)] });
        },
        loadRecent: () =>
          new Promise((resolve) => {
            releaseRecent = () => {
              resolve([]);
            };
          }),
      };
      const history = createCommentHistory(deps);
      await history.read(ROOM);
      const refreshing = history.refresh(ROOM).catch(() => undefined);
      return {
        history,
        calls,
        refreshing,
        release: () => {
          releaseRecent();
        },
      };
    };

    it("does not put back a room the user left", async () => {
      const { history, calls, refreshing, release } = await queued();
      const waiting = history.extend(ROOM);

      history.forget(ROOM);
      release();
      await refreshing;

      // Deciding after the drop finds nothing held, loads a window, and
      // repopulates a room the user is no longer in — with comments they may
      // no longer be entitled to read.
      await expect(waiting).rejects.toThrow(/dropped/);
      expect(calls.windows).toBe(1);
      expect(calls.olders).toBe(0);
      expect(history.roomsTracked()).toBe(0);
    });

    it("does not put back a room a logout cleared", async () => {
      const { history, calls, refreshing, release } = await queued();
      const waiting = history.extend(ROOM);

      history.clear();
      release();
      await refreshing;

      // The same hazard with the worse blast radius: a different account's
      // session, holding the previous account's comments.
      await expect(waiting).rejects.toThrow(/dropped/);
      expect(calls.windows).toBe(1);
      expect(history.roomsTracked()).toBe(0);
    });

    it("does not put back a room dropped after its load succeeded", async () => {
      // The ordering an aborted controller cannot see. TWO callers queue behind
      // one top-up; when it settles its controller is already gone, and the
      // FIRST caller's own load is what drops the room. The second is still
      // holding a handle on a load that settled cleanly and was never aborted.
      const calls = { windows: 0, olders: 0 };
      // Declared before the deps so a loader can reach it, and assigned once.
      let releaseRecent = (): void => undefined;
      const deps: CommentHistoryDeps = {
        loadWindow: () => {
          calls.windows += 1;
          return Promise.resolve({ comments: [comment("$b", 2)], next: "older" });
        },
        loadOlder: () => {
          calls.olders += 1;
          // The user leaves the room as the first extension goes out.
          history.forget(ROOM);
          return Promise.resolve({ comments: [comment("$a", 1)] });
        },
        loadRecent: () =>
          new Promise((resolve) => {
            releaseRecent = () => {
              resolve([]);
            };
          }),
      };
      const history: CommentHistory = createCommentHistory(deps);
      await history.read(ROOM);
      const refreshing = history.refresh(ROOM).catch(() => undefined);

      const first = history.extend(ROOM).catch(() => undefined);
      const second = history.extend(ROOM);
      releaseRecent();
      await refreshing;
      await first;

      // The second caller queued behind a load that succeeded and cleaned up
      // after itself, so there is no aborted controller to notice. Deciding
      // anyway finds nothing held and loads a window, putting the room back.
      await expect(second).rejects.toThrow(/dropped/);
      expect(calls.windows).toBe(1);
      expect(history.roomsTracked()).toBe(0);
    });

    it("still serves a caller that queued behind a load nobody dropped", async () => {
      const { history, calls, refreshing, release } = await queued();
      const waiting = history.extend(ROOM);

      release();
      await refreshing;

      // The guard is about a room being dropped, not about waiting at all.
      expect((await waiting).comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
      expect(calls.olders).toBe(1);
    });
  });

  it("does not let a top-up report the start of the history", async () => {
    const deps: CommentHistoryDeps = {
      loadWindow: () => Promise.resolve({ comments: [comment("$b", 2)], next: "older" }),
      loadOlder: () => Promise.resolve({ comments: [] }),
      loadRecent: () => Promise.resolve([comment("$c", 3)]),
    };
    const history = createCommentHistory(deps);
    await history.read(ROOM);
    await history.refresh(ROOM);

    expect((await history.read(ROOM)).complete).toBe(false);
  });
});

/**
 * A room whose `/messages` really pages, so a walk's DEPTH is observable.
 *
 * Window `n` back is reached by token `t{n}` and offers `t{n+1}`, and a walk
 * from the newest end covering several windows lands on the token at the end of
 * the whole walk — exactly as one crawl of that many pages' worth would. A
 * fixture whose first window reached the room's start could not tell a rebuild
 * of one window from a rebuild of three, which is the distinction every test
 * below turns on.
 */
const pager = () => {
  const asked = { windows: [] as number[], olders: [] as string[], recents: 0 };
  /** What the server hands back, by window index — 0 is the newest. */
  const inWindow = new Map<number, BoardCommentEventDTO[]>();
  /** Walks the test is holding open, in the order they were started. */
  const gates: { resolve: (crawl: CommentWindow) => void; reject: (cause: Error) => void }[] = [];
  let holding = false;

  /** Everything from the newest end down to `depth` windows back. */
  const fromNewest = (depth: number): CommentWindow => ({
    comments: Array.from({ length: depth }, (_unused, i) => inWindow.get(i) ?? []).flat(),
    next: `t${String(depth)}`,
  });

  const deps: CommentHistoryDeps = {
    loadWindow: (_roomId, windows) => {
      asked.windows.push(windows);
      if (!holding) return Promise.resolve(fromNewest(windows));
      return new Promise<CommentWindow>((resolve, reject) => {
        gates.push({ resolve, reject });
      });
    },
    loadOlder: (_roomId, token) => {
      asked.olders.push(token);
      const index = Number(token.slice(1));
      return Promise.resolve({
        comments: inWindow.get(index) ?? [],
        next: `t${String(index + 1)}`,
      });
    },
    loadRecent: () => {
      asked.recents += 1;
      return Promise.resolve(inWindow.get(0) ?? []);
    },
  };

  return {
    deps,
    asked,
    fromNewest,
    /** What the server will hand back for one window, replacing what it held. */
    put: (windowIndex: number, ...comments: BoardCommentEventDTO[]) => {
      inWindow.set(windowIndex, comments);
    },
    hold: () => {
      holding = true;
    },
    resume: () => {
      holding = false;
    },
    release: (index: number, crawl: CommentWindow) => {
      gates[index]?.resolve(crawl);
    },
    failWalk: (index: number, cause: Error) => {
      gates[index]?.reject(cause);
    },
  };
};

describe("createCommentHistory — room keys arriving", () => {
  /** A reader who has paged back: two windows walked, the second on request. */
  const pagedBack = async (history: CommentHistory) => {
    await history.read(ROOM);
    await history.extend(ROOM);
  };

  it("walks every window that was walked, not just the newest", async () => {
    const p = pager();
    const history = createCommentHistory(p.deps);
    await pagedBack(history);
    await history.extend(ROOM);

    history.rebuild(ROOM);
    await history.read(ROOM);

    // A top-up re-reads the newest page only. The event this client could not
    // decrypt was skipped wherever it sat — page four of window two, say — and
    // the continuation went past it long before, so a top-up never revisits it
    // and the comment stays missing for the rest of the session.
    expect(p.asked.windows).toEqual([1, 3]);
    expect(p.asked.recents).toBe(0);
  });

  it("serves what the walk recovered", async () => {
    const p = pager();
    p.put(0, comment("$newest", 3));
    p.put(1, comment("$older", 2));
    const history = createCommentHistory(p.deps);
    await pagedBack(history);

    // The key for a comment sitting in the window already walked arrives, and
    // the server's own history hands it back this time.
    p.put(1, comment("$older", 2), comment("$recovered", 1));
    history.rebuild(ROOM);

    expect((await history.read(ROOM)).comments.map((c) => c.eventId)).toEqual([
      "$recovered",
      "$older",
      "$newest",
    ]);
  });

  it("keeps the depth the walk covered rather than the one walk it took", async () => {
    const p = pager();
    const history = createCommentHistory(p.deps);
    await pagedBack(history);
    await history.extend(ROOM);
    history.rebuild(ROOM);
    await history.read(ROOM);

    history.rebuild(ROOM);
    await history.read(ROOM);

    // Filing that walk as ONE window rewinds a history three deep, and the next
    // key arrival then re-reads a third of it — missing again exactly what the
    // rebuild existed to recover.
    expect(p.asked.windows).toEqual([1, 3, 3]);
  });

  it("does not swallow keys that arrive while it is walking", async () => {
    const p = pager();
    const history = createCommentHistory(p.deps);
    await pagedBack(history);
    history.rebuild(ROOM);

    p.hold();
    const rebuilding = history.read(ROOM);
    // A second batch lands while the walk is on the wire. What it made readable
    // is in a window this walk has already gone past — and the re-list that
    // batch triggers is the READ BELOW, which is the only thing that would ever
    // start the next walk.
    history.rebuild(ROOM);
    const joining = history.read(ROOM);
    p.release(0, p.fromNewest(2));
    p.resume();
    await rebuilding;
    await joining;

    // No further read. Handing the second reader the walk already running lets
    // it resolve when that one does, leaving the room marked and nothing left
    // to act on the mark — so the comment those keys made readable stays
    // missing until some unrelated event happens to the room.
    expect(p.asked.windows).toEqual([1, 2, 2]);
  });

  it("does not put back a room dropped while a read waited on its rebuild", async () => {
    const p = pager();
    const history = createCommentHistory(p.deps);
    await pagedBack(history);
    history.rebuild(ROOM);

    p.hold();
    const rebuilding = history.read(ROOM);
    // A second reader joins the walk already running.
    const joined = history.read(ROOM);
    // The user leaves while both are waiting on it.
    history.forget(ROOM);
    p.release(0, p.fromNewest(2));
    p.resume();
    await rebuilding.catch(() => undefined);

    // The rebuild's own failure is swallowed by the wait, so without a lifetime
    // check the joined reader decides against an empty cache, loads a first
    // window, and puts back a room the user is no longer in.
    await expect(joined).rejects.toThrow(/dropped/);
    expect(p.asked.windows).toEqual([1, 2]);
    expect(history.roomsTracked()).toBe(0);
  });

  it("walks again when a walk fails", async () => {
    const p = pager();
    const history = createCommentHistory(p.deps);
    await pagedBack(history);
    history.rebuild(ROOM);

    p.hold();
    const failing = history.read(ROOM);
    p.failWalk(0, new Error("homeserver unreachable"));
    await expect(failing).rejects.toThrow(/unreachable/);
    p.resume();

    await history.read(ROOM);

    // A walk that failed covered none of the windows it claimed at the start,
    // so the comment the keys made readable is still missing — and only another
    // walk reaches it.
    expect(p.asked.windows).toEqual([1, 2, 2]);
  });

  it("collapses reads arriving during a walk into that walk", async () => {
    const p = pager();
    const history = createCommentHistory(p.deps);
    await pagedBack(history);
    history.rebuild(ROOM);

    p.hold();
    const first = history.read(ROOM);
    const second = history.read(ROOM);
    p.release(0, p.fromNewest(2));
    await Promise.all([first, second]);

    // Two board surfaces re-listing on the same key arrival must not re-fetch
    // and re-decrypt the same windows twice.
    expect(p.asked.windows).toEqual([1, 2]);
  });

  it("does not re-walk the history for an ordinary comment", async () => {
    const p = pager();
    const history = createCommentHistory(p.deps);
    await pagedBack(history);

    await history.refresh(ROOM);
    await history.read(ROOM);

    // A comment ARRIVING is at the recent end by definition. Re-walking every
    // window for it would turn one message into a walk back through the room's
    // history, on every message.
    expect(p.asked.windows).toEqual([1]);
    expect(p.asked.recents).toBe(1);
  });

  it("holds no state for keys about a room nobody has opened", () => {
    const p = pager();
    const history = createCommentHistory(p.deps);

    // Room keys arrive for every room the user is in, so remembering this would
    // leave a permanent room id here for every one of them — while a room
    // nobody has opened walks the server's own history the first time it is
    // read anyway.
    history.rebuild(OTHER);

    expect(history.roomsTracked()).toBe(0);
  });

  it("holds nothing for a room forgotten with keys outstanding", async () => {
    const p = pager();
    const history = createCommentHistory(p.deps);
    await pagedBack(history);
    history.rebuild(ROOM);

    history.forget(ROOM);

    expect(history.roomsTracked()).toBe(0);
  });

  /**
   * A two-window history with keys outstanding, walked by a key-triggered
   * rebuild and a reader's "Load older" at once.
   *
   * Both plan from the same depth and go out together — the reader presses the
   * control while the walk is on the wire, and must not be made to wait for
   * repair work they never asked for. The deeper walk lands first; the rebuild
   * commits into a history that has moved since it was planned.
   */
  const superseded = async () => {
    const p = pager();
    p.put(0, comment("$newest", 4));
    p.put(1, comment("$recovered", 2));
    p.put(2, comment("$deep", 1));
    const history = createCommentHistory(p.deps);
    await history.read(ROOM);
    await history.extend(ROOM);
    history.rebuild(ROOM);

    p.hold();
    const rebuilding = history.read(ROOM);
    const deeper = await history.extend(ROOM);
    p.resume();
    p.release(0, p.fromNewest(2));
    return { p, history, rebuilding, deeper };
  };

  it("holds what both walks fetched", async () => {
    const { rebuilding, deeper } = await superseded();

    // What each walk fetched is real either way, so a walk that may not report
    // where it reached still merges what it found.
    expect(deeper.comments.map((c) => c.eventId)).toContain("$deep");
    expect((await rebuilding).comments.map((c) => c.eventId)).toEqual([
      "$deep",
      "$recovered",
      "$newest",
    ]);
  });

  it("keeps the continuation of the walk that reached furthest", async () => {
    const { p, history, rebuilding } = await superseded();
    await rebuilding;

    await history.extend(ROOM);

    // The rebuild's continuation was written before the reader's step landed.
    // Taking it would put the history back where it stood before they pressed
    // anything, and their next step would re-fetch a window they already have.
    expect(p.asked.olders).toEqual(["t1", "t2", "t3"]);
  });

  it("replans a superseded walk rather than forgetting it", async () => {
    const { p, history, rebuilding } = await superseded();
    await rebuilding;

    await history.read(ROOM);

    // The walk reported nothing, so the keys it went out for are outstanding
    // and this read walks without being told twice — at the depth the walk
    // that beat it recorded, not the shallower one it planned from.
    expect(p.asked.windows).toEqual([1, 2, 3]);
  });
});
