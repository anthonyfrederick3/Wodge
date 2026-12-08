import type { MatrixClient, Room } from "matrix-js-sdk";
import {
  CeremonyError,
  bucketsOf,
  findBucket,
  findPhase,
  isVotePhase,
  type CeremonyContext,
  type CeremonyDefinition,
  type CeremonyState,
  type CeremonyStore,
  type DraftInput,
  type DraftItem,
  type DraftKey,
  type RevealMapping,
  type CeremonyVoteRule,
} from "@board-kit/ceremonies";
import type { Capability, Unsubscribe } from "@board-kit/contracts";
import { STATE_DEFAULT_LEVEL } from "../../lib/rbac";
import {
  CEREMONY_DRAFTS_EVENT,
  CEREMONY_STATE_EVENT,
  CEREMONY_VOTE_EVENT,
  type CeremonyDraftRecord,
  type CeremonyDraftsContent,
  type CeremonySessionContent,
  type RetroSummaryContent,
} from "./matrix-events";
// Restated rather than imported from the SDK. This module is not itself in the
// startup chunk any more, but the read path it shares with `useRetroLive` is,
// and the rule is only worth anything if the whole ceremony tree keeps it —
// one value import is all it takes. The reasoning and the pins: ./sdk-constants.
import { ROOM_POWER_LEVELS_EVENT, SDK_ROOM_STATE_EVENTS, TIMELINE_FORWARDS } from "./sdk-constants";
import {
  liveSessionRecord,
  readLegacySlot,
  readSessionRecords,
  sessionRecordStamp,
  type CeremonySessionRecord,
} from "./session-records";

/**
 * `CeremonyStore` over Matrix, client-side.
 *
 * **Bound to one user.** A Matrix client is authenticated as a single account
 * and writes that account's own room account data, so each participant has
 * their own instance over a shared homeserver. Every method rejects a
 * `CeremonyContext` naming anyone else: the contract says the store must not
 * infer the actor ambiently, and the check turns a UI bug that would silently
 * misattribute a draft into a refusal.
 *
 * `boardId` is the shell's board id — Chat's `${roomId}|${suffix}` — or a bare
 * room id, the form the conformance harness uses. Matrix keeps every ceremony
 * record at ROOM scope (`roomOf` resolves each SDK call). Session records are
 * keyed by their own id (`state_key = sessionId`, room-activities design
 * §3.2), with the legacy single slot (state key `""`) still read — reading
 * both shapes IS the migration. Each record is tagged with the board it
 * belongs to and every read filters on the tag: without that, a multi-board
 * room would serve one board's retro to all of them, and a reveal observed
 * from the wrong board would push drafts onto the wrong document. One
 * consequence is stated rather than hidden — a room runs at most one LIVE
 * retro at a time, whichever board it is for.
 */
export interface MatrixCeremonyStoreDeps {
  readonly client: MatrixClient;
  /** Injected so tests need no fake timers. */
  readonly now?: () => number;
  /**
   * Injected so tests stay deterministic. Defaults to a UUID: a clock alone
   * gives only millisecond entropy, and two sessions started on one board in
   * the same millisecond would share an id — collapsing draft and vote scoping
   * across two different retros.
   */
  readonly newSessionId?: () => string;
  /**
   * The deployment's service-account MXIDs (jam relay, design gateway), kept out
   * of the projected roster — a ceremony's `participants` is a user-facing list
   * (the Activities hub counts it as "N participants"), and a service that only
   * reads room state is not a participant. Defaults to empty, so a host that
   * configures no service, or the conformance harness, sees the raw membership.
   *
   * Applied to the roster PROJECTION only, not to ballot validation: a service
   * never casts a vote, so `readBallots` needs no exclusion, and narrowing its
   * scope here keeps every module-scope tally path untouched.
   */
  readonly serviceAccountIds?: ReadonlySet<string>;
}

const endsAt = (now: number, durationMs: number | undefined): number | undefined =>
  durationMs === undefined ? undefined : now + durationMs;

/**
 * The Matrix room a board id names: everything before the last `|`, matching
 * `scopeOfBoard` in `../matrix-boards` — except that a bare id with no
 * separator passes through whole rather than throwing, because the store's
 * contract tests address boards by bare room id and "not a Chat-shaped id"
 * is not this adapter's refusal to make.
 */
const roomOf = (boardId: string): string => {
  const at = boardId.lastIndexOf("|");
  return at <= 0 ? boardId : boardId.slice(0, at);
};

/** Joined members of the room a board lives in; the projected roster. */
const rosterOf = (client: MatrixClient, boardId: string): readonly string[] => {
  const room = client.getRoom(roomOf(boardId));
  if (!room) return [];
  return room.getJoinedMembers().map((m) => m.userId);
};

/**
 * Aggregate tallies for a session, straight from the validated ballots —
 * across ALL phases, each legacy entry counted exactly once, exactly as the
 * store's `tallies` reports them.
 *
 * Module-scope rather than a store method because the CLOSE sequence needs
 * the counts regardless of the current phase's `talliesVisibleDuringVoting`:
 * hiding tallies exists to prevent bandwagoning DURING voting, and a close is
 * the moment voting is over, whatever phase the facilitator closed from. The
 * store's `tallies` applies the visibility rule and then delegates here.
 */
