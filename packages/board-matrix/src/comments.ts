import { compareComments, createCursorRegistry } from "@board-kit/contracts";
import type { BoardComment, CommentPage, CommentStore, Point } from "@board-kit/contracts";
import type { BoardCommentEventDTO } from "@chat/contracts/dtos/rooms";

/**
 * `CommentStore` over Matrix timeline events.
 *
 * The catalogue is room STATE; comments are timeline events, because a comment
 * is one message in a conversation rather than a record with a single current
 * value. Two people commenting on one shape must not overwrite each other, and
 * a state event has exactly one value per key. Timeline events are also
 * `events_default` (0), so commenting needs no power-level opt-in.
 *
 * Every rule this implements — flat threads, replies inheriting their root's
 * anchor, whole-thread resolution, rejected unknown ids — comes from
 * `@board-kit/contracts/conformance`, which board-kit's in-memory store runs
 * too. Nothing here decides semantics on its own.
 *
 * **Per room, by necessity.** `CommentStore.reply(commentId, …)` carries no
 * room, and a Matrix event id does not name the room it lives in: `$abc:server`
 * is a server, not a room. A store that tried to resolve one would have to
 * search every joined room, or refuse any id it had not already listed — which
 * would make a reply depend on whether this client happened to have opened the
 * board first. The room is supplied at construction instead, which is how
 * Chat's board surface is scoped anyway.
 *
 * A board id is therefore OPAQUE here. The catalogue encodes a room in it, but
 * that is the catalogue's format and this store has no need of it: the room is
 * already known, so decoding the id would only add a second place to keep that
 * convention — and one that rejects the perfectly ordinary ids the shared
 * contract is written against.
 */

/** What a room's comments look like to this store, and how far back they go. */
export interface RoomCommentHistory {
  readonly comments: readonly BoardCommentEventDTO[];
  /**
   * Whether `comments` is PROVEN to reach the start of the room's history.
   *
   * Stated by whoever supplies it, never inferred here. This store can see
   * where the events it was handed run out, but not whether that is the
   * beginning of the room or merely the beginning of what a client happens to
   * hold — and reaching the start is what hides "load older" and licenses
   * saying a thread is empty.
   *
   * `false` does not mean older comments EXIST. A source answering from a
   * loaded window has not looked, and for a room whose whole history fits in
   * that window there is nothing older at all. It means only that this answer
   * proves nothing about what came before, which is why the page it produces
   * says `unknown` rather than asserting more.
   */
  readonly complete: boolean;
  /**
   * Whether asking the source for more would fetch anything.
   *
   * Not inferable from what comes back: a step back through an encrypted room
   * is several pages of ordinary traffic and may hold no board comments at all
   * while the server's continuation advances. Reading "nothing new arrived" as
   * "cannot page" takes the control away and strands every comment behind that
   * quiet stretch.
   */
  readonly canExtend: boolean;
}

export interface CommentStoreDeps {
  listBoardComments(roomId: string): Promise<RoomCommentHistory>;
  /**
   * Extends the source's history one step further back, and returns all of it.
   *
   * Called only when this store has run out of what it holds and the source has
   * not reached the room's start — never speculatively, because over Matrix a
   * step is a walk through the room's message history and a board surface asks
   * for its comments on every refresh.
   *
   * Idempotent at the start: a source with nothing older returns what it has,
   * which this reads as the end rather than as a failure.
   */
  loadOlderComments(roomId: string): Promise<RoomCommentHistory>;
  sendBoardComment(
    roomId: string,
    content: {
      readonly boardId: string;
      readonly nodeId: string;
      readonly body: string;
      readonly point?: Point;
      readonly parentId?: string;
      readonly resolves?: string;
    },
  ): Promise<string>;
  /** Calls `handler` whenever this room's timeline may have changed. */
  watchRoom(roomId: string, handler: () => void): () => void;
}

const requireBody = (body: string): string => {
  const trimmed = body.trim();
  // Refused before anything is sent: a store that recorded the empty comment
  // and left the caller to notice would put it on everyone's screen.
  if (trimmed === "") throw new Error("A comment needs a body");
  return trimmed;
};

