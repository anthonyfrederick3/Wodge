import { describe, it, expect, vi, type Mock } from "vitest";
import { Direction, type MatrixClient } from "matrix-js-sdk";
import {
  crawlBoardComments,
  CommentHistoryTooLong,
  CommentPaginationStalled,
} from "./crawl-comments";

/**
 * Walking a room's history for board comments.
 *
 * What a COMPLETE crawl returns is what licenses `CommentPage.complete`, and
 * that in turn is what hides "load older" and permits "no comments here yet" —
 * so anything short here is a comment the user is told does not exist.
 */

const ROOM = "!r:agency.gov";

const commentEvent = (id: string, ts: number, body = id) => ({
  event_id: id,
  sender: "@alice:agency.gov",
  origin_server_ts: ts,
  type: "us.teambespin.chat.board_comment",
  content: { board_id: "b1", node_id: "n1", body },
});

const messageEvent = (id: string, ts: number) => ({
  event_id: id,
  sender: "@alice:agency.gov",
  origin_server_ts: ts,
  type: "m.room.message",
  content: { msgtype: "m.text", body: "chatter" },
});

/** A server whose `/messages` hands back the given pages in order. */
const server = (pages: { chunk: unknown[]; end?: string }[]) => {
  const requests: { token: string | null; dir: Direction; types: unknown }[] = [];
  let index = 0;
  const client = {
    createMessagesRequest: (
      _roomId: string,
      token: string | null,
      _limit: number,
      dir: Direction,
      filter: { getDefinition: () => { room?: { timeline?: { types?: unknown } } } },
    ) => {
      requests.push({
        token,
        dir,
        types: filter.getDefinition().room?.timeline?.types,
      });
      const page = pages[index] ?? { chunk: [] };
      index += 1;
      return Promise.resolve(page);
    },
    decryptEventIfNeeded: vi.fn().mockResolvedValue(undefined),
  } as unknown as MatrixClient;
  return { client, requests };
};

const complete = { kind: "complete" } as const;
const never = new AbortController().signal;