export const sessionTallies = (
  client: MatrixClient,
  boardId: string,
  session: CeremonySessionContent,
): ReadonlyMap<string, number> => {
  const out = new Map<string, number>();
  for (const ballot of readBallots(client, boardId, session).values()) {
    for (const [nodeId, weight] of ballot.legacy) {
      out.set(nodeId, (out.get(nodeId) ?? 0) + weight);
    }
    for (const bucket of ballot.perPhase.values()) {
      for (const [nodeId, weight] of bucket) {
        out.set(nodeId, (out.get(nodeId) ?? 0) + weight);
      }
    }
  }
  return out;
};

/**
 * One voter's validated ballot: a bucket per vote phase, plus whatever a
 * pre-phase-scoping client recorded with no phase at all.
 */
interface VoterBallot {
  readonly legacy: ReadonlyMap<string, number>;
  readonly perPhase: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

/**
 * The portable contract plus what only this host can offer: the retro close
 * sequence embeds a summary in the frozen record (§3.2), and the portable
 * `endSession` signature has nowhere to carry one. Extending here rather than
 * amending board-kit keeps the contract portable — a host without summaries
 * still conforms — while Chat's close flow gets a typed seam.
 */
export interface MatrixCeremonyStore extends CeremonyStore {
  /**
   * `endSession`, with the close-time summary embedded in the frozen record.
   * The record's `endedAt` is the summary's own — the record and its summary
   * must agree about when the meeting ended.
   */
  endSessionWithSummary(
    boardId: string,
    summary: RetroSummaryContent,
    ctx: CeremonyContext,
  ): Promise<void>;
}

/* eslint-disable @typescript-eslint/require-await --
 * Read-only methods are deliberately `async` despite awaiting nothing. That is
 * what turns a refusal into a rejection: a `throw` inside a non-async function
 * returning a promise propagates at call time, so a caller's `.catch()` never
 * sees it. `CeremonyStore` requires every method to reject rather than throw,
 * and six board-kit conformance cases failed on exactly this. Matrix serves
 * these reads from the local sync cache, so there is genuinely nothing to await.
 */
export const createMatrixCeremonyStore = ({
  client,
  now = () => Date.now(),
  newSessionId = () => crypto.randomUUID(),
  serviceAccountIds = new Set<string>(),
}: MatrixCeremonyStoreDeps): MatrixCeremonyStore => {
  const selfId = client.getUserId();
  if (selfId === null) {
    throw new Error("MatrixCeremonyStore requires an authenticated client");
  }
  const self = selfId;

  /**
   * Successful room-account-data writes that this store has issued.
   *
   * `MatrixClient.setRoomAccountData` resolves when the homeserver accepts the
   * write, before the SDK's room cache necessarily receives its sync echo. A
   * read through `Room.getAccountData` in that window returns the PREVIOUS
   * document. Reflect re-lists immediately after a save and reveal can follow
   * immediately after reflect, so trusting only that cache makes the UI one
   * draft behind and can omit the newest draft from reveal.
   *
   * Kept private to this user-bound store: no room-state subscriber is
   * notified, preserving the rule that draft timing is not public. The whole
   * content is retained because room account data itself is a whole-document
   * last-write-wins register; every write below derives from this same copy.
   */
  const acceptedDrafts = new Map<string, CeremonyDraftsContent>();

  const requireSelf = (ctx: CeremonyContext): void => {
    // The store acts as exactly one user. A mismatch is a caller bug, and
    // proceeding would attribute this user's writes to someone else.
    if (ctx.author !== self) {
      throw new CeremonyError("Forbidden", `this store acts as ${self}, not ${ctx.author}`);
    }
  };

  const requireManage = (ctx: CeremonyContext): void => {
    if (!ctx.canManage) {
      throw new CeremonyError("Forbidden", "requires board management rights");
    }
  };

  const requireCap = (ctx: CeremonyContext, cap: Capability): void => {
    if (!ctx.capabilities.has(cap)) {
      throw new CeremonyError("Forbidden", `requires the ${cap} capability`);
    }
  };

  const requireRoom = (boardId: string): Room => {
    const room = client.getRoom(roomOf(boardId));
    if (!room) throw new CeremonyError("NotFound", `No room ${roomOf(boardId)}`);
    return room;
  };

  /**
   * The records that answer to this BOARD: its own tagged ones, plus any
   * untagged legacy record — one persisted before the tag existed answers to
   * whichever board asks, which is exact for the one-board rooms that
   * produced it. Everything but `startSession` reads through this filter, so
   * board B never mistakes board A's retro for its own: not for the panel,
   * not for the phase narrowing, and above all not for the reveal, which
   * would otherwise push A's drafts onto B's document.
   */
  const recordsFor = (boardId: string): readonly CeremonySessionRecord[] =>
    readSessionRecords(client, roomOf(boardId)).filter(
      (r) => r.content.boardId === undefined || r.content.boardId === boardId,
    );

  /**
   * The session a board id currently names: the LIVE one when it exists —
   * at most one per room (§2.2) — else the most recently started ended one,
   * which is the record the panel still renders "ended" state and the
   * discuss ranking from.
   */
  const readSessionRecord = (boardId: string): CeremonySessionRecord | null => {
    const records = recordsFor(boardId);
    const live = liveSessionRecord(records);
    if (live) return live;
    let newest: CeremonySessionRecord | null = null;
    for (const record of records) {
      if (newest === null || sessionRecordStamp(record) > sessionRecordStamp(newest)) {
        newest = record;
      }
    }
    return newest;
  };

  const readSession = (boardId: string): CeremonySessionContent | null =>
    readSessionRecord(boardId)?.content ?? null;

  const requireSession = (boardId: string): CeremonySessionContent => {
    const session = readSession(boardId);
    if (!session) throw new CeremonyError("NotFound", `No session on ${boardId}`);
    return session;
  };

  /**
   * Projected from room membership at read time, never stored. A roster written
   * into the state event goes stale the moment somebody joins. Service accounts
   * are filtered out here — they are members that read state, not participants —
   * so the count and list the hub renders are people only.
   */
  const roster = (boardId: string): readonly string[] =>
    rosterOf(client, boardId).filter((id) => !serviceAccountIds.has(id));

  /**
   * Writes a session's next form where sessions LIVE — under its own id —
   * and, while the legacy slot still carries this session, catches the slot
   * up afterwards: clients of the previous release read only the slot, and
   * without the second write they would watch a phase that never advances
   * and a retro that never ends. Keyed first because it is the authority;
   * a crash between the writes leaves a stale slot copy that every read
   * here supersedes by id.
   *
   * Whether to catch up is asked of the RAW slot on every write, never of
   * the record's provenance: once a keyed write lands while its slot
   * catch-up crashes, every subsequent read serves the keyed copy — so a
   * `record.stateKey` test would answer "keyed" forever and strand
   * pre-keying clients in the stale slot for every later advance and end.
   */
  const writeSession = async (
    boardId: string,
    record: CeremonySessionRecord,
    next: CeremonySessionContent,
  ): Promise<void> => {
    await client.sendStateEvent(roomOf(boardId), CEREMONY_STATE_EVENT, next, next.sessionId);
    const slot = readLegacySlot(client, roomOf(boardId));
    if (record.stateKey === "" || slot?.sessionId === next.sessionId) {
      await client.sendStateEvent(roomOf(boardId), CEREMONY_STATE_EVENT, next, "");
    }
  };

  const requireSessionRecord = (boardId: string): CeremonySessionRecord => {
    const record = readSessionRecord(boardId);
    if (!record) throw new CeremonyError("NotFound", `No session on ${boardId}`);
    return record;
  };

  /**
   * Ends the board's session — after CLEARING every shadowed live claim in
   * the room. A mutually-blind start race (see `liveSessionRecord`) can
   * leave a second live record the election merely outvotes, and the end of
   * the elected session is exactly when the election would otherwise
   * promote it into the room's next live retro. Cleared, not ended: a claim
   * no conforming client could see never became a session — every draft and
   * ballot went to the elected id — so freezing it would forge a completed
   * retro into listings and into a retried close's newest-frozen selection.
   *
   * Shadows go FIRST, the winner's own write LAST: a crash in between
   * leaves the winner live, so a retry re-elects the winner (it holds the
   * earliest stamp by construction) and re-runs the sweep — whereas ending
   * the winner first would let a crashed sweep hand the election to the
   * surviving shadow, which a retry would then archive and summarize as a
   * real meeting. Swept here, at the one place every end path funnels
   * through, rather than in each flow above the store.
   */
  const freeze = async (
    boardId: string,
    finalize: (session: CeremonySessionContent) => CeremonySessionContent,
  ): Promise<void> => {
    const record = requireSessionRecord(boardId);
    const frozen = finalize(record.content);
    for (const other of readSessionRecords(client, roomOf(boardId))) {
      if (other.content.endedAt !== undefined) continue;
      if (other.content.sessionId === frozen.sessionId) continue;
      await client.sendStateEvent(
        roomOf(boardId),
        CEREMONY_STATE_EVENT,
        // The cleared form Matrix itself uses for redacted state; every
        // read here skips a record with no sessionId. Cleared at the key
        // the record LIVES under, slot or keyed.
        {} as unknown as CeremonySessionContent,
        other.stateKey,
      );
    }
    await writeSession(boardId, record, frozen);
  };

  /**
   * The room's own permission model, read rather than assumed. `state_default`
   * is 50, so a ceremony room that has not opted in refuses every ballot.
   */
  const canSendState = (boardId: string, eventType: string): boolean => {
    const room = client.getRoom(roomOf(boardId));
    const state = room?.getLiveTimeline().getState(TIMELINE_FORWARDS);
    const content = state?.getStateEvents(ROOM_POWER_LEVELS_EVENT, "")?.getContent<{
      users?: Record<string, number>;
      events?: Record<string, number>;
      users_default?: number;
      state_default?: number;
    }>();
    // `rbac.levelFor` is deliberately not reused: it falls back to the constant
    // 50 and ignores a room's own `state_default`, which a ceremony room may
    // legitimately set. The shared constant is the last resort, not the first.
    const required = content?.events?.[eventType] ?? content?.state_default ?? STATE_DEFAULT_LEVEL;
    const mine = content?.users?.[self] ?? content?.users_default ?? 0;
    return mine >= required;
  };

  const toState = (boardId: string, session: CeremonySessionContent): CeremonyState => ({
    sessionId: session.sessionId,
    definition: session.definition,
    currentPhaseId: session.currentPhaseId,
    ...(session.phaseEndsAt === undefined ? {} : { phaseEndsAt: session.phaseEndsAt }),
    ...(session.endedAt === undefined ? {} : { endedAt: session.endedAt }),
    participants: roster(boardId),
  });

  const sameDraftContent = (left: CeremonyDraftsContent, right: CeremonyDraftsContent): boolean =>
    left.sessionId === right.sessionId &&
    left.drafts.length === right.drafts.length &&
    left.drafts.every((draft, index) => {
      const other = right.drafts[index];
      return (
        draft.draftId === other?.draftId &&
        draft.text === other.text &&
        draft.bucket === other.bucket &&
        draft.anonymous === other.anonymous &&
        draft.revealedNodeId === other.revealedNodeId
      );
    });

  const readDrafts = (boardId: string, sessionId: string): readonly CeremonyDraftRecord[] => {
    const roomId = roomOf(boardId);
    const room = client.getRoom(roomId);
    const content = room
      ?.getAccountData(CEREMONY_DRAFTS_EVENT)
      ?.getContent<Partial<CeremonyDraftsContent>>();
    const accepted = acceptedDrafts.get(roomId);
    if (accepted?.sessionId === sessionId) {
      // Once sync carries the exact write we retained, the SDK cache is safe
      // to trust again. This lets a later update from another tab of the same
      // account become visible instead of being masked for this store's life.
      if (
        content?.sessionId === accepted.sessionId &&
        Array.isArray(content.drafts) &&
        sameDraftContent(accepted, { sessionId: content.sessionId, drafts: content.drafts })
      ) {
        acceptedDrafts.delete(roomId);
      } else {
        return accepted.drafts;
      }
    }
    // Scoped by session: room account data survives across sessions, so a
    // second retro on this board must not inherit the first one's drafts.
    if (content?.sessionId !== sessionId) return [];
    return content.drafts ?? [];
  };

  const writeDrafts = async (
    boardId: string,
    sessionId: string,
    drafts: readonly CeremonyDraftRecord[],
  ): Promise<void> => {
    // Room-scoped like every ceremony record; the SESSION id scopes it to the
    // board, since the id is minted from the full board id below.
    const content: CeremonyDraftsContent = { sessionId, drafts };
    await client.setRoomAccountData(roomOf(boardId), CEREMONY_DRAFTS_EVENT, content);
    // Commit the local authority only AFTER the server accepts the write. A
    // failed write must not render or reveal a draft nothing persisted.
    acceptedDrafts.set(roomOf(boardId), content);
  };

  const asDraftItem = (record: CeremonyDraftRecord): DraftItem => ({
    draftId: record.draftId,
    text: record.text,
    bucket: record.bucket,
    author: self,
    // Absent stays absent — the runner reads a missing flag as anonymous,
    // and inventing a value here would erase the legacy distinction.
    ...(record.anonymous === undefined ? {} : { anonymous: record.anonymous }),
    ...(record.revealedNodeId === undefined ? {} : { revealedNodeId: record.revealedNodeId }),
  });

  const currentPhase = (session: CeremonySessionContent) =>
    findPhase(session.definition, session.currentPhaseId);

  return {
    startSession: async (boardId, def: CeremonyDefinition, ctx) => {
      requireSelf(ctx);
      requireManage(ctx);
      requireRoom(boardId);

      // EVERY record in the room, not the board-filtered view: the room runs
      // one live session at a time, and silently starting over another
      // board's running retro would discard drafts nobody has revealed yet —
      // the exact loss the SessionActive refusal exists to prevent, whichever
      // board it is for. This is also what arbitrates the start race (§2.2):
      // the loser's generated id has been written nowhere, so abandoning it
      // abandons nothing.
      const running = liveSessionRecord(readSessionRecords(client, roomOf(boardId)));
      if (running) {
        throw new CeremonyError(
          "SessionActive",
          `A session is already running on ${running.content.boardId ?? boardId}`,
        );
      }
      // `.at(0)` rather than `[0]`: this project does not set
      // `noUncheckedIndexedAccess`, so index access types as always-present and
      // the guard reads as dead code. It is not — `definition` arrives on a
      // room state event, which is untrusted input whatever the types say. An
      // explicit `| undefined` annotation does not help, since TS narrows it
      // straight back on assignment; `.at()` returns `T | undefined` always.
      const first = def.phases.at(0);
      if (!first) throw new CeremonyError("InvalidPhase", "definition has no phases");
      // Duplicate bucket ids make the later column impossible to target —
      // refused before a session exists to be wrong in (conformance-pinned).
      const seenBuckets = new Set<string>();
      for (const bucket of bucketsOf(def)) {
        if (seenBuckets.has(bucket.id)) {
          throw new CeremonyError("InvalidDefinition", `duplicate bucket id ${bucket.id}`);
        }
        seenBuckets.add(bucket.id);
      }

      const startedAt = now();
      const at = endsAt(startedAt, first.defaultDurationMs);
      const content: CeremonySessionContent = {
        // Board-scoped for legibility — and it scopes the drafts and ballots
        // that carry it — but the uniqueness comes from `newSessionId`, not
        // the clock.
        sessionId: `${boardId}:${newSessionId()}`,
        // The tag every read filters on; see CeremonySessionContent.boardId.
        boardId,
        definition: def,
        currentPhaseId: first.id,
        startedAt,
        ...(at === undefined ? {} : { phaseEndsAt: at }),
      };
      // Keyed under its own id (§3.2). The slot is never written any more,
      // only read — new sessions are invisible to pre-keying clients, which
      // is the accepted cost of the migration; a KEYED write that landed in
      // the slot instead would collide with whatever legacy record sits there.
      await client.sendStateEvent(
        roomOf(boardId),
        CEREMONY_STATE_EVENT,
        content,
        content.sessionId,
      );
      return toState(boardId, content);
    },

    endSession: async (boardId, ctx) => {
      requireSelf(ctx);
      requireManage(ctx);
      // A legacy session freezes UNDER ITS ID (§3.2): writeSession puts the
      // frozen record at the keyed home and catches the slot up after.
      await freeze(boardId, (session) => ({ ...session, endedAt: now() }));
    },

    endSessionWithSummary: async (boardId, summary, ctx) => {
      requireSelf(ctx);
      requireManage(ctx);
      // endedAt is the summary's own close stamp, not a second now(): the
      // record and its embedded summary must agree about when the meeting
      // ended, and the caller computed the summary moments before this write.
      await freeze(boardId, (session) => ({ ...session, endedAt: summary.endedAt, summary }));
    },

    getState: async (boardId, ctx) => {
      requireSelf(ctx);
      requireCap(ctx, "view");
      const session = readSession(boardId);
      return session ? toState(boardId, session) : null;
    },

    advance: async (boardId, toPhaseId, ctx) => {
      requireSelf(ctx);
      requireManage(ctx);
      const record = requireSessionRecord(boardId);
      const session = record.content;
      const phase = findPhase(session.definition, toPhaseId);
      if (!phase) throw new CeremonyError("InvalidPhase", `Unknown phase ${toPhaseId}`);

      // Recomputed, and dropped entirely when the new phase is untimed —
      // otherwise a stale deadline follows the ceremony around.
      const at = endsAt(now(), phase.defaultDurationMs);
      const { phaseEndsAt: _drop, ...rest } = session;
      const next: CeremonySessionContent =
        at === undefined
          ? { ...rest, currentPhaseId: toPhaseId }
          : { ...rest, currentPhaseId: toPhaseId, phaseEndsAt: at };
      await writeSession(boardId, record, next);
      return toState(boardId, next);
    },

    putDraft: async (boardId, input: DraftInput, ctx): Promise<DraftKey> => {
      requireSelf(ctx);
      requireCap(ctx, "edit");
      const session = requireSession(boardId);

      const phase = currentPhase(session);
      if (phase?.mode !== "private-draft") {
        throw new CeremonyError(
          "InvalidPhase",
          `drafts may only be written during a private-draft phase (currently ${session.currentPhaseId})`,
        );
      }

      // Declared vocabulary: an unknown bucket is a client bug, and accepting
      // it would strand the draft outside every column at reveal. Gated on
      // the field actually being DECLARED: a session persisted by a release
      // predating buckets has none, and rejecting every draft would strand
      // the running ceremony mid-upgrade — those drafts grandfather through
      // and reveal into the overflow column.
      // PRESENCE of the field is the gate, not the list's emptiness or its
      // well-formedness: buckets: [] declares that nothing is valid, and a
      // present-but-malformed value is a broken declaration — both validate
      // (and reject what they cannot vouch for). Only a record from before
      // the field existed — genuinely ABSENT — grandfathers through.
      const declared = "buckets" in session.definition;
      if (declared && findBucket(session.definition, input.bucket) === undefined) {
        throw new CeremonyError(
          "UnknownBucket",
          `no bucket ${input.bucket} in this ceremony's definition`,
        );
      }

      // Upsert by draftId. Within one user's account data the author is
      // implicit, so the composite key collapses to the id here.
      const drafts = readDrafts(boardId, session.sessionId);
      const record: CeremonyDraftRecord = {
        draftId: input.draftId,
        text: input.text,
        bucket: input.bucket,
        anonymous: input.anonymous,
      };
      const index = drafts.findIndex((d) => d.draftId === input.draftId);
      const next =
        index === -1
          ? [...drafts, record]
          : drafts.map((d, i) => (i === index ? { ...d, ...record } : d));

      // Writes only this user's own account data, so no public state changes
      // and no subscriber is notified — drafting must not be observable.
      await writeDrafts(boardId, session.sessionId, next);
      return { author: self, draftId: input.draftId };
    },

    listOwnDrafts: async (boardId, ctx) => {
      requireSelf(ctx);
      requireCap(ctx, "view");
      const session = requireSession(boardId);
      return readDrafts(boardId, session.sessionId).map(asDraftItem);
    },

    listOwnRevealableDrafts: async (boardId, ctx) => {
      requireSelf(ctx);
      requireCap(ctx, "view");
      const session = requireSession(boardId);
      return readDrafts(boardId, session.sessionId)
        .filter((d) => d.revealedNodeId === undefined)
        .map(asDraftItem);
    },

    markRevealed: async (boardId, mappings: readonly RevealMapping[], ctx) => {
      requireSelf(ctx);
      requireCap(ctx, "edit");
      const session = requireSession(boardId);
      const drafts = readDrafts(boardId, session.sessionId);

      // Whole batch validated before anything is written. A partial write
      // cannot be repaired by a retry: the runner derives its idempotency key
      // from the pending set, so a smaller set hashes differently, misses the
      // original record, and re-applies.
      const seenInBatch = new Map<string, string>();
      for (const { key, nodeId } of mappings) {
        // Not merely a self-check: this store can only write its own account
        // data, so another author's mapping is unwritable as well as forbidden.
        if (key.author !== ctx.author) {
          throw new CeremonyError(
            "Forbidden",
            `cannot mark ${key.author}'s draft revealed as ${ctx.author}`,
          );
        }
        if (nodeId === "") {
          throw new CeremonyError(
            "InvalidPhase",
            `nodeId is empty for draft ${key.author}/${key.draftId}`,
          );
        }
        const existing = drafts.find((d) => d.draftId === key.draftId);
        if (!existing) {
          throw new CeremonyError(
            "NotFound",
            `no draft ${key.author}/${key.draftId} on ${boardId}`,
          );
        }
        if (existing.revealedNodeId !== undefined && existing.revealedNodeId !== nodeId) {
          throw new CeremonyError(
            "AlreadyRevealed",
            `draft ${key.author}/${key.draftId} is already revealed as ` +
              `${existing.revealedNodeId}, cannot re-reveal as ${nodeId}`,
          );
        }
        const earlier = seenInBatch.get(key.draftId);
        if (earlier !== undefined && earlier !== nodeId) {
          throw new CeremonyError(
            "AlreadyRevealed",
            `draft ${key.author}/${key.draftId} appears twice in one batch, ` +
              `mapped to both ${earlier} and ${nodeId}`,
          );
        }
        seenInBatch.set(key.draftId, nodeId);
      }

      const byId = new Map(seenInBatch);
      await writeDrafts(
        boardId,
        session.sessionId,
        drafts.map((d) => {
          const nodeId = byId.get(d.draftId);
          return nodeId === undefined ? d : { ...d, revealedNodeId: nodeId };
        }),
      );
    },

    castVote: async (boardId, nodeId, weight, ctx) => {
      requireSelf(ctx);
      requireCap(ctx, "comment");
      const session = requireSession(boardId);
      const phase = currentPhase(session);
      if (!phase || !isVotePhase(phase)) {
        throw new CeremonyError("InvalidPhase", "not in a voting phase");
      }
      const rule = phase.voteRule;

      // A negative weight would refund budget and drive tallies negative; zero
      // is not a vote. Number.isInteger also excludes NaN, Infinity, fractions.
      if (!Number.isInteger(weight) || weight < 1) {
        throw new CeremonyError(
          "VoteRejected",
          `weight must be a positive integer, got ${String(weight)}`,
        );
      }

      if (rule.allowSelfVote === false) {
        // Answerable only from this voter's own bookkeeping — whether THEY
        // authored the node. Another participant's authorship is private, which
        // is why the rule is enforceable per-voter and not room-wide.
        const own = readDrafts(boardId, session.sessionId).some((d) => d.revealedNodeId === nodeId);
        if (own) {
          throw new CeremonyError("VoteRejected", "self-voting is disabled for this phase");
        }
      }

      // Checked before doing any work, so the failure names the cause. Without
      // it the homeserver rejects the write with an opaque 403 after every
      // local rule has already passed.
      if (!canSendState(boardId, CEREMONY_VOTE_EVENT)) {
        throw new CeremonyError(
          "Forbidden",
          `room ${boardId} does not permit ${self} to send ${CEREMONY_VOTE_EVENT}; ` +
            `apply CEREMONY_POWER_LEVEL_OVERRIDES when provisioning it`,
        );
      }

      // Budget and maxPerNode are per PHASE — the rule reads "votes a
      // participant may cast in this phase" — so only the CURRENT phase's
      // bucket counts as spent... plus the legacy entries, which recorded no
      // phase and therefore count toward every phase's budget: the one
      // reading that can never enable overspend.
      const phaseId = session.currentPhaseId;
      const ballots = readBallots(client, boardId, session);
      const mine: VoterBallot = ballots.get(self) ?? {
        legacy: new Map<string, number>(),
        perPhase: new Map<string, ReadonlyMap<string, number>>(),
      };
      const bucket = mine.perPhase.get(phaseId) ?? new Map<string, number>();
      const alreadyHere = bucket.get(nodeId) ?? 0;
      const alreadyLegacy = mine.legacy.get(nodeId) ?? 0;
      const spent =
        [...bucket.values()].reduce((sum, w) => sum + w, 0) +
        [...mine.legacy.values()].reduce((sum, w) => sum + w, 0);

      if (rule.maxPerNode !== undefined && alreadyHere + alreadyLegacy + weight > rule.maxPerNode) {
        throw new CeremonyError("VoteRejected", `Over maxPerNode (${String(rule.maxPerNode)})`);
      }
      if (spent + weight > rule.budget) {
        throw new CeremonyError("VoteRejected", `Over budget (${String(rule.budget)})`);
      }

      // The whole ballot is rewritten, so there is one event per voter and no
      // ordering to reconcile. Every other phase's bucket — and any legacy
      // field — rides along verbatim: this write must not launder them away.
      // The homeserver rejects it unless the state key matches the sender.
      const phaseVotes: Record<string, Record<string, number>> = {};
      for (const [pid, b] of mine.perPhase) phaseVotes[pid] = Object.fromEntries(b);
      phaseVotes[phaseId] = { ...Object.fromEntries(bucket), [nodeId]: alreadyHere + weight };
      await client.sendStateEvent(
        roomOf(boardId),
        CEREMONY_VOTE_EVENT,
        {
          sessionId: session.sessionId,
          ...(mine.legacy.size === 0 ? {} : { votes: Object.fromEntries(mine.legacy) }),
          phaseVotes,
        },
        self,
      );
    },

    tallies: async (boardId, ctx) => {
      requireSelf(ctx);
      requireCap(ctx, "view");
      const session = requireSession(boardId);
      const phase = currentPhase(session);
      const rule = phase && isVotePhase(phase) ? phase.voteRule : undefined;
      if (rule && !rule.talliesVisibleDuringVoting) return null;

      // Aggregated across ALL phases — public counts are cumulative, so the
      // discuss ranking reflects the whole retro — with each legacy entry
      // counted exactly once. The aggregation lives at module scope because
      // the close sequence needs it past this visibility gate.
      return sessionTallies(client, boardId, session);
    },

    subscribe: (boardId, ctx, handler): Unsubscribe => {
      requireSelf(ctx);
      requireCap(ctx, "view");
      requireSession(boardId);

      // Room state only. Drafts live in account data and deliberately produce
      // no emission — a subscriber must not be able to infer that somebody
      // drafted, let alone when.
      const onState = (): void => {
        const session = readSession(boardId);
        if (session) handler(toState(boardId, session));
      };
      client.on(SDK_ROOM_STATE_EVENTS, onState);
      return () => {
        client.off(SDK_ROOM_STATE_EVENTS, onState);
      };
    },
  };
};

/**
 * Every voter's ballot for this session, validated.
 *
 * **Public Matrix input is not ceremony state until it has been checked.**
 * Anyone in the room can PUT their own ballot with a hand-rolled client, so
 * `castVote`'s validation constrains only well-behaved clients. A ballot with
 * a negative weight would refund budget, a fractional or NaN weight would
 * corrupt tallies, and one exceeding the rule would out-vote everyone. The
 * read path therefore re-applies every constraint and drops ballots that fail.
 *
 * Dropped whole rather than clamped: a ballot breaking the rule is not a
 * partially valid vote, and clamping would need an ordering over a map that
 * has none. A conforming client never produces one, and a voter can only
 * invalidate their own.
 *
 * Each phase's bucket is validated against THAT phase's rule, read from the
 * session's stored definition — an unknown or non-vote phase id cannot be
 * validated, so a ballot naming one is dropped. Legacy entries (the
 * pre-phase `votes` field) are validated against the CURRENT phase's rule,
 * as they were before the split, and the per-phase check also charges them
 * against every bucket — their recording client never said which phase they
 * belonged to, and the conservative reading can never enable overspend.
 */
function readBallots(
  client: MatrixClient,
  boardId: string,
  session: CeremonySessionContent,
): ReadonlyMap<string, VoterBallot> {
  const room = client.getRoom(roomOf(boardId));
  const state = room?.getLiveTimeline().getState(TIMELINE_FORWARDS);
  const out = new Map<string, VoterBallot>();
  const joined: ReadonlySet<string> = new Set(rosterOf(client, boardId));
  const votePhases = session.definition.phases.filter(isVotePhase);
  for (const event of state?.getStateEvents(CEREMONY_VOTE_EVENT) ?? []) {
    const sender = event.getStateKey();
    if (sender == null) continue;
    // Matrix only enforces sender == state_key for keys beginning with `@`.
    // Since this event type is writable at PL0, any other key is unowned: a
    // single member could otherwise write "mallory-1", "mallory-2", … and
    // mint an unlimited electorate.
    //
    // The membership check below strictly subsumes this one — a non-MXID key
    // is never a joined member — so removing this line alone changes no
    // behaviour, and mutation testing confirms it. It stays as an explicit,
    // cheap statement of the rule, so that anyone loosening the membership
    // filter later does not silently reopen the forged-key hole.
    if (!sender.startsWith("@")) continue;
    // A ballot from someone no longer in the room is not a participant's
    // vote. Their state event survives being removed from the room; the
    // vote should not. THIS is the load-bearing guard of the two.
    if (!joined.has(sender)) continue;
    // Read as `unknown`, not as `Partial<CeremonyVoteContent>`. Declaring the
    // shape of data a stranger PUT into the room asserts exactly what cannot
    // be assumed, and would make the runtime guards below look redundant.
    const content = event.getContent<{
      sessionId?: unknown;
      votes?: unknown;
      phaseVotes?: unknown;
    }>();
    if (content.sessionId !== session.sessionId) continue;

    // Legacy entries charge EVERY phase's budget, so they must also FIT
    // every declared vote phase's rule — not merely the current one's,
    // which is undefined outside a vote phase: validated only there, an
    // oversized legacy forgery would wait out the voting and surface in
    // the discuss ranking. A definition declaring no vote phase at all has
    // no rule a legacy ballot could ever have been cast under, so it is
    // dropped whole.
    const legacy = validLegacy(content.votes, votePhases);
    if (legacy === null) continue;
    const legacySpent = [...legacy.values()].reduce((sum, w) => sum + w, 0);

    const perPhase = new Map<string, ReadonlyMap<string, number>>();
    if (content.phaseVotes !== undefined) {
      if (
        typeof content.phaseVotes !== "object" ||
        content.phaseVotes === null ||
        Array.isArray(content.phaseVotes)
      ) {
        continue;
      }
      let invalid = false;
      for (const [phaseId, rawBucket] of Object.entries(
        content.phaseVotes as Record<string, unknown>,
      )) {
        const phase = findPhase(session.definition, phaseId);
        if (phase === undefined || !isVotePhase(phase)) {
          invalid = true;
          break;
        }
        const bucket = validBallot(rawBucket, phase.voteRule);
        if (bucket === null) {
          invalid = true;
          break;
        }
        // The legacy entries charge every phase's budget, so the COMBINED
        // spend must fit each bucket's rule too — `validBallot` saw only
        // the bucket. Same for per-node caps.
        const bucketSpent = [...bucket.values()].reduce((sum, w) => sum + w, 0);
        if (bucketSpent + legacySpent > phase.voteRule.budget) {
          invalid = true;
          break;
        }
        if (
          phase.voteRule.maxPerNode !== undefined &&
          [...bucket].some(
            ([nodeId, w]) =>
              w + (legacy.get(nodeId) ?? 0) > (phase.voteRule.maxPerNode ?? Infinity),
          )
        ) {
          invalid = true;
          break;
        }
        perPhase.set(phaseId, bucket);
      }
      if (invalid) continue;
    }

    out.set(sender, { legacy, perPhase });
  }
  return out;
}

/**
 * A legacy no-phase bucket, valid under EVERY declared vote phase's rule —
 * see the call site for why "every" — or an empty map when the field is
 * absent, or null when anything disqualifies it.
 */
function validLegacy(
  votes: unknown,
  votePhases: readonly { readonly voteRule: CeremonyVoteRule }[],
): ReadonlyMap<string, number> | null {
  if (votes === undefined) return new Map<string, number>();
  if (votePhases.length === 0) return null;
  let parsed: ReadonlyMap<string, number> | null = null;
  for (const phase of votePhases) {
    parsed = validBallot(votes, phase.voteRule);
    if (parsed === null) return null;
  }
  return parsed;
}

function validBallot(
  votes: unknown,
  rule: CeremonyVoteRule | undefined,
): ReadonlyMap<string, number> | null {
  // An array is an object too, and `Object.entries` would happily yield its
  // indices as node ids.
  if (typeof votes !== "object" || votes === null || Array.isArray(votes)) return null;

  const out = new Map<string, number>();
  let total = 0;
  for (const [nodeId, weight] of Object.entries(votes as Record<string, unknown>)) {
    // Number.isInteger already excludes NaN, Infinity and fractions.
    if (typeof weight !== "number" || !Number.isInteger(weight) || weight < 1) return null;
    if (rule?.maxPerNode !== undefined && weight > rule.maxPerNode) return null;
    total += weight;
    out.set(nodeId, weight);
  }
  if (rule !== undefined && total > rule.budget) return null;
  return out;
}
