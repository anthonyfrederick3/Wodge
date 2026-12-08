import type { MatrixClient } from "matrix-js-sdk";
import {
  CEREMONY_STATE_EVENT,
  type CeremonySessionContent,
  type RetroSummaryContent,
} from "./matrix-events";
import { TIMELINE_FORWARDS } from "./sdk-constants";

/**
 * Reading ceremony sessions out of Matrix room state — the whole read path,
 * and nothing that writes.
 *
 * **Split from the store on purpose.** Answering "is a retro live in this
 * room?" is a synchronous walk over state the SDK has already synced, and
 * `useRetroLive` asks it for every row of the room list before the user has
 * touched anything. Reached through `MatrixCeremonyStore`, that question
 * dragged the store and board-kit's ceremonies package into the startup
 * chunk; reached through here it costs the parsers and nothing else. The
 * budget in `scripts/startup-bundle.mjs` is what holds the line.
 *
 * Everything here takes an SDK client and returns plain data, so the store
 * and the retro flows read through exactly the same parsers the room list
 * does — one definition of what a session record IS, not two.
 */

/**
 * One session record as it sits in room state, with WHERE it sits.
 *
 * The state key matters to writers: a session found in the legacy slot must
 * have its slot caught up when frozen, or clients of the previous release —
 * which read only the slot — watch a retro that never ends.
 */
export interface CeremonySessionRecord {
  readonly content: CeremonySessionContent;
  /** The record's state key: its own `sessionId`, or `""` for the legacy slot. */
  readonly stateKey: string;
  /**
   * `origin_server_ts` — the ordering fallback for records that predate
   * `startedAt`. Every homeserver stamps it; optional only because a record
   * is data and the stamp is transport.
   */
  readonly ts?: number;
}

/**
 * Every session record in a room: the keyed records plus the legacy slot,
 * deduplicated by id.
 *
 * Both shapes are read on purpose — this is the §3.2 migration. A slot record
 * whose sessionId ALSO exists keyed is superseded by the keyed copy: freezing
 * a legacy session writes the keyed record first, so mid-freeze the pair can
 * briefly disagree, and the keyed record is the authority. A keyed record
 * sitting under a key that is not its own sessionId is dropped whole — it
 * cannot be found by derivation, so admitting it would let one malformed
 * write make a session answer under two identities.
 */
/**
 * Untrusted room state → a session content, or null. A manager-writable
 * event reaching every member's Activities surface must not be able to
 * crash it: a malformed `definition` dereferences in findPhase, a malformed
 * `summary` in the frozen view — for the whole room. Degrade in layers,
 * mirroring the board parser's philosophy: a broken CORE (id, definition,
 * phase) drops the record; a broken SUMMARY drops only the summary — hiding
 * a real past retro over one bad optional field would be the louder wrong.
 */
/**
 * A number the record may safely hand to `new Date(...)`: finite and inside
 * ECMA's epoch range. `1e100` passes a typeof check and then RangeErrors out
 * of toISOString in the listing's title — a room-wide crash from one
 * hand-written field.
 */
const dateSafe = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8_640_000_000_000_000;

const parseSessionContent = (value: unknown): CeremonySessionContent | null => {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.sessionId !== "string" || v.sessionId === "") return null;
  if (typeof v.currentPhaseId !== "string") return null;
  const def = v.definition;
  if (typeof def !== "object" || def === null) return null;
  const phases = (def as { phases?: unknown }).phases;
  if (!Array.isArray(phases)) return null;
  for (const phase of phases) {
    if (typeof phase !== "object" || phase === null) return null;
    const p = phase as {
      id?: unknown;
      mode?: unknown;
      label?: unknown;
      defaultDurationMs?: unknown;
      voteRule?: unknown;
    };
    // The LABEL is a React child in the rail — an object there throws
    // room-wide. The mode vocabulary is closed; an unknown one reaches
    // mode-keyed switches nobody wrote for it.
    if (typeof p.id !== "string" || typeof p.label !== "string") return null;
    if (
      p.mode !== "private-draft" &&
      p.mode !== "reveal" &&
      p.mode !== "group" &&
      p.mode !== "vote" &&
      p.mode !== "discuss"
    ) {
      return null;
    }
    if (p.defaultDurationMs !== undefined && !dateSafe(p.defaultDurationMs)) return null;
    if (p.mode === "vote") {
      const rule = p.voteRule as
        | { budget?: unknown; talliesVisibleDuringVoting?: unknown }
        | null
        | undefined;
      // A vote phase without a usable rule dereferences in every store —
      // core-broken, not degradable.
      if (rule === null || typeof rule !== "object") return null;
      if (typeof rule.budget !== "number") return null;
      if (typeof rule.talliesVisibleDuringVoting !== "boolean") return null;
    }
  }
  for (const field of ["boardId"] as const) {
    if (v[field] !== undefined && typeof v[field] !== "string") return null;
  }
  for (const field of ["phaseEndsAt", "startedAt", "endedAt"] as const) {
    if (v[field] !== undefined && !dateSafe(v[field])) return null;
  }
  const summary = parseSummary(v.summary);
  const { summary: _dropped, ...rest } = v;
  return {
    ...(rest as unknown as Omit<CeremonySessionContent, "summary">),
    ...(summary === null ? {} : { summary }),
  };
};