describe("crawlBoardComments", () => {
  it("returns a room's comments oldest first", async () => {
    // The wire order is newest first; the caller wants a conversation.
    const { client } = server([{ chunk: [commentEvent("$b", 2), commentEvent("$a", 1)] }]);

    const found = await crawlBoardComments(client, ROOM, false, { bound: complete, signal: never });

    expect(found.comments.map((c) => c.eventId)).toEqual(["$a", "$b"]);
  });

  it("walks every page until the server stops offering one", async () => {
    const { client, requests } = server([
      { chunk: [commentEvent("$c", 3)], end: "t1" },
      { chunk: [commentEvent("$b", 2)], end: "t2" },
      { chunk: [commentEvent("$a", 1)] },
    ]);

    const found = await crawlBoardComments(client, ROOM, false, { bound: complete, signal: never });

    expect(found.comments.map((c) => c.eventId)).toEqual(["$a", "$b", "$c"]);
    expect(requests.map((r) => r.token)).toEqual([null, "t1", "t2"]);
    expect(requests.every((r) => r.dir === Direction.Backward)).toBe(true);
  });

  it("refuses a server that repeats its token", async () => {
    // A server answering every request with the token it was given. Following
    // it fetches the same page forever.
    let call = 0;
    const stuck = {
      createMessagesRequest: () => {
        call += 1;
        return Promise.resolve({ chunk: [commentEvent(`$c${String(call)}`, call)], end: "t1" });
      },
      decryptEventIfNeeded: vi.fn(),
    } as unknown as MatrixClient;

    // NOT read as the start of the history: that would declare a room's
    // discussion whole while older comments sit behind a token the server keeps
    // handing back. Raised instead, because stopping quietly and carrying on
    // are respectively hiding comments and looping.
    await expect(
      crawlBoardComments(stuck, ROOM, false, { bound: complete, signal: never }),
    ).rejects.toBeInstanceOf(CommentPaginationStalled);
    // Two pages: the repeat is only visible once the second answer arrives.
    expect(call).toBe(2);
  });

  it("ignores an event whose timestamp the comment order cannot compare", async () => {
    const { client } = server([
      {
        chunk: [
          { ...commentEvent("$bad", 0), origin_server_ts: Number.MAX_SAFE_INTEGER + 2 },
          commentEvent("$ok", 2),
        ],
      },
    ]);

    const found = await crawlBoardComments(client, ROOM, false, { bound: complete, signal: never });

    // `origin_server_ts` comes from another client's event and the listing
    // order is built on it. Past the safe range two distinct timestamps
    // compare equal, so a comment carrying one has no fixed place in the
    // history — and the paging boundary is a position in that order.
    expect(found.comments.map((c) => c.eventId)).toEqual(["$ok"]);
  });

  it("ignores everything that is not a readable comment", async () => {
    const { client } = server([
      {
        chunk: [
          messageEvent("$m", 4),
          { ...commentEvent("$bad", 3), content: { board_id: "b1" } },
          commentEvent("$ok", 2),
        ],
      },
    ]);

    const found = await crawlBoardComments(client, ROOM, false, { bound: complete, signal: never });

    // `events_default` is 0, so anyone in the room may send one — a malformed
    // event is dropped rather than surfaced.
    expect(found.comments.map((c) => c.eventId)).toEqual(["$ok"]);
  });

  describe("what it asks the server for", () => {
    it("asks only for comments in an unencrypted room", async () => {
      const { client, requests } = server([{ chunk: [] }]);
      await crawlBoardComments(client, ROOM, false, { bound: complete, signal: never });
      // The server can pick these out, so a whole history costs only the
      // comments in it.
      expect(requests[0]?.types).toEqual(["us.teambespin.chat.board_comment"]);
    });

    it("asks for encrypted events too in an encrypted room", async () => {
      const { client, requests } = server([{ chunk: [] }]);
      await crawlBoardComments(client, ROOM, true, { bound: complete, signal: never });
      // A comment is `m.room.encrypted` on the wire, so a filter naming our
      // type alone matches NOTHING and the room's whole discussion vanishes.
      expect(requests[0]?.types).toEqual(["us.teambespin.chat.board_comment", "m.room.encrypted"]);
    });
  });

  describe("bounds", () => {
    it("refuses to report a truncated history as complete", async () => {
      // A server that keeps offering a NEW token forever.
      let call = 0;
      const endless = {
        createMessagesRequest: () => {
          call += 1;
          return Promise.resolve({ chunk: [], end: `t${String(call)}` });
        },
        decryptEventIfNeeded: vi.fn(),
      } as unknown as MatrixClient;

      await expect(
        crawlBoardComments(endless, ROOM, false, { bound: complete, signal: never }),
      ).rejects.toBeInstanceOf(CommentHistoryTooLong);
    });

    it("returns the token a window stopped at", async () => {
      const { client, requests } = server([
        { chunk: [commentEvent("$c", 3)], end: "t1" },
        { chunk: [commentEvent("$b", 2)], end: "t2" },
      ]);

      const found = await crawlBoardComments(client, ROOM, false, {
        bound: { kind: "window", pages: 2 },
        signal: never,
      });

      // Running out of BUDGET is not running out of history, and the token is
      // the only thing that tells the caller which happened.
      expect(found.next).toBe("t2");
      expect(requests.map((r) => r.token)).toEqual([null, "t1"]);
    });

    it("continues from a token it was given", async () => {
      const { client, requests } = server([{ chunk: [commentEvent("$a", 1)] }]);

      const found = await crawlBoardComments(client, ROOM, false, {
        bound: { kind: "window", pages: 1 },
        signal: never,
        from: "t2",
      });

      // The server's own token, handed back untouched — an offset would slide
      // by whatever arrived at the newest end in between.
      expect(requests.map((r) => r.token)).toEqual(["t2"]);
      expect(found.comments.map((c) => c.eventId)).toEqual(["$a"]);
      // Nothing older offered, so this window reached the room's start.
      expect(found.next).toBeUndefined();
    });

    it("stops quietly at the end of a window", async () => {
      // Ten pages available, a window of two. Finite so that a window which
      // fails to stop FAILS this rather than hanging it — the regression here
      // is a crawl that does not end.
      let call = 0;
      const deep = {
        createMessagesRequest: () => {
          call += 1;
          return Promise.resolve({
            chunk: [commentEvent(`$c${String(call)}`, call)],
            ...(call < 10 ? { end: `t${String(call)}` } : {}),
          });
        },
        decryptEventIfNeeded: vi.fn(),
      } as unknown as MatrixClient;

      const found = await crawlBoardComments(deep, ROOM, false, {
        bound: { kind: "window", pages: 2 },
        signal: never,
      });

      // A window is not a truncation: the caller holds everything older, and
      // merging by event id makes overlapping it harmless.
      expect(found.comments).toHaveLength(2);
    });
  });

  describe("encryption", () => {
    it("decrypts before deciding what an event is", async () => {
      const encrypted = {
        event_id: "$e",
        sender: "@alice:agency.gov",
        origin_server_ts: 1,
        type: "m.room.encrypted",
        content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "…" },
      };
      const { client } = server([{ chunk: [encrypted] }]);
      // The SDK replaces the event's type and content once it decrypts.
      (
        client.decryptEventIfNeeded as unknown as Mock<(event: never) => Promise<void>>
      ).mockImplementation(
        (event: { event: Record<string, unknown>; getRoomId: () => string | undefined }) => {
          // Decryption needs the room to find the session the event was
          // encrypted for, and `/messages` may omit `room_id` from the chunk.
          if (event.getRoomId() !== ROOM) {
            return Promise.reject(new Error("cannot decrypt without a room"));
          }
          event.event.type = "us.teambespin.chat.board_comment";
          event.event.content = { board_id: "b1", node_id: "n1", body: "secret" };
          return Promise.resolve();
        },
      );

      const found = await crawlBoardComments(client, ROOM, true, {
        bound: complete,
        signal: never,
      });

      // Reading the type first would discard every comment in an encrypted
      // room — the rooms where the discussion is most sensitive.
      expect(found.comments.map((c) => c.content.body)).toEqual(["secret"]);
    });
  });

  it("does not decrypt a page fetched for a crawl abandoned while it was in flight", async () => {
    const controller = new AbortController();
    const encrypted = {
      event_id: "$e",
      sender: "@alice:agency.gov",
      origin_server_ts: 1,
      type: "m.room.encrypted",
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "…" },
    };
    const decrypt = vi.fn().mockResolvedValue(undefined);
    const client = {
      createMessagesRequest: () => {
        // The user closes the board while the request is on the wire.
        controller.abort();
        return Promise.resolve({ chunk: [encrypted] });
      },
      decryptEventIfNeeded: decrypt,
    } as unknown as MatrixClient;

    await expect(
      crawlBoardComments(client, ROOM, true, { bound: complete, signal: controller.signal }),
    ).rejects.toThrow(/abandoned/);

    // A page already fetched is a hundred decryptions. Checking only at the
    // top of the loop pays for all of them before noticing.
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("stops decrypting a page the caller has abandoned mid-way", async () => {
    const controller = new AbortController();
    const encrypted = (id: string) => ({
      event_id: id,
      sender: "@alice:agency.gov",
      origin_server_ts: 1,
      type: "m.room.encrypted",
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "…" },
    });
    const { client } = server([{ chunk: [encrypted("$1"), encrypted("$2"), encrypted("$3")] }]);
    let decrypted = 0;
    (
      client.decryptEventIfNeeded as unknown as Mock<(event: never) => Promise<void>>
    ).mockImplementation(() => {
      decrypted += 1;
      controller.abort();
      return Promise.resolve();
    });

    await expect(
      crawlBoardComments(client, ROOM, true, { bound: complete, signal: controller.signal }),
    ).rejects.toThrow(/abandoned/);

    // Decryption is the expensive part, and a page holds a hundred events.
    // Checking only between requests means abandoning one still pays for the
    // rest of the page it was in.
    expect(decrypted).toBe(1);
  });

  it("stops when the caller abandons it", async () => {
    const controller = new AbortController();
    const { client, requests } = server([
      { chunk: [commentEvent("$a", 1)], end: "t1" },
      { chunk: [commentEvent("$b", 2)], end: "t2" },
    ]);
    controller.abort();

    await expect(
      crawlBoardComments(client, ROOM, false, { bound: complete, signal: controller.signal }),
    ).rejects.toThrow(/abandoned/);
    // Checked before the request, so an abandoned crawl costs nothing further.
    expect(requests).toHaveLength(0);
  });
});