/**
 * The anchor for "nothing of this board has been returned yet".
 *
 * A board can have no comments in a window that is full of another board's, so
 * a page can be empty while the room's history goes on. The cursor still has to
 * name a position, and the position is the start of what is held rather than
 * any comment.
 */
const EXTEND_FROM_START = "";

/** Comments per page. */
const PAGE_SIZE = 50;

/** What one read of the room found, with resolutions separated out. */
interface RoomComments {
  readonly comments: readonly BoardCommentEventDTO[];
  /** Thread roots someone has resolved. */
  readonly resolved: ReadonlySet<string>;
  /** Whether the source reaches the start of the room's history. */
  readonly complete: boolean;
  /** Whether the source can fetch further back. */
  readonly canExtend: boolean;
}

export const createMatrixCommentStore = (deps: CommentStoreDeps, roomId: string): CommentStore => {
  /**
   * Reads the room and sorts what came back.
   *
   * A resolution is its OWN event pointing at a thread root, so the two are
   * separated here rather than at every call site.
   *
   * Ordered by the port's own comparator, over the same fields it names —
   * `origin_server_ts` is `createdAt` and the event id is `commentId`. Sorting
   * by timestamp alone would leave ties for the runtime to break, and a
   * consumer marking a position in the history needs it to mean one comment.
   */
  const shape = (history: RoomCommentHistory): RoomComments => {
    const events = [...history.comments].sort((a, b) =>
      compareComments(
        { createdAt: a.ts, commentId: a.eventId },
        { createdAt: b.ts, commentId: b.eventId },
      ),
    );
    const resolved = new Set<string>();
    const comments: BoardCommentEventDTO[] = [];
    for (const event of events) {
      if (event.content.resolves !== undefined) resolved.add(event.content.resolves);
      else comments.push(event);
    }
    return { comments, resolved, complete: history.complete, canExtend: history.canExtend };
  };

  const read = async (): Promise<RoomComments> => shape(await deps.listBoardComments(roomId));

  /** Asks the source to walk one step further back, and reshapes what it holds. */
  const extend = async (): Promise<RoomComments> => shape(await deps.loadOlderComments(roomId));

  /**
   * One board's comments out of the room's, in the contract's order.
   *
   * A resolution follows its ROOT: resolution is a property of the thread, so a
   * reply whose root is resolved is resolved too.
   */
  const forBoard = (history: RoomComments, boardId: string): BoardComment[] =>
    history.comments
      .filter((event) => event.content.boardId === boardId)
      .map((event) =>
        toRecord(event, history.resolved.has(event.content.parentId ?? event.eventId)),
      );

  const requireComment = (
    comments: readonly BoardCommentEventDTO[],
    commentId: string,
  ): BoardCommentEventDTO => {
    const found = comments.find((event) => event.eventId === commentId);
    if (found === undefined) throw new Error(`No such comment: ${commentId}`);
    return found;
  };

  /** The thread a comment belongs to. Threads are flat, so this is one hop. */
  const rootOf = (
    comments: readonly BoardCommentEventDTO[],
    comment: BoardCommentEventDTO,
  ): BoardCommentEventDTO =>
    comment.content.parentId === undefined
      ? comment
      : (comments.find((event) => event.eventId === comment.content.parentId) ?? comment);

  const toRecord = (event: BoardCommentEventDTO, resolved: boolean): BoardComment => ({
    commentId: event.eventId,
    boardId: event.content.boardId,
    nodeId: event.content.nodeId,
    // Copied, not passed through: the DTO came from the adapter's own read and
    // handing it out would let a reader move a comment by writing to a listing.
    ...(event.content.point === undefined
      ? {}
      : { point: { x: event.content.point.x, y: event.content.point.y } }),
    author: event.sender,
    body: event.content.body,
    createdAt: event.ts,
    resolved,
    ...(event.content.parentId === undefined ? {} : { parentId: event.content.parentId }),
  });

  /**
   * Per-board subscribers, behind ONE room watch.
   *
   * Matrix can only say "this room changed", and in a busy room that is every
   * message. Handing that straight to subscribers would re-list every open
   * thread per message, and would notify boards nothing happened to — which the
   * shared contract forbids. So a signal triggers ONE read, and only the boards
   * whose comments actually differ hear about it.
   */
  const cursors = createCursorRegistry();
  const subscribers = new Map<string, Set<() => void>>();
  let unwatch: (() => void) | null = null;
  /** Last seen state per subscribed board, as a comparable string. */
  const lastSeen = new Map<string, string>();
  // Only the newest read may apply: signals arrive faster than reads resolve,
  // and an older listing would report changes that have already been seen.
  let readGeneration = 0;

  /** What `fingerprint` returns for a board with nothing on it. */
  const EMPTY_FINGERPRINT = "[]";

  /** Everything about a board that a subscriber would want to re-render for. */
  const fingerprint = (boardId: string, state: RoomComments): string =>
    JSON.stringify(
      state.comments
        .filter((event) => event.content.boardId === boardId)
        .map((event) => [
          event.eventId,
          event.content.body,
          state.resolved.has(event.content.parentId ?? event.eventId),
        ]),
    );

  const dispatch = (boardId: string): void => {
    const live = subscribers.get(boardId);
    if (live === undefined) return;
    // Snapshot plus liveness, as everywhere else: a handler that unsubscribes a
    // sibling mid-fan-out must not have it called against torn-down state.
    for (const handler of [...live]) {
      if (!live.has(handler)) continue;
      try {
        handler();
      } catch {
        // A broken listener must not stop its siblings hearing about a comment.
      }
    }
  };

  const onRoomChange = (): void => {
    readGeneration += 1;
    const mine = readGeneration;
    void read().then(
      (state) => {
        if (mine !== readGeneration) return;
        for (const boardId of [...subscribers.keys()]) {
          const next = fingerprint(boardId, state);
          if (lastSeen.get(boardId) === next) continue;
          lastSeen.set(boardId, next);
          dispatch(boardId);
        }
      },
      () => {
        // A failed read is not a change. The next signal tries again; telling
        // subscribers to re-list on a failure would just have them fail too.
      },
    );
  };

  return {
    list: async (boardId, cursor): Promise<CommentPage> => {
      const before = cursor === undefined ? undefined : cursors.redeem(cursor, boardId);

      /**
       * Where the requested page ENDS in this board's comments.
       *
       * Anchored on a comment id, not an offset: comments arriving while a
       * caller pages backwards are NEWER, so they cannot shift what an older
       * page covers. An offset would slide by one per arrival.
       */
      const endOf = (here: readonly BoardComment[]): number => {
        // No anchor: the newest page. `EXTEND_FROM_START` is the same request
        // made after the source has been asked for more — nothing of this board
        // had been returned, so "older than what you gave me" is still "the
        // newest of whatever you have now".
        if (before === undefined || before === EXTEND_FROM_START) return here.length;
        const at = here.findIndex((comment) => comment.commentId === before);
        if (at < 0) {
          // Expired, or from a history this client no longer holds. Refused
          // rather than silently restarting from the newest, which would loop
          // a load-older control on the same page forever.
          throw new Error(`No such comment for cursor: ${before}`);
        }
        return at;
      };

      let history = await read();
      let here = forBoard(history, boardId);
      let end = endOf(here);
      let start = Math.max(0, end - PAGE_SIZE);

      // Out of held comments for this board, and the source has not proven it
      // reached the room's start — so ask it for more.
      //
      // ONLY WITH A CURSOR, which is the reader having pressed "load older".
      // Doing it on the first page would make opening a thread walk the room's
      // message history, which is the cost the whole page contract exists to
      // avoid. Without a cursor this returns `"more"` instead, and the walk
      // happens if and when the reader asks for it.
      if (cursor !== undefined && start === 0 && history.canExtend) {
        history = await extend();
        here = forBoard(history, boardId);
        end = endOf(here);
        start = Math.max(0, end - PAGE_SIZE);
      }

      const page = here.slice(start, end);
      const oldest = page[0];

      // More held HERE: paging continues within what this client already has.
      if (start > 0 && oldest !== undefined) {
        return { comments: page, reach: "more", cursor: cursors.issue(boardId, oldest.commentId) };
      }
      // The source walked back to the room's start, so this is the whole
      // discussion — the one thing that licenses "no comments here yet".
      if (history.complete) return { comments: page, reach: "start" };
      // More to be had from the SOURCE rather than from what is held. An empty
      // page here is fine and expected: a window of an encrypted room can be
      // all ordinary messages, and the reader steps past it.
      if (history.canExtend) {
        // The anchor MOVES only when this page had something to move it to.
        // A window of the room can add nothing for this board — it is a window
        // of the room's messages, not of the board's comments — and restarting
        // from the newest end there would hand back comments already delivered.
        // The sentinel is for a board that has never had an anchor at all.
        return {
          comments: page,
          reach: "more",
          cursor: cursors.issue(boardId, oldest?.commentId ?? before ?? EXTEND_FROM_START),
        };
      }
      // Neither at the start nor able to reach it. Offering a control would
      // fetch the same answer forever; claiming the start would hide whatever
      // this source cannot see past.
      return { comments: page, reach: "unknown" };
    },

    post: async (boardId, nodeId, body, point) => {
      const text = requireBody(body);
      return deps.sendBoardComment(roomId, {
        boardId,
        nodeId,
        body: text,
        ...(point === undefined ? {} : { point: { x: point.x, y: point.y } }),
      });
    },

    reply: async (commentId, body) => {
      const text = requireBody(body);
      const { comments, resolved } = await read();
      // Flattened onto the root, never onto another reply: `m.thread` does not
      // nest, so a reply to a reply belongs to the same thread.
      const root = rootOf(comments, requireComment(comments, commentId));
      // Refused rather than accepted and buried: with no unresolve, a reply to
      // a resolved thread would report success and land somewhere collapsed.
      if (resolved.has(root.eventId)) throw new Error("That thread is resolved");
      await deps.sendBoardComment(roomId, {
        boardId: root.content.boardId,
        // Inherited: `reply` carries no anchor, and a reply that floated free
        // could not be drawn beside what it answers.
        nodeId: root.content.nodeId,
        body: text,
        ...(root.content.point === undefined
          ? {}
          : { point: { x: root.content.point.x, y: root.content.point.y } }),
        parentId: root.eventId,
      });
    },

    resolve: async (commentId) => {
      const { comments } = await read();
      const root = rootOf(comments, requireComment(comments, commentId));
      // A follow-up event, not a redaction or an edit: a redaction would
      // destroy the discussion, and an edit would need the original author.
      // Re-sending for an already-resolved thread is harmless — resolution is a
      // set, so it is idempotent by construction.
      await deps.sendBoardComment(roomId, {
        boardId: root.content.boardId,
        nodeId: root.content.nodeId,
        body: "",
        resolves: root.eventId,
      });
    },

    subscribe: (boardId, handler) => {
      const existing = subscribers.get(boardId) ?? new Set<() => void>();
      existing.add(handler);
      subscribers.set(boardId, existing);
      // Does NOT skip activity: a comment IS activity, so a watcher that
      // ignored it would never see one arrive. The catalogue makes the opposite
      // trade, because for it activity is only ever noise.
      unwatch ??= deps.watchRoom(roomId, onRoomChange);
      // Baselined SYNCHRONOUSLY, as if the board were empty.
      //
      // Reading the real baseline would race the first change: `subscribe` must
      // return at once, so a comment posted while that read is in flight can
      // land inside the baseline and never be reported. Seeding "empty" cannot
      // under-report — anything present differs from it. The cost is one
      // spurious notification for a board that already had comments, the first
      // time the room stirs, and the signal is invalidation-shaped so the
      // consumer just re-lists.
      if (!lastSeen.has(boardId)) lastSeen.set(boardId, EMPTY_FINGERPRINT);
      return () => {
        existing.delete(handler);
        // Identity-checked: a stale handle called twice must not take a
        // replacement's set with it.
        if (existing.size === 0 && subscribers.get(boardId) === existing) {
          subscribers.delete(boardId);
          lastSeen.delete(boardId);
        }
        if (subscribers.size === 0 && unwatch !== null) {
          unwatch();
          unwatch = null;
        }
      };
    },
  };
};
