import type { CeremonyDefinition } from "@board-kit/ceremonies";
import {
  CEREMONY_POWER_LEVEL_OVERRIDES,
  CEREMONY_STATE_EVENT_TYPE,
  CEREMONY_VOTE_EVENT_TYPE,
} from "@chat/contracts/boards/parse";

/**
 * Matrix wire format for ceremonies.
 *
 * Three primitives, chosen by who must be able to read and write each piece:
 *
 * | Data | Primitive | Why |
 * |---|---|---|
 * | Session state | room **state event** | Public to the room, writable only at PL 50 — matches `canManage` |
 * | Drafts | room **account data** | Per-user and private; no other user can read it, which is the whole basis of participant-driven reveal |
 * | Votes | **room state event, `state_key` = voter id** | Complete and always synced, and Matrix's auth rules already enforce that a `state_key` beginning with `@` may only be written by that user |
 */

/**
 * The state event names live in `@chat/contracts` beside `BOARD_EVENT_TYPES`,
 * because room provisioning (`enableBoards`, in every data layer) must name
 * them without importing this adapter. Re-exported here so the adapter and
 * its tests keep one import for the whole wire format.
 */
export const CEREMONY_STATE_EVENT = CEREMONY_STATE_EVENT_TYPE;
export const CEREMONY_DRAFTS_EVENT = "us.teambespin.chat.ceremony.drafts";
export const CEREMONY_VOTE_EVENT = CEREMONY_VOTE_EVENT_TYPE;

/**
 * Note the absence of `participants`. It is projected from room membership when
 * `getState` and `subscribe` emit, never stored — a stored roster goes stale the
 * moment someone joins, and writing it on `putDraft` would both leak draft
 * timing and require PL an ordinary participant does not have.
 */
export interface CeremonySessionContent {
  readonly sessionId: string;
  /**
   * Which BOARD this session belongs to. Sessions now live at
   * `state_key = sessionId`, but the record must still say whose board it is:
   * untagged, every board in a multi-board room reads the room's session as
   * its own, and a reveal observed from board B would push board A's drafts
   * onto B's document. Optional in the type because a record persisted before
   * the field existed carries no answer; the store reads absence as
   * "answers to whichever board asks" — the pre-tag behavior, which is also
   * exact for the one-board rooms that produced such records.
   */
  readonly boardId?: string;
  readonly definition: CeremonyDefinition;
  readonly currentPhaseId: string;
  readonly phaseEndsAt?: number;
  /**
   * When the session began. Optional because records persisted before the
   * field carry no answer; readers fall back to the state event's
   * `origin_server_ts`, which every homeserver stamps.
   */
  readonly startedAt?: number;
  readonly endedAt?: number;
  /**
   * The close-time summary, embedded in the FROZEN record (endedAt set) and
   * never present on a live one. Embedding is the projection rule of the
   * room-activities design (§2.3): the record carries everything a summary
   * card needs, so any authorized client can render or re-post the summary
   * from state alone — a facilitator crash after closing loses nothing.
   */
  readonly summary?: RetroSummaryContent;
}

/**
 * A structured action item, lifted at close from the Actions column's live
 * nodes. The shape is fixed NOW (room-activities design §3.3) so the frozen
 * records the room-level open-actions register will read never need anonymous
 * sticky text migrated into structure later. `ownerId` and `dueAt` stay unset
 * until that follow-up's UI assigns them.
 */
export interface ActionItem {
  /** Freshly generated at close; the identity the follow-up register keys on. */
  readonly actionId: string;
  readonly text: string;
  readonly ownerId?: string;
  readonly dueAt?: number;
  readonly status: "open" | "done";
  readonly sourceSessionId: string;
  /** The sticky the item was lifted from, on the archived canvas. */
  readonly sourceNodeId: string;
}

/** One ranked discussion topic: a revealed sticky and the votes it drew. */
export interface RetroTopic {
  readonly nodeId: string;
  readonly text: string;
  readonly votes: number;
}

/**
 * The frozen record's embedded summary (room-activities design §3.2),
 * computed from the post-freeze scene and the session's tallies. `topics` are
 * ranked by votes and include zero-vote stickies deliberately: the freeze
 * order guarantees every write the relay accepted merges into the scene
 * before this is computed, and a late sticky nobody voted on is still part of
 * the meeting's record.
 */
export interface RetroSummaryContent {
  readonly topics: readonly RetroTopic[];
  readonly actionItems: readonly ActionItem[];
  readonly participants: readonly string[];
  readonly startedAt: number;
  readonly endedAt: number;
}

