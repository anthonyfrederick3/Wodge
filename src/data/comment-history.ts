import type { BoardCommentEventDTO } from "@chat/contracts/dtos/rooms";
import { compareComments } from "@board-kit/contracts";

/**
 * One room's board comments, held across the surfaces that read them.
 *
 * A WINDOW at a time, not the whole history. Reaching the start of an encrypted
 * room's comments means walking every message it ever held — the server cannot
 * filter them, because on the wire they are all `m.room.encrypted` — so opening
 * a board must not pay for it. `read` loads the most recent window; `extend`
 * walks one further back when a reader asks for more.
 *
 * What it reports is therefore three facts, not one: the comments, whether a
 * walk reached the room's start, and whether asking again would fetch anything.
 * Completeness is EARNED — a load that ran out of continuation tokens — and it
 * is what licenses a `"start"` page and the words "No comments here yet". No
 * loader may claim it by giving up: a truncated answer presented as this
 * cache's is indistinguishable from a room with nothing older.
 *
 * Four things can invalidate what is held, and they are not interchangeable:
 *
 * - A comment ARRIVING is at the recent end, so the room is topped up from the
 *   timeline the client already syncs, at no request.
 * - A REDACTION is applied here directly, with a tombstone, so a response
 *   assembled before it cannot merge the comment back.
 * - ROOM KEYS arriving mean an event skipped as unreadable could be on any page
 *   of any window already walked. Only re-walking that depth revisits it, so
 *   this rebuilds rather than tops up.
 * - LEAVING or logging out drops the room outright, and a load already on the
 *   wire must not put it back.
 *
 * Lives above the per-room `CommentStore` instances, which are rebuilt whenever
 * a board surface remounts. A cache inside one of those would be discarded by
 * the first re-render and walk the room's history again from scratch.
 */

/** One window of a room's comments, and where to continue for older ones. */
export interface CommentWindow {
  readonly comments: readonly BoardCommentEventDTO[];
  /**
   * Where the next window back begins. ABSENT means the start of the room's
   * history is in this window — the one thing that licenses a `"start"` page.
   */
  readonly next?: string;
}

export interface CommentHistoryDeps {
  /**
   * The most recent `windows` windows of a room's comments, in ONE walk.
   *
   * A WINDOW, not the whole history: over Matrix an encrypted room's comments
   * cannot be filtered server-side, so reaching the start means walking every
   * message the room has ever held. Opening a board must not pay for that, and
   * a reader who wants more asks for it.
   *
   * `windows` is one for a first read and the whole held depth for a rebuild.
   * One walk rather than repeated `loadOlder` steps because a rebuild re-reads
   * ground this cache has already covered: stepping would publish a
   * continuation per step, each of them a far end the room had already passed.
   */
  loadWindow(roomId: string, windows: number, signal: AbortSignal): Promise<CommentWindow>;
  /**
   * One window older, continuing from a token this cache was given.
   *
   * Rejects rather than truncating. Returning an empty window with no token
   * would report the start of the room's history, which is the one claim that
   * cannot be made by giving up.
   */
  loadOlder(roomId: string, token: string, signal: AbortSignal): Promise<CommentWindow>;
  /**
   * Comments the room has gained recently — enough to cover anything since the
   * last read. Merged by event id, so overlapping with what is already held is
   * harmless and expected.
   */
  loadRecent(roomId: string, signal: AbortSignal): Promise<readonly BoardCommentEventDTO[]>;
}

/** What this cache holds for a room, and whether it reaches the room's start. */
export interface HeldComments {
  readonly comments: readonly BoardCommentEventDTO[];
  readonly complete: boolean;
}

