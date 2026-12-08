import { Direction, Filter, MatrixEvent, type MatrixClient } from "matrix-js-sdk";
import {
  BOARD_COMMENT_EVENT_TYPE,
  isValidCommentTimestamp,
  parseBoardCommentContent,
} from "@chat/contracts/boards/parse";
import type { BoardCommentEventDTO } from "@chat/contracts/dtos/rooms";

/**
 * Walks a room's `/messages` history for board comments.
 *
 * Backwards from the newest event, because that is the direction Matrix pages
 * and the direction a caller topping up cares about. Complete history means
 * walking until the server stops handing back a token; a bounded walk means
 * stopping after a few pages, which is only ever used for a top-up where the
 * rest is already held.
 */

/** Events per `/messages` request. The server may return fewer. */
const PAGE_SIZE = 100;

/**
 * Pages a COMPLETE crawl may walk before giving up.
 *
 * A limit is needed — an unbounded loop against a server that keeps returning
 * tokens never ends. Reaching it THROWS rather than returning what it has: the
 * result of a complete crawl is used as complete history, and a truncated one
 * is indistinguishable from a room with nothing older.
 */
const MAX_PAGES = 500;

/**
 * The server answered a page with the token it was given.
 *
 * Neither the start of the history nor a way forward: following it fetches the
 * same page again. Raised rather than absorbed, because the two things a caller
 * could do with it silently — stop, or keep going — are respectively hiding
 * older comments and looping.
 */
export class CommentPaginationStalled extends Error {
  constructor(roomId: string, token: string) {
    super(`Comment pagination for ${roomId} stalled: the server repeated token ${token}`);
    this.name = "CommentPaginationStalled";
  }
}

export class CommentHistoryTooLong extends Error {
  constructor(roomId: string) {
    super(
      `Board comment history for ${roomId} is longer than ${String(MAX_PAGES)} pages; ` +
        `refusing to report a partial history as complete`,
    );
    this.name = "CommentHistoryTooLong";
  }
}

/**
 * The `/messages` filter for a room.
 *
 * In an UNENCRYPTED room the server can pick out board comments by type, so a
 * whole history costs only the comments in it.
 *
 * In an ENCRYPTED room it cannot: every comment is `m.room.encrypted` on the
 * wire, and a filter naming our type would match nothing at all. The filter has
 * to admit encrypted events, so the crawl walks the room's whole message
 * history and decrypts as it goes. That is the price of comments inheriting the
 * room's encryption — the alternative is sending board discussion in clear text
 * inside a room the user chose to encrypt.
 */
const filterFor = (encrypted: boolean): Filter => {
  const filter = new Filter(null);
  filter.setDefinition({
    room: {
      timeline: {
        limit: PAGE_SIZE,
        types: encrypted
          ? [BOARD_COMMENT_EVENT_TYPE, "m.room.encrypted"]
          : [BOARD_COMMENT_EVENT_TYPE],
      },
    },
  });
  return filter;
};

/**
 * How far a crawl goes, and what running out means.
 *
 * A discriminated pair rather than a page count, because the two differ in what
 * they do when they stop: a window stops quietly because the caller holds the
 * rest, and a complete crawl cannot stop quietly at all. A bare number lets a
 * caller ask for a complete history and get a truncated one.
 */
export type CrawlBound =
  | { readonly kind: "complete" }
  | { readonly kind: "window"; readonly pages: number };

export interface CrawlOptions {
  readonly bound: CrawlBound;
  readonly signal: AbortSignal;
  /**
   * Where to start, from a previous crawl's `next`. Omitted for the newest end.
   *
   * The server's own pagination token, passed back untouched. A caller cannot
   * construct one, and one from another room means nothing here.
   */
  readonly from?: string;
}

/**
 * What one crawl found, and where the next one continues.
 */
export interface CommentCrawl {
  /** Oldest first, so a page renders as a conversation. */
  readonly comments: readonly BoardCommentEventDTO[];
  /**
   * Where to continue for older comments.
   *
   * ABSENT means the server had nothing older to point at — the start of the
   * room's history — which is the one thing that licenses saying a thread is
   * whole. A window that merely ran out of its page budget always carries one.
   */
  readonly next?: string;
}