export interface CeremonyDraftRecord {
  readonly draftId: string;
  readonly text: string;
  readonly bucket: string;
  /**
   * The author's per-draft reveal choice. Optional in the RECORD — drafts
   * persisted before the flag existed have no answer, and the runner reads
   * absence as anonymous (the privacy-preserving default) — while every new
   * submission carries it, enforced by `DraftInput`.
   */
  readonly anonymous?: boolean;
  readonly revealedNodeId?: string;
}

/**
 * Scoped by `sessionId` so a second retro on the same board does not inherit
 * the first one's drafts. Room account data is not cleared between sessions,
 * and the author is implicit — this is the caller's own data by construction.
 */
export interface CeremonyDraftsContent {
  readonly sessionId: string;
  readonly drafts: readonly CeremonyDraftRecord[];
}

/**
 * One voter's complete ballot, stored at `state_key = <their user id>`.
 *
 * A state event rather than a timeline event for two reasons:
 *
 * - **Completeness.** `getLiveTimeline()` is the client's loaded window, not a
 *   durable index. A reloaded or late-joining client would miss older votes,
 *   undercount tallies, and — because spent budget is derived from the same
 *   read — let a voter exceed their budget.
 * - **Authorship.** Matrix's auth rules reject a state event whose `state_key`
 *   starts with `@` unless it matches the sender, so the homeserver enforces
 *   that nobody writes another person's ballot. No application check can be
 *   bypassed by talking to the homeserver directly; this one cannot.
 *
 * Cumulative, not incremental: the whole ballot is rewritten on each vote, so
 * there is exactly one event per voter and no ordering to reconcile.
 */
export interface CeremonyVoteContent {
  readonly sessionId: string;
  /**
   * LEGACY entries, written before votes were phase-scoped: nodeId → weight
   * with no phase recorded. Never written any more — `castVote` preserves an
   * existing field verbatim — and read CONSERVATIVELY: the recording client
   * did not say which phase these belonged to, so they count toward EVERY
   * phase's budget (any narrower reading could enable overspend) and exactly
   * once in aggregate tallies.
   */
  readonly votes?: Readonly<Record<string, number>>;
  /**
   * phaseId → (nodeId → weight). Weights must be positive integers. Scoped
   * per phase because `CeremonyVoteRule.budget` is "votes a participant may
   * cast in THIS phase" — a definition with two vote phases starts the
   * second with fresh budgets, while tallies aggregate across all of them.
   */
  readonly phaseVotes?: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

/**
 * Retro timeline cards are `m.room.message` events with this msgtype
 * (room-activities design §3.4). Riding the standard message type is the
 * fallback story: clients that know the msgtype render the rich card, and
 * every other Matrix client renders `body` as an ordinary message — the
 * meeting is announced everywhere, styled only here.
 */
export const RETRO_CARD_MSGTYPE = "us.teambespin.chat.retro.card";

/**
 * Card content. Cards are PROJECTIONS, never authority: `sessionId` names the
 * session they project, which is both how a client re-finds a card in recent
 * timeline (best-effort duplicate suppression) and how a missing card is
 * recreated from the session record alone. For `phase: "ended"` the `body` IS
 * the rendered summary text — no second field, so the fallback and the rich
 * card cannot disagree about what happened.
 */
export interface RetroCardContent {
  readonly msgtype: typeof RETRO_CARD_MSGTYPE;
  /** Plaintext fallback, e.g. "Retro started — open Activities to join". */
  readonly body: string;
  readonly sessionId: string;
  readonly phase: "started" | "ended";
  /**
   * The summary card threads under the start card when one can be found;
   * posted as a plain room message otherwise — a lost thread is cosmetic, an
   * unpublished summary is a lost meeting.
   */
  readonly "m.relates_to"?: {
    readonly rel_type: "m.thread";
    readonly event_id: string;
  };
}

/**
 * The SDK types these three maps as `interface`, precisely so downstream code
 * can register custom event types. Augmenting them keeps `sendStateEvent`,
 * `setRoomAccountData` and `sendEvent` type-checked at the call site instead of
 * casting, which is what would otherwise let a content-shape change through.
 *
 * Only two maps are touched now that votes are state rather than timeline
 * events; `sendEvent` is no longer used by this adapter.
 */
declare module "matrix-js-sdk" {
  interface StateEvents {
    "us.teambespin.chat.ceremony": CeremonySessionContent;
    "us.teambespin.chat.ceremony.vote": CeremonyVoteContent;
  }
  interface RoomAccountDataEvents {
    "us.teambespin.chat.ceremony.drafts": CeremonyDraftsContent;
  }
}

/**
 * Power-level overrides a ceremony room MUST have. Defined in
 * `@chat/contracts/boards/parse` — where `enableBoards` provisioning reads
 * them — and re-exported here; the full WHY lives at the definition.
 */
export { CEREMONY_POWER_LEVEL_OVERRIDES };