export interface CommentHistory {
  /** What is held, loading a first window if this room has none. */
  read(roomId: string): Promise<HeldComments>;
  /**
   * Extends what is held one window further back.
   *
   * A no-op for a room already reaching the start — a caller that keeps asking
   * gets the same answer rather than an error, because "there is nothing older"
   * is the answer.
   */
  extend(roomId: string): Promise<HeldComments>;
  /** Tops up a room already read. A room never read is left alone. */
  refresh(roomId: string): Promise<void>;
  /**
   * Records that room keys arrived, so the whole held depth must be walked
   * again. A room never read is left alone.
   *
   * NOT a top-up. What is held was parsed from events this client could read at
   * the time, and one it could NOT read was skipped — on any page of any window
   * already walked. Re-reading the newest page never revisits those: the
   * continuation moved past them long ago, so the comment the keys just made
   * readable stays missing for as long as the session lasts.
   *
   * MARKS rather than walks, unlike `refresh`. A top-up reads a window the
   * client is already holding; a rebuild re-fetches and re-decrypts every page
   * of every window the reader has paged through. Keys arrive in bursts and for
   * every room the user is in, so walking per batch would spend the session
   * re-crawling rooms nobody is looking at. The next read of the room being
   * looked at pays for it once.
   */
  rebuild(roomId: string): void;
  /** Drops events that no longer exist — a redaction, a deletion. */
  remove(roomId: string, eventIds: readonly string[]): void;
  /** Forgets one room: a leave, a tombstone. */
  forget(roomId: string): void;
  /** Forgets everything: logout, or a different account. */
  clear(): void;
  /**
   * How many rooms this cache holds any state for.
   *
   * DIAGNOSTICS, and deliberately part of the interface rather than reached
   * for through the closure. Room signals arrive for every room the user is
   * in, so "does a signal about a room nobody opened leave anything behind"
   * is a question with a real answer and no other way to ask it — and the
   * answer is a slow leak that nothing else would ever surface.
   */
  roomsTracked(): number;
}

interface RoomHistory {
  /** By event id, so a top-up overlapping the tail merges rather than duplicates. */
  readonly byId: Map<string, BoardCommentEventDTO>;
  /**
   * Where the next window back begins, or `undefined` at the room's start.
   *
   * Held per room rather than passed by callers: it names a position in the
   * SERVER's history, which nothing above this cache knows anything about.
   */
  next: string | undefined;
  /**
   * How many windows back this history reaches.
   *
   * What a rebuild has to restore. A rebuild walks from the NEWEST end, so
   * without a depth to aim at it would walk one window and file a history the
   * reader had paged far past as though it were one window deep — and the next
   * key arrival would then rebuild that one window again, missing exactly what
   * the rebuild existed to recover.
   */
  depth: number;
  /**
   * Bumped by every load that moved the far end.
   *
   * Two backwards walks can be in flight at once: the reader presses "load
   * older" while a key-triggered rebuild is on the wire, and both planned from
   * the depth the room had when they started. Whichever commits second would
   * otherwise write its own continuation and depth over the other's, rewinding
   * the history to where it stood before the first one landed.
   */
  farEnd: number;
}

/**
 * An own copy, nested objects included.
 *
 * The cache outlives every reader, so handing back the object it holds lets one
 * consumer edit what the next one sees — and `content` and `point` are where a
 * comment's body and anchor live, so the edit is invisible until someone
 * notices a comment saying something nobody wrote.
 */
const copyEvent = (event: BoardCommentEventDTO): BoardCommentEventDTO => ({
  ...event,
  content: {
    ...event.content,
    ...(event.content.point === undefined
      ? {}
      : { point: { x: event.content.point.x, y: event.content.point.y } }),
  },
});