const parseSummary = (value: unknown): RetroSummaryContent | null => {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.topics) || !Array.isArray(v.actionItems)) return null;
  if (!Array.isArray(v.participants)) return null;
  if (!dateSafe(v.startedAt) || !dateSafe(v.endedAt)) return null;
  for (const topic of v.topics) {
    const t = topic as { nodeId?: unknown; text?: unknown; votes?: unknown } | null;
    if (t === null || typeof t !== "object") return null;
    if (typeof t.nodeId !== "string" || typeof t.text !== "string") return null;
    if (typeof t.votes !== "number" || !Number.isFinite(t.votes)) return null;
  }
  for (const item of v.actionItems) {
    const a = item as Record<string, unknown> | null;
    if (a === null || typeof a !== "object") return null;
    if (typeof a.actionId !== "string" || typeof a.text !== "string") return null;
    if (a.status !== "open" && a.status !== "done") return null;
    if (typeof a.sourceSessionId !== "string" || typeof a.sourceNodeId !== "string") return null;
    if ((a as { dueAt?: unknown }).dueAt !== undefined && !dateSafe(a.dueAt)) return null;
  }
  return value as RetroSummaryContent;
};

export const readSessionRecords = (
  client: MatrixClient,
  roomId: string,
): readonly CeremonySessionRecord[] => {
  const state = client.getRoom(roomId)?.getLiveTimeline().getState(TIMELINE_FORWARDS);
  const records: CeremonySessionRecord[] = [];
  const keyed = new Set<string>();
  for (const event of state?.getStateEvents(CEREMONY_STATE_EVENT) ?? []) {
    const stateKey = event.getStateKey();
    if (stateKey == null) continue;
    const raw: unknown = event.getContent();
    // An empty content object is how Matrix represents a redacted or cleared
    // state event; it is not a session. Everything else is UNTRUSTED room
    // state and parses or drops — see parseSessionContent.
    if (
      typeof raw === "object" &&
      raw !== null &&
      (raw as { sessionId?: unknown }).sessionId === undefined
    ) {
      continue;
    }
    const content = parseSessionContent(raw);
    if (content === null) continue;
    if (stateKey !== "" && stateKey !== content.sessionId) continue;
    if (stateKey !== "") keyed.add(content.sessionId);
    records.push({ content, stateKey, ts: event.getTs() });
  }
  return records.filter((r) => r.stateKey !== "" || !keyed.has(r.content.sessionId));
};

/** Newest-first ordering key: the session's own stamp, else the server's. */
export const sessionRecordStamp = (record: CeremonySessionRecord): number =>
  record.content.startedAt ?? record.ts ?? 0;

/**
 * THE live session among some records — deterministic, never first-found.
 *
 * With sessions keyed by their own id, two clients racing `startSession`
 * past each other's sync horizon can BOTH write a live record: nothing
 * server-side serializes writes to distinct state keys the way the old
 * single slot did (where the same race silently clobbered the first
 * session instead — neither model closes it, this one at least keeps both
 * records). Every reader resolving the same winner — earliest stamp, id as
 * the tiebreak — keeps the room agreed on which retro is running, and lets
 * a losing client that CAN see the rival concede (see `startRetro`).
 *
 * Stated plainly rather than overclaimed: when both writers are blind to
 * each other until after provisioning, the loser's board and card become
 * garbage that only converges at this election — Matrix state has no
 * compare-and-swap a client could claim atomically with, so closing that
 * window needs a server-side arbiter (homeserver or relay), which is
 * outside this client. The election bounds the damage: readers never
 * disagree, a shadowed record gets no further writes from conforming
 * clients, and ending the elected session CLEARS every shadowed claim
 * first (see the store's `freeze`), so the election can never promote one
 * after the winner closes and listings never mistake one for a meeting.
 */
export const liveSessionRecord = (
  records: readonly CeremonySessionRecord[],
): CeremonySessionRecord | null => {
  let winner: CeremonySessionRecord | null = null;
  for (const record of records) {
    if (record.content.endedAt !== undefined) continue;
    if (
      winner === null ||
      sessionRecordStamp(record) < sessionRecordStamp(winner) ||
      (sessionRecordStamp(record) === sessionRecordStamp(winner) &&
        record.content.sessionId < winner.content.sessionId)
    ) {
      winner = record;
    }
  }
  return winner;
};

/**
 * The RAW legacy slot, dedupe bypassed. Ordinary reads suppress a slot copy
 * that a keyed record supersedes — correct for consumers, but it hides the
 * one state a repair must still see: a freeze whose keyed write landed and
 * whose slot catch-up crashed leaves the slot LIVE forever for pre-keying
 * clients, and only this read can find it to reconcile (see closeRetro).
 */
export const readLegacySlot = (
  client: MatrixClient,
  roomId: string,
): CeremonySessionContent | null => {
  const state = client.getRoom(roomId)?.getLiveTimeline().getState(TIMELINE_FORWARDS);
  const event = state?.getStateEvents(CEREMONY_STATE_EVENT, "");
  if (event == null || Array.isArray(event)) return null;
  const content = event.getContent<Partial<CeremonySessionContent>>();
  return content.sessionId === undefined ? null : (content as CeremonySessionContent);
};