/**
 * Board comments in a room, oldest first.
 *
 * Rejects if the crawl is abandoned, if the server fails, or if a complete
 * crawl runs past its limit. It never returns a short answer quietly.
 */
export const crawlBoardComments = async (
  client: MatrixClient,
  roomId: string,
  encrypted: boolean,
  options: CrawlOptions,
): Promise<CommentCrawl> => {
  const filter = filterFor(encrypted);
  const found: BoardCommentEventDTO[] = [];
  let token: string | null = options.from ?? null;
  let pages = 0;
  /** Where a caller would continue, or `undefined` at the room's start. */
  let next: string | undefined;

  const requireLive = (): void => {
    if (options.signal.aborted) throw new Error(`Comment crawl for ${roomId} was abandoned`);
  };

  for (;;) {
    requireLive();
    const response = await client.createMessagesRequest(
      roomId,
      token,
      PAGE_SIZE,
      Direction.Backward,
      filter,
    );
    pages += 1;

    // The request itself may have taken a while. Re-checked here so a crawl
    // abandoned mid-flight does not go on to decrypt a page nobody will read.
    requireLive();

    for (const raw of response.chunk) {
      // `room_id` RESTORED: `/messages` may omit it, and decryption needs the
      // room to find the session the event was encrypted for. Same reason the
      // search crawler does it.
      const event = new MatrixEvent({ ...(raw as object), room_id: roomId });
      // Decrypted BEFORE its type is read: in an encrypted room the type is
      // `m.room.encrypted` until this resolves, so parsing first would discard
      // every comment the room has.
      if (event.isEncrypted()) {
        await client.decryptEventIfNeeded(event);
        // Decryption is the expensive part of an encrypted crawl, and a page
        // holds a hundred events. Checked per event so abandoning one stops
        // within an event rather than within a page.
        requireLive();
      }
      const comment = toComment(event);
      if (comment !== null) found.push(comment);
    }

    const offered: string | undefined = response.end;
    // NO TOKEN is the only thing that proves the start of the room's history:
    // the server was asked what comes before this page and had nothing to
    // point at.
    //
    // `next` is CLEARED rather than merely left alone. A page earlier in this
    // same crawl set it, and keeping that value reports a continuation for a
    // crawl that has just reached the start — so the caller walks the same
    // window again and never learns the history is whole.
    if (offered === undefined) {
      next = undefined;
      break;
    }
    // The SAME token back proves no progress, which is not the same thing.
    // Following it again fetches the same page forever, and reading it as the
    // start would declare a history whole while older comments sit behind a
    // token the server keeps handing back.
    if (offered === token) throw new CommentPaginationStalled(roomId, offered);
    token = offered;
    next = offered;

    if (options.bound.kind === "window") {
      // Stops with a CONTINUATION: the window ran out of budget, not out of
      // history, and the difference is the whole point of returning one.
      if (pages >= options.bound.pages) break;
    } else if (pages >= MAX_PAGES) {
      // Cannot stop quietly: what this returns is used as the whole history.
      throw new CommentHistoryTooLong(roomId);
    }
  }

  // Backwards on the wire, oldest first to the caller.
  return next === undefined ? { comments: found.reverse() } : { comments: found.reverse(), next };
};

/** One event as a board comment, or `null` if it is not a readable one. */
const toComment = (event: MatrixEvent): BoardCommentEventDTO | null => {
  if (event.getType() !== BOARD_COMMENT_EVENT_TYPE) return null;
  if (event.isRedacted()) return null;
  const eventId = event.getId();
  const sender = event.getSender();
  if (eventId == null || sender == null) return null;
  // The timestamp is untrusted too, and the comment order is built on it.
  const ts = event.getTs();
  if (!isValidCommentTimestamp(ts)) return null;
  // Untrusted: `events_default` is 0, so anyone in the room may send one.
  const content = parseBoardCommentContent(event.getContent<Record<string, unknown>>());
  return content === null ? null : { eventId, sender, ts, content };
};