export const createCommentHistory = (deps: CommentHistoryDeps): CommentHistory => {
  const loaded = new Map<string, RoomHistory>();
  /**
   * Rooms whose history reaches back to the START of the room.
   *
   * Distinct from merely present: what is held is a WINDOW unless a load ran
   * out of continuation tokens. Only a room in here may produce a `"start"`
   * page, which is the claim that licenses "No comments here yet".
   */
  const complete = new Set<string>();
  /**
   * Rooms known to have changed since their history was last brought current.
   *
   * Distinct from completeness, which is about how far BACK the history
   * reaches: a room can be complete and stale at once, and serving it then
   * omits the comment whose arrival set this. Set by every signal, cleared only
   * by a top-up that finishes — so a failed one leaves the room dirty and the
   * next read tries again rather than serving what it has.
   */
  const dirty = new Set<string>();
  /**
   * Rooms whose held windows must all be walked again, not topped up.
   *
   * Set by room keys arriving, and distinct from `dirty` for a reason that is
   * invisible at the call site and total for the reader: a comment ARRIVES at
   * the recent end, which a top-up covers, while keys make an event readable
   * wherever it already sat — any page of any window this cache has been past.
   * Cleared by the walk that covers those windows, so keys arriving DURING one
   * leave the room needing another.
   */
  const needsRebuild = new Set<string>();
  const inFlight = new Map<string, Promise<HeldComments>>();
  /**
   * The rebuild walking each room's held depth, kept OUT of `inFlight`.
   *
   * A rebuild re-fetches and re-decrypts every page of every window held, which
   * for a reader who has paged well back is the most expensive thing this cache
   * does — and it is repair work nobody asked for. Parking "load older" behind
   * it would make a control the reader has just pressed wait on the decryption
   * of pages they are already looking at. The two walk together instead, and
   * the far-end revision is what stops the slower one rewinding the other.
   */
  const rebuilds = new Map<string, Promise<HeldComments>>();
  /**
   * The controllers of the loads that currently OWN each room.
   *
   * Doubles as each load's identity. A load that started before a `forget`
   * finds itself missing from this set — or finds no set at all — and must not
   * commit: the caller who dropped the room knows something that load does not,
   * and letting its result land would resurrect a room the user has left.
   *
   * A SET, because a rebuild and a "load older" walk at the same time and both
   * are legitimate. Holding one controller per room would have whichever
   * started second evict the other, and the evicted walk's comments — really
   * fetched, and really in the room — would be thrown away along with the
   * caller waiting for them.
   *
   * A counter would do the ownership job too, but a counter is never removed:
   * every room ever forgotten would keep an entry for the life of the session,
   * and `roomsTracked` would report zero while holding them. Entries are
   * deleted as their loads settle, so dropping a room really drops it.
   */
  const controllers = new Map<string, Set<AbortController>>();
  /**
   * Events known to be gone, per room.
   *
   * A redaction can land before a crawl commits, or between a `loadRecent`
   * request and its response. Deleting from the map alone loses in both cases:
   * the first has no map to delete from, and the second has the older response
   * merge the event straight back. Every loader result is filtered through
   * these instead.
   */
  const redacted = new Map<string, Set<string>>();

  /**
   * A token per room, replaced whenever the room is dropped.
   *
   * The room's LIFETIME, and it has to be a thing of its own: the load a caller
   * waits behind is not one. That load's controller is deleted the moment it
   * settles, so a `forget` landing after it — but before the caller it was
   * holding up gets to run — has nothing left to abort, and that caller goes on
   * to reload a room which no longer exists.
   *
   * Created on demand and deleted by `invalidate`, so it holds nothing for a
   * room this cache never made anyone wait on.
   */
  const lifetimes = new Map<string, symbol>();

  const lifetimeOf = (roomId: string): symbol => {
    const existing = lifetimes.get(roomId);
    if (existing !== undefined) return existing;
    const token = Symbol(roomId);
    lifetimes.set(roomId, token);
    return token;
  };

  const invalidate = (roomId: string): void => {
    lifetimes.delete(roomId);
    dirty.delete(roomId);
    needsRebuild.delete(roomId);
    complete.delete(roomId);
    // Aborted so a paginating load stops fetching rather than running to
    // completion for an answer nobody may use — and REMOVED, which is what
    // tells that load it no longer owns the room.
    for (const controller of controllers.get(roomId) ?? []) controller.abort();
    controllers.delete(roomId);
    inFlight.delete(roomId);
    rebuilds.delete(roomId);
  };

  /**
   * The cache's order is the PORT's order.
   *
   * Not a local approximation of it. What this returns becomes a page, and a
   * page's boundary is a position in `compareComments` — so a cache ordering
   * two equal timestamps differently from the store hands the paging layer a
   * boundary that is not where it thinks it is. `localeCompare` did exactly
   * that: its answer depends on the runtime's locale, so two clients could
   * disagree about one tie.
   */
  const sorted = (history: RoomHistory): readonly BoardCommentEventDTO[] =>
    [...history.byId.values()]
      .sort((a, b) =>
        compareComments(
          { createdAt: a.ts, commentId: a.eventId },
          { createdAt: b.ts, commentId: b.eventId },
        ),
      )
      .map(copyEvent);

  /**
   * Folds a loader's result into a room.
   *
   * Always MERGES. Every load here is additive — a window extends what is held
   * backwards, a top-up extends it forwards — so nothing a load omits is
   * thereby gone. What is genuinely gone arrives as a redaction and is dropped
   * through `remove`, whose tombstones this filters against.
   */
  const foldIn = (roomId: string, events: readonly BoardCommentEventDTO[]): RoomHistory => {
    const history = loaded.get(roomId) ?? {
      byId: new Map<string, BoardCommentEventDTO>(),
      next: undefined,
      depth: 0,
      farEnd: 0,
    };
    const gone = redacted.get(roomId);
    for (const event of events) {
      // Filtered on the way IN. A response assembled before the redaction still
      // carries the event, and merging it would undo a removal the user has
      // already seen take effect.
      if (gone?.has(event.eventId) === true) continue;
      history.byId.set(event.eventId, copyEvent(event));
    }
    loaded.set(roomId, history);
    return history;
  };

  /**
   * Which end of the history a load fetched — and so what it may report.
   *
   * Intents rather than flags, because the combinations that exist are not the
   * ones independent booleans would permit:
   *
   * - `first` — the newest window for a room holding none. Moves the far end
   *   AND covers the recent one, so it may both set the continuation and
   *   satisfy a pending signal. Depth one by definition.
   * - `rebuild` — the whole held depth again, from the newest end, in one walk.
   *   Carries that depth: filing it as one window would rewind a history the
   *   reader had paged through, and the next key arrival would then re-walk one
   *   window of several — missing again exactly what this existed to recover.
   * - `older` — one window further back. Moves the far end and covers nothing
   *   recent, so it must NOT clear a pending signal: the comment that set it
   *   arrived at the other end of the room and this load never looked there.
   * - `recent` — a top-up. Covers the recent end and knows nothing about the
   *   far one, so it may neither move the continuation nor report the start.
   */
  type LoadKind =
    | { readonly kind: "first" }
    | { readonly kind: "rebuild"; readonly windows: number }
    | { readonly kind: "older" }
    | { readonly kind: "recent" };

  const movesFarEnd = (kind: LoadKind): boolean => kind.kind !== "recent";
  const coversRecent = (kind: LoadKind): boolean => kind.kind !== "older";
  /** Whether this walk re-read the windows BEHIND the newest one. */
  const revisitsHeldDepth = (kind: LoadKind): boolean => kind.kind === "rebuild";

  /**
   * A top-up as a window, carrying NO continuation.
   *
   * It fetched the recent end, so it has nothing to say about the far one — and
   * The `recent` intent is what stops this `undefined` being read as "the start
   * of the room's history was reached".
   */
  const recentAsWindow = async (roomId: string, signal: AbortSignal): Promise<CommentWindow> => ({
    comments: await deps.loadRecent(roomId, signal),
  });

  /**
   * Decides once whatever is running for this room has settled.
   *
   * NOT an `await` in the caller: with nothing in flight this must run `decide`
   * synchronously, or every caller yields before touching the loader and two
   * that arrive together each see an idle room. A failure is not this caller's
   * to report — it belongs to whoever started that load — so it is swallowed
   * and the decision made on whatever state it left behind.
   */
  /**
   * Refuses if the room was dropped since `era` was captured.
   *
   * The lifetime has to be captured BEFORE the wait it guards, because neither
   * the load's outcome nor its controller can report the drop afterwards: one
   * that committed a moment before the room was deleted resolves with data, and
   * its controller is gone by then too.
   *
   * Deciding anyway finds nothing held, loads a window, and puts back a room
   * the user left or a logout cleared.
   */
  const requireSameRoom = (roomId: string, era: symbol): void => {
    if (lifetimes.get(roomId) !== era) {
      throw new Error(`Comment history for ${roomId} was dropped while waiting`);
    }
  };

  const afterRunning = <T>(roomId: string, decide: () => Promise<T>): Promise<T> => {
    const active = inFlight.get(roomId);
    if (active === undefined) return decide();
    const era = lifetimeOf(roomId);
    // RE-CHECKED, not decided straight after. Everyone waiting on one load is
    // released together, so the first to decide starts a load the rest would
    // otherwise talk over — taking ownership of the room from it and leaving
    // that caller to fail with a room that was never dropped.
    //
    // The check and the recursion share ONE continuation deliberately: putting
    // a tick between them lets a sibling released in the same drain decide, and
    // drop the room, after this one has already looked.
    return active
      .catch(() => undefined)
      .then(() => {
        requireSameRoom(roomId, era);
        return afterRunning(roomId, decide);
      });
  };

  const held = (roomId: string): HeldComments => {
    const history = loaded.get(roomId);
    return {
      comments: history === undefined ? [] : sorted(history),
      complete: complete.has(roomId),
    };
  };

  const single = (
    roomId: string,
    kind: LoadKind,
    load: (signal: AbortSignal) => Promise<CommentWindow>,
  ): Promise<HeldComments> => {
    // No collapsing here. Every caller settles the room first, apart from the
    // rebuild a "load older" deliberately walks alongside — and collapsing
    // would be wrong anyway: a caller asking for older comments is not served
    // by a top-up, which never follows the continuation and would report
    // "nothing older" for a window nobody fetched.

    const controller = new AbortController();
    const live = controllers.get(roomId) ?? new Set<AbortController>();
    live.add(controller);
    controllers.set(roomId, live);
    // Claimed up front by a load that fetches the recent end: a change from
    // before it started is already in what comes back, and only a signal
    // arriving DURING it re-marks the room — which the loop below serves.
    //
    // An `older` load claims NOTHING. It is walking backwards from a token and
    // never asks the server about the recent end, so clearing the flag would
    // drop a comment that has arrived and leave it missing until something else
    // happens to mark the room again.
    if (coversRecent(kind)) dirty.delete(roomId);
    // Claimed by the walk that is about to COVER those windows, on the same
    // rule. Keys arriving while it runs made something readable on a page it
    // has already gone past, so the flag they set outlives this walk and the
    // next read walks again.
    if (revisitsHeldDepth(kind)) needsRebuild.delete(roomId);
    // The far end AS THIS LOAD PLANNED IT, so a commit can tell whether another
    // backwards walk has moved it since. Absent history counts as zero: the
    // room this load is about to create has moved nothing yet.
    const farEndAtClaim = loaded.get(roomId)?.farEnd ?? 0;

    const requireOurs = (): void => {
      if (controllers.get(roomId)?.has(controller) !== true) {
        throw new Error(`Comment history for ${roomId} was dropped while loading`);
      }
    };

    const run = (async () => {
      const window = await load(controller.signal);
      requireOurs();
      const history = foldIn(roomId, window.comments);
      // Only a load that walked backwards moves the far end. A top-up leaves it
      // exactly where it was, because it has not looked there.
      //
      // Committed HERE, with the continuation it belongs to, and not after the
      // top-up below. The two facts are independent — how far back the history
      // reaches, and whether it is current — and this one is already settled:
      // the server said there is nothing older. Deferring it past a step that
      // can fail clears the continuation while withholding what replaces it,
      // and the room is then permanently short of both.
      if (movesFarEnd(kind)) {
        // SUPERSEDED: another backwards walk landed while this one was on the
        // wire. Its comments merged above and stay — a load never fetches
        // anything that should not be held — but its account of how far back
        // the history reaches was written before that other walk, and taking it
        // would undo the progress already recorded.
        if (history.farEnd === farEndAtClaim) {
          history.next = window.next;
          if (window.next === undefined) complete.add(roomId);
          else complete.delete(roomId);
          history.depth =
            kind.kind === "older"
              ? history.depth + 1
              : kind.kind === "rebuild"
                ? Math.max(kind.windows, 1)
                : 1;
          history.farEnd += 1;
        } else if (revisitsHeldDepth(kind)) {
          // A superseded rebuild covered nothing it may claim to have covered,
          // so the keys it went out for are outstanding again and the next read
          // walks — at the depth the walk that beat it recorded.
          needsRebuild.add(roomId);
        }
      }

      // A LOOP, not one pass: a comment can arrive during the top-up itself,
      // and one pass would clear the flag, then re-set it, then declare the
      // room current without the comment that set it. Terminates when a top-up
      // runs start to finish with nothing arriving.
      while (dirty.has(roomId)) {
        dirty.delete(roomId);
        const recent = await deps.loadRecent(roomId, controller.signal);
        requireOurs();
        foldIn(roomId, recent);
      }

      // Reached only with nothing outstanding. A rejection anywhere above
      // escapes this, so the room stays dirty and the next read brings it
      // current rather than serving what it has.
      return held(roomId);
    })();

    // A rebuild waits in its OWN slot. Everything else queues behind whatever
    // is in `inFlight`, and a reader pressing "load older" must not queue
    // behind repair work they never asked for.
    const slot = kind.kind === "rebuild" ? rebuilds : inFlight;

    const settled = run
      .catch((cause: unknown) => {
        // Whatever went wrong, this room was not brought current — so it stays
        // dirty and the next read retries. A failure is never cached: caching
        // it would make one bad request permanent for the session.
        //
        // ONLY IF THIS LOAD STILL OWNS THE ROOM. A crawl abandoned by a
        // `forget` fails afterwards, and marking dirty then would hand its
        // failure to whichever crawl has since started for the re-joined room
        // — making that one do a needless top-up, and fail with it.
        if (controllers.get(roomId)?.has(controller) === true) {
          dirty.add(roomId);
          // A rebuild that failed covered none of the windows it claimed at the
          // start, so the keys it went out for are outstanding again.
          if (revisitsHeldDepth(kind)) needsRebuild.add(roomId);
        }
        throw cause instanceof Error ? cause : new Error(String(cause));
      })
      .finally(() => {
        if (slot.get(roomId) === settled) slot.delete(roomId);
        // Hygiene rather than behaviour: the room is already accounted for by
        // its own history or its dirty flag, so dropping this changes nothing
        // observable. It stops a finished load's controller being held for a
        // room that may never be read again.
        const owners = controllers.get(roomId);
        owners?.delete(controller);
        if (owners?.size === 0) controllers.delete(roomId);
      });
    slot.set(roomId, settled);
    return settled;
  };

  /**
   * What a read of this room should do, decided against settled state.
   *
   * Named so it can re-run itself: a caller that waited behind a rebuild has to
   * decide again rather than inheriting that walk's answer.
   */
  const decideRead = async (roomId: string): Promise<HeldComments> => {
    // A rebuild already walking this room is the answer this read wants: it
    // is re-reading the very pages the keys made readable. Collapsing into
    // it is what stops two reads walking them twice.
    //
    // AWAITED, then re-decided, rather than returned. A key batch landing
    // while that walk runs marks the room again, and the re-list it
    // triggers is the only thing that would start the next walk — hand it
    // the walk already running and it resolves when that one does, leaving
    // the room marked and nothing left to act on it. The comment those keys
    // made readable then stays missing until some unrelated event.
    const rebuilding = rebuilds.get(roomId);
    if (rebuilding !== undefined) {
      // Guarded like any other wait. A `forget` or a `clear` can abort that
      // rebuild, and its failure is swallowed here — so without this, deciding
      // afterwards finds nothing held and loads a first window, putting back a
      // room the user left.
      const era = lifetimeOf(roomId);
      await rebuilding.catch(() => undefined);
      requireSameRoom(roomId, era);
      return decideRead(roomId);
    }
    const history = loaded.get(roomId);
    if (history === undefined) {
      return single(roomId, { kind: "first" }, (signal) => deps.loadWindow(roomId, 1, signal));
    }
    // Keys arrived, so an event skipped as unreadable can be anywhere in
    // what was already walked. Re-walks to the same depth from the newest
    // end and merges: nothing held is lost, and what was skipped is read
    // this time. Checked BEFORE staleness — a top-up would answer the
    // signal the keys also raised while never revisiting the older windows,
    // and the room would then look current without the recovered comment.
    if (needsRebuild.has(roomId)) {
      const windows = Math.max(history.depth, 1);
      return single(roomId, { kind: "rebuild", windows }, (signal) =>
        deps.loadWindow(roomId, windows, signal),
      );
    }
    // HELD and CLEAN — two different questions. What is held may be a window
    // rather than the whole history, which is fine and is what `complete`
    // reports; being STALE is not, because serving it omits the comment whose
    // arrival made it stale.
    if (!dirty.has(roomId)) return held(roomId);
    // Held but stale: bring it current rather than loading a first window
    // again, which would discard nothing but would also fetch nothing older.
    return single(roomId, { kind: "recent" }, (signal) => recentAsWindow(roomId, signal));
  };

  return {
    // Decided on SETTLED state. A load in flight changes both answers below,
    // and deciding mid-load either duplicates it or returns what it was about
    // to replace.
    read: (roomId) => afterRunning(roomId, () => decideRead(roomId)),

    extend: (roomId) =>
      afterRunning(roomId, async () => {
        const history = loaded.get(roomId);
        // Nothing held: no continuation to follow, so this is a first read. A
        // caller who extends before reading gets the newest window, which is what
        // reading first would have given them.
        if (history === undefined) {
          return single(roomId, { kind: "first" }, (signal) => deps.loadWindow(roomId, 1, signal));
        }
        const token = history.next;
        // Already at the room's start. Answered rather than refused: "there is
        // nothing older" is the answer, and a caller that keeps asking is not
        // making a mistake.
        if (token === undefined) return held(roomId);
        return single(roomId, { kind: "older" }, (signal) => deps.loadOlder(roomId, token, signal));
      }),

    refresh: async (roomId) => {
      // Nothing at all for a room this cache is not holding or fetching.
      // Wired to room traffic, one comment in every unopened room would
      // otherwise leave a permanent room id here until logout — and there is
      // no history to mark stale, since the first read crawls afresh anyway.
      if (!loaded.has(roomId) && !inFlight.has(roomId)) return;
      // Marked before deciding what to do about it, so a crawl in progress
      // still learns the room moved under it.
      dirty.add(roomId);
      // A crawl is walking pages the server assembled before this change; its
      // own loop will top up from the flag before it resolves. Starting a
      // second load here would race the first. A rebuild counts: it fetches the
      // recent end too, and runs the same loop.
      if (inFlight.has(roomId) || rebuilds.has(roomId)) return;
      // A room whose first window never landed has nothing to top up; only a
      // fresh window load can give it one, and that is `read`'s job.
      if (!loaded.has(roomId)) return;
      await single(roomId, { kind: "recent" }, (signal) => recentAsWindow(roomId, signal));
    },

    rebuild: (roomId) => {
      // Nothing at all for a room this cache is not holding or fetching, on the
      // same grounds as `refresh`: key arrivals are room traffic, so counting
      // the rest would leave a permanent room id here for every room the user
      // is in — while a room nobody has opened re-walks from the server the
      // first time it is read anyway.
      if (!loaded.has(roomId) && !inFlight.has(roomId) && !rebuilds.has(roomId)) return;
      needsRebuild.add(roomId);
      // BOTH, because they are different claims. The keys made older history
      // readable, which only a re-walk reaches; the room is also no longer
      // current, so a `refresh` that gets there first still tops up rather than
      // serving what it has.
      dirty.add(roomId);
    },

    remove: (roomId, eventIds) => {
      // Only for a room this cache is actually holding or fetching. Wired to
      // room traffic, redactions arrive for every room the user is in, and
      // remembering them all would grow a permanent set for rooms no board
      // surface has ever opened. A room read later crawls the server's own
      // history, which no longer contains the redacted event anyway.
      if (!loaded.has(roomId) && !inFlight.has(roomId) && !rebuilds.has(roomId)) return;
      // Remembered even before a crawl commits: there is nothing to delete
      // from yet, but the crawl still running is carrying the event.
      const gone = redacted.get(roomId) ?? new Set<string>();
      for (const eventId of eventIds) gone.add(eventId);
      redacted.set(roomId, gone);

      const history = loaded.get(roomId);
      if (history === undefined) return;
      for (const eventId of eventIds) history.byId.delete(eventId);
    },

    forget: (roomId) => {
      invalidate(roomId);
      loaded.delete(roomId);
      // Tombstones go with the history they describe: the room is gone, and a
      // re-join reads a fresh history from the server.
      redacted.delete(roomId);
    },

    roomsTracked: () =>
      new Set([
        ...loaded.keys(),
        ...inFlight.keys(),
        ...rebuilds.keys(),
        ...controllers.keys(),
        ...lifetimes.keys(),
        ...complete,
        ...dirty,
        ...needsRebuild,
        ...redacted.keys(),
      ]).size,

    clear: () => {
      // Every room this cache knows of in any state, through the one path that
      // drops a room.
      for (const roomId of new Set([
        ...loaded.keys(),
        ...inFlight.keys(),
        ...rebuilds.keys(),
        ...lifetimes.keys(),
        ...complete,
        ...dirty,
        ...needsRebuild,
      ])) {
        invalidate(roomId);
      }
      loaded.clear();
      redacted.clear();
    },
  };
};
