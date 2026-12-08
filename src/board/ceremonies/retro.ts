import type { EventType, MatrixClient, MatrixEvent } from "matrix-js-sdk";
import {
  CeremonyError,
  RETRO_DEFINITION,
  bucketsOf,
  type CeremonyContext,
  type CeremonyDefinition,
  type CeremonyState,
  REVEAL_COLUMN_PITCH,
} from "@board-kit/ceremonies";
import type { BoardDocumentOps, BoardNode } from "@board-kit/contracts";
import { boardIdFor } from "@chat/contracts/boards/identity";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createMatrixCeremonyStore, sessionTallies } from "./MatrixCeremonyStore";
import {
  liveSessionRecord,
  readLegacySlot,
  readSessionRecords,
  sessionRecordStamp,
  type CeremonySessionRecord,
} from "./session-records";
import {
  CEREMONY_STATE_EVENT,
  RETRO_CARD_MSGTYPE,
  type ActionItem,
  type CeremonySessionContent,
  type RetroCardContent,
  type RetroSummaryContent,
  type RetroTopic,
} from "./matrix-events";
// Restated rather than imported from the SDK — the Activities hub reaches this
// module from the eager graph, and a value import here ships the whole library
// at startup. The full reasoning, and its pin, live in ./sdk-constants.
import { ROOM_MESSAGE_EVENT } from "./sdk-constants";

/**
 * The retro SESSION lifecycle — start, close, repair, list — as the
 * room-activities design specifies it (§2): the session is the aggregate
 * root, its board and its timeline cards are retryable PROJECTIONS derived
 * from the session id, and ceremony state is the only authority.
 *
 * Lives beside the store rather than in it because these flows compose three
 * substrates the store deliberately does not know: the board CATALOGUE record
 * (through the data layer, so provisioned records take the same
 * parse-and-emit path as hand-created boards), the DOCUMENT scene (through
 * `BoardDocumentOps`, for the close summary), and the room TIMELINE (through
 * the SDK client, for the cards).
 *
 * Consumed by the Activities hub (§2.5, `ActivitiesPanel`): the hub lists
 * sessions through `listRetroSessions`, starts through `startRetro`, and its
 * session surface routes the panel's End through `closeRetro`. OpenBoard's
 * old retro entry — which bound a ceremony to the OPEN board — is gone; the
 * hub is the only way to a retro.
 */

/**
 * The Actions bucket id, the naming convention `RETRO_DEFINITION` fixes.
 * Resolved against each SESSION's own stored definition at close — the
 * reveal laid buckets out in that definition's order — and pinned against
 * the template by test, so a renamed bucket fails a test rather than
 * silently lifting zero actions.
 */
export const RETRO_ACTIONS_BUCKET_ID = "actions";

export interface RetroFlowsDeps {
  readonly client: MatrixClient;
  /**
   * Board records go through the LAYER — the same parse-and-emit path every
   * board write takes — never raw state writes, so a provisioned record is
   * exactly as valid as a hand-created board's and open lists refresh.
   */
  readonly boards: Pick<MatrixDataLayer, "listBoardEvents" | "putBoardEvent">;
  /** The document read the close summary lifts the post-freeze scene from. */
  readonly ops: Pick<BoardDocumentOps, "read">;
  /** Injected so tests need no fake timers. */
  readonly now?: () => number;
  /**
   * The RAW generated id everything derives from (§2.1): board suffix
   * `retro-<id>`, session id `<boardId>:<id>`. Injected so tests are
   * deterministic.
   */
  readonly newSessionId?: () => string;
  /**
   * Action-item identity, derived from the lifted node by default
   * (`<sessionId>#<nodeId>`) — and deliberately DETERMINISTIC, not random:
   * a close retried across a crash or a lost response recomputes the
   * summary, and random ids would freeze the same lifted sticky under two
   * identities for the follow-up register to double-count. "Freshly
   * generated" (§3.3) holds per item; stability across retries is what
   * §2.3's repairability demands.
   */
  readonly newActionId?: (sourceSessionId: string, sourceNodeId: string) => string;
}

/** What `startRetro` resolved to — a session either way. */
export interface RetroStart {
  /**
   * False when a live session already existed: the caller lost the start
   * race (or simply asked while a retro ran) and JOINED the winner's session
   * instead — its own generated id was abandoned, having named nothing.
   */
  readonly started: boolean;
  /** The session's board — the winner's when `started` is false. */
  readonly boardId: string;
  readonly session: CeremonyState;
}

export interface RetroClose {
  readonly sessionId: string;
  readonly boardId: string;
  /**
   * Absent only for a session that was ended by a plain `endSession` rather
   * than this flow — such a frozen record embeds no summary and none is
   * invented for it.
   */
  readonly summary?: RetroSummaryContent;
}

/**
 * One row of the Activities listing (live section + Retros section, §2.5).
 *
 * `participants` is the room roster while the session lives — membership is
 * the live truth — and the frozen summary's list after, because the roster
 * moves on and the record does not. Action-item and topic counts derive from
 * `summary`, present exactly on sessions closed through `closeRetro`; the
 * summary's `actionItems` are the §3.3 records the follow-up register reads.
 */
export interface RetroSessionEntry {
  readonly sessionId: string;
  /** The canvas the session ran on; absent only on pre-tag legacy records. */
  readonly boardId?: string;
  readonly live: boolean;
  /** The session's own stamp, else the record event's server stamp, else 0. */
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly participants: readonly string[];
  readonly summary?: RetroSummaryContent;
}

export interface RetroFlows {
  /** §2.1–2.2: generate id → claim session → provision board → post card. */
  startRetro(roomId: string, ctx: CeremonyContext): Promise<RetroStart>;
  /**
   * §2.4, in order: archive the board, freeze the record with the embedded
   * summary, publish the summary card. Idempotent end to end — called again
   * after a crash it completes the remaining projections without redoing
   * completed ones, targeting the live session or, when none runs, the
   * newest frozen one.
   */
  closeRetro(roomId: string, ctx: CeremonyContext): Promise<RetroClose>;
  /**
   * §2.3's recovery affordance, callable by any authorized observer: for a
   * live session, recreates a missing board record and/or start card; for an
   * ended one, completes the close's projections from the frozen record
   * alone.
   */
  repairRetroProjections(roomId: string, sessionId: string, ctx: CeremonyContext): Promise<void>;
  /** Sessions of a room, live and frozen, newest first. */
  listRetroSessions(roomId: string, ctx: CeremonyContext): Promise<readonly RetroSessionEntry[]>;
}

/**
 * A session reference with the two fields every projection derives from,
 * plus the stamp titles derive from. Plain unions rather than optionals so
 * call sites can pass what they have without conditional spreads.
 */
interface SessionRef {
  readonly sessionId: string;
  readonly boardId: string | undefined;
  readonly startedAt: number | undefined;
}

/**
 * The board a session OWNS, derived (§2.1): the board id `<room>|retro-<raw>`
 * and the session id `<boardId>:<raw>` are minted from one generated id, so
 * the pair is self-certifying — no lookup needed to know where the board
 * must be. A session whose tag does not round-trip through that derivation —
 * every legacy session, whose boardId names an ordinary board the retro
 * merely ran ON — owns nothing here, and no projection touches its board.
 */
const ownedBoardIdOf = (session: SessionRef): string | null => {
  const boardId = session.boardId;
  if (boardId === undefined) return null;
  const bar = boardId.lastIndexOf("|");
  if (bar <= 0) return null;
  const suffix = boardId.slice(bar + 1);
  if (!suffix.startsWith("retro-")) return null;
  const raw = suffix.slice("retro-".length);
  return session.sessionId === `${boardId}:${raw}` ? boardId : null;
};

/**
 * Derived, never asked: any authorized client must be able to recreate the
 * record from the session alone (§2.3), so the title is a function of the
 * session's stamp — day precision, which is what a meeting's name needs.
 * Exported because the Activities hub titles its listing rows from the same
 * derivation — the row and the provisioned record must never disagree.
 */
export const retroTitleOf = (startedAt: number | undefined): string =>
  startedAt === undefined ? "Retro" : `Retro ${new Date(startedAt).toISOString().slice(0, 10)}`;

/**
 * The Actions COLUMN of a session's reveal grid: the declared index of the
 * conventional bucket id in the session's OWN definition, because reveal
 * placed each bucket's stickies at its declared index. A definition that
 * declares no such bucket has no actions column, and the close lifts an
 * EMPTY action list — deliberate, not an oversight: §3.3 lifts only what
 * the definition names as actions.
 */
const actionsColumnOf = (definition: CeremonyDefinition): number | null => {
  const index = bucketsOf(definition).findIndex((b) => b.id === RETRO_ACTIONS_BUCKET_ID);
  return index === -1 ? null : index;
};

/**
 * The rendered plaintext summary — the `body` of the ended card, which every
 * Matrix client can display (§3.4). Deterministic over the summary, so a
 * repaired card and the original are identical.
 */
export const renderRetroSummaryBody = (summary: RetroSummaryContent): string => {
  const count = (n: number, noun: string): string => `${String(n)} ${noun}${n === 1 ? "" : "s"}`;
  const lines = [
    `Retro ended — ${count(summary.topics.length, "topic")}, ` +
      `${count(summary.actionItems.length, "action item")}.`,
  ];
  const top = summary.topics.slice(0, 3);
  if (top.length > 0) {
    lines.push("Top topics:");
    top.forEach((topic, i) => {
      lines.push(`${String(i + 1)}. ${topic.text} (${count(topic.votes, "vote")})`);
    });
  }
  if (summary.actionItems.length > 0) {
    lines.push("Actions:");
    for (const item of summary.actionItems) lines.push(`- ${item.text}`);
  }
  return lines.join("\n");
};

/**
 * The most recent card for a session+phase in the loaded timeline window —
 * which is what "recent timeline" MEANS here: the match is best-effort by
 * design (§2.3), because a rare duplicate card is cosmetic and a missing
 * one is a lost meeting.
 */
const findCard = (
  client: MatrixClient,
  roomId: string,
  sessionId: string,
  phase: RetroCardContent["phase"],
): MatrixEvent | null => {
  const events = client.getRoom(roomId)?.getLiveTimeline().getEvents() ?? [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    // The same constant `postCard` writes with, so the read and the write
    // cannot drift apart. It is a plain string, not the SDK's enum, so this
    // comparison against `getType()`'s plain string is also free of what
    // no-unsafe-enum-comparison exists to flag.
    if (event?.getType() !== ROOM_MESSAGE_EVENT) continue;
    const content = event.getContent<Partial<RetroCardContent>>();
    if (
      content.msgtype === RETRO_CARD_MSGTYPE &&
      content.sessionId === sessionId &&
      content.phase === phase
    ) {
      return event;
    }
  }
  return null;
};

const newestOf = (records: readonly CeremonySessionRecord[]): CeremonySessionRecord | null => {
  let newest: CeremonySessionRecord | null = null;
  for (const record of records) {
    if (newest === null || sessionRecordStamp(record) > sessionRecordStamp(newest)) {
      newest = record;
    }
  }
  return newest;
};

export const createRetroFlows = ({
  client,
  boards,
  ops,
  now = () => Date.now(),
  newSessionId = () => crypto.randomUUID(),
  newActionId = (sourceSessionId, sourceNodeId) => `${sourceSessionId}#${sourceNodeId}`,
}: RetroFlowsDeps): RetroFlows => {
  const store = createMatrixCeremonyStore({ client, now });

  const rosterOf = (roomId: string): readonly string[] =>
    client
      .getRoom(roomId)
      ?.getJoinedMembers()
      .map((m) => m.userId) ?? [];

  const postCard = async (roomId: string, content: RetroCardContent): Promise<void> => {
    // Two casts, two different reasons. `as never`: the SDK's TimelineEvents
    // map pins m.room.message content to its stock msgtypes, and a custom
    // msgtype rides the same event type by design (§3.4) — WebDataLayer's
    // message edits take the identical cast. `as EventType.RoomMessage`: that
    // map is KEYED by the SDK's enum, which a plain string is not assignable to
    // however equal the values are — and the value is the one thing under our
    // control here, pinned in sdk-constants.test.ts.
    await client.sendEvent(
      roomId,
      ROOM_MESSAGE_EVENT as unknown as EventType.RoomMessage,
      content as never,
    );
  };

  /**
   * The session-owned board record, (re)created or archived — idempotent by
   * the DERIVED state key (§2.1), so a second provisioning attempt converges
   * on the same record instead of minting an orphan, and a repeated archive
   * leaves an archived record exactly as it is.
   */
  const ensureBoardRecord = async (
    roomId: string,
    session: SessionRef,
    lifecycle: "active" | "archived",
    ctx: CeremonyContext,
  ): Promise<void> => {
    const boardId = ownedBoardIdOf(session);
    if (boardId === null) return;
    const existing = (await boards.listBoardEvents(roomId)).find((e) => e.boardId === boardId);
    if (existing === undefined) {
      const stamp = now();
      await boards.putBoardEvent(roomId, boardId, {
        kind: "jam",
        title: retroTitleOf(session.startedAt),
        lifecycle,
        // The provisioner at hand — which after a facilitator crash is
        // whichever authorized client repaired the projection. The session
        // record, not this field, says whose meeting it was.
        createdBy: ctx.author,
        createdAt: stamp,
        updatedAt: stamp,
        purpose: "retro",
        sessionId: session.sessionId,
      });
      return;
    }
    const content = existing.content;
    // Ownership is AUTHORITATIVE from the session at this derived key — the
    // record can only be here because this session put it here. An older
    // client rewriting the record strips the purpose/sessionId tags, and an
    // untagged record would both rejoin the ordinary catalogue and refuse
    // the freeze below: closing would compute a "frozen" summary over a
    // board the relay still grades writable. So the tags reconcile
    // unconditionally, while the LIFECYCLE moves one way only —
    // active→archived. Restoring active on a live repair looks symmetric
    // and is not: it races the close, whose archive-then-summarize order it
    // would invert.
    const tagIntact = content.purpose === "retro" && content.sessionId === session.sessionId;
    const needsArchive = lifecycle === "archived" && content.lifecycle === "active";
    if (tagIntact && !needsArchive) return;
    // The freeze (§2.4 step 1), when needsArchive. Server-enforced, not
    // cosmetic: jam-sync computes `writable` from this lifecycle and
    // re-grades live connections on its ACL revalidation interval, so
    // writes stop landing within one bounded window — which is why the
    // summary is computed only AFTER this write.
    await boards.putBoardEvent(roomId, boardId, {
      ...content,
      purpose: "retro",
      sessionId: session.sessionId,
      lifecycle: needsArchive ? "archived" : content.lifecycle,
      updatedAt: now(),
    });
  };

  const ensureStartCard = async (roomId: string, sessionId: string): Promise<void> => {
    // Duplicate suppression is best-effort by the sessionId match (§2.3).
    if (findCard(client, roomId, sessionId, "started") !== null) return;
    await postCard(roomId, {
      msgtype: RETRO_CARD_MSGTYPE,
      body: "Retro started — open Activities to join",
      sessionId,
      phase: "started",
    });
  };

  const ensureSummaryCard = async (
    roomId: string,
    sessionId: string,
    summary: RetroSummaryContent,
  ): Promise<void> => {
    const body = renderRetroSummaryBody(summary);
    // Suppressed only when the found card MATCHES what the authoritative
    // record renders. A close retried past its own sync horizon can rewrite
    // the frozen record after a card was already posted; a card describing
    // the superseded summary is not "already published" — it is wrong, and
    // §2.3's asymmetry tolerates a duplicate card, never a summary that
    // omits what the record holds. The corrected card posts on top; the
    // rendering is deterministic, so convergence is by content.
    const existing = findCard(client, roomId, sessionId, "ended");
    if (existing !== null && existing.getContent<Partial<RetroCardContent>>().body === body) {
      return;
    }
    const startId = findCard(client, roomId, sessionId, "started")?.getId();
    await postCard(roomId, {
      msgtype: RETRO_CARD_MSGTYPE,
      body,
      sessionId,
      phase: "ended",
      // A reply in the start card's thread WHEN one exists (§2.4 step 3); a
      // plain room message otherwise — the summary must land either way.
      //
      // Visible in the MAIN timeline because this client never enables the
      // SDK's `threadSupport`: without it, `eventShouldLiveIn` routes every
      // thread reply into the room's live timeline, which is also where
      // `findCard`'s duplicate suppression looks. A client that turns
      // threads on must teach both the renderer and that lookup about
      // thread timelines, or summaries vanish from the room view.
      ...(startId === undefined || startId === ""
        ? {}
        : { "m.relates_to": { rel_type: "m.thread" as const, event_id: startId } }),
    });
  };

  /**
   * §3.2's summary, computed BETWEEN the freeze and the close: the scene is
   * read after the board archived, and tallies come straight from the
   * validated ballots — deliberately past the phase's visibility rule,
   * because a close is the moment voting is over whatever phase the
   * facilitator closed from.
   *
   * The freeze propagates on the relay's ACL revalidation interval, so a
   * write the relay accepts between this read and the re-grade lands on the
   * archived canvas but not in the summary. The spec states and accepts
   * that bound (§2.4 step 1: "propagation is bounded by one interval");
   * tightening it needs the relay to acknowledge the re-grade, which is a
   * jam-sync change, not a client one.
   */
  const computeSummary = async (
    roomId: string,
    boardId: string,
    record: CeremonySessionRecord,
    ctx: CeremonyContext,
  ): Promise<RetroSummaryContent> => {
    const session = record.content;
    const scene = await ops.read(boardId, {
      author: ctx.author,
      capabilities: ctx.capabilities,
    });
    const tallies = sessionTallies(client, boardId, session);
    const stickies = scene.nodes.filter((n) => n.kind === "sticky");
    const actionsColumn = actionsColumnOf(session.definition);
    const inActions = (node: BoardNode): boolean =>
      actionsColumn !== null && Math.floor(node.bbox.x / REVEAL_COLUMN_PITCH) === actionsColumn;

    const actionItems: ActionItem[] = stickies.filter(inActions).map((node) => ({
      actionId: newActionId(session.sessionId, node.nodeId),
      text: node.text ?? node.name,
      status: "open",
      sourceSessionId: session.sessionId,
      sourceNodeId: node.nodeId,
    }));
    const topics: RetroTopic[] = stickies
      .filter((node) => !inActions(node))
      .map((node) => ({
        nodeId: node.nodeId,
        text: node.text ?? node.name,
        votes: tallies.get(node.nodeId) ?? 0,
      }))
      // Ranked by votes, node id as the deterministic tiebreak: a repeated
      // close over the same state computes an identical record. Zero-vote
      // stickies stay in — a write that landed inside the freeze window is
      // part of the meeting whether or not anyone voted on it.
      .sort((a, b) => b.votes - a.votes || a.nodeId.localeCompare(b.nodeId));

    const endedAt = now();
    return {
      topics,
      actionItems,
      participants: rosterOf(roomId),
      // A record with neither its own stamp nor a server one predates both
      // fields; the close stamp is the only moment this client can truthfully
      // claim for it.
      startedAt: session.startedAt ?? record.ts ?? endedAt,
      endedAt,
    };
  };

  const joinWinner = async (
    roomId: string,
    winner: CeremonySessionRecord,
    ctx: CeremonyContext,
  ): Promise<RetroStart | null> => {
    const boardId = winner.content.boardId ?? roomId;
    const session = await store.getState(boardId, ctx);
    if (session === null) return null;
    return { started: false, boardId, session };
  };

  const startRetro = async (roomId: string, ctx: CeremonyContext): Promise<RetroStart> => {
    // §2.2, in order. 1: GENERATE the id and derive the board from it —
    // before anything is written anywhere, so a loser abandons nothing.
    const raw = newSessionId();
    const boardId = boardIdFor(roomId, `retro-${raw}`);
    const startedAt = now();
    let session: CeremonyState;
    try {
      // 2: startSession is the authoritative claim. A one-shot store binds
      // the generated id through the store's injectable-id seam.
      session = await createMatrixCeremonyStore({
        client,
        now,
        newSessionId: () => raw,
      }).startSession(boardId, RETRO_DEFINITION, ctx);
    } catch (error) {
      if (!(error instanceof CeremonyError) || error.code !== "SessionActive") throw error;
      // The LOSER: the winner's claim landed first. Read the winner's
      // session and proceed as a participant. The winner owns the
      // projections — racing it here would mostly mint duplicate cards, and
      // repairRetroProjections exists for the crashed-winner case.
      const winner = liveSessionRecord(readSessionRecords(client, roomId));
      const joined = winner === null ? null : await joinWinner(roomId, winner, ctx);
      // Ended between the refusal and this read: surface the refusal — the
      // caller can simply start again.
      if (joined === null) throw error;
      return joined;
    }

    // The claim VERIFIED. Two clients racing past each other's sync horizon
    // can both have written a live record (see liveSessionRecord); every
    // reader elects the same winner, so a loser observes its own defeat
    // here, clears the record it minted — no one can have joined a session
    // that loses the election — and joins the winner like any other loser.
    const elected = liveSessionRecord(readSessionRecords(client, roomId));
    if (elected !== null && elected.content.sessionId !== session.sessionId) {
      await client.sendStateEvent(
        roomId,
        CEREMONY_STATE_EVENT,
        // The cleared form Matrix itself uses for redacted state; every
        // reader here skips a record with no sessionId.
        {} as unknown as CeremonySessionContent,
        session.sessionId,
      );
      const joined = await joinWinner(roomId, elected, ctx);
      if (joined === null) {
        throw new CeremonyError("SessionActive", `Lost the start race in ${roomId}`);
      }
      return joined;
    }

    // 3: the WINNER provisions the board and posts the start card — both
    // retryable projections (§2.3): a failure here leaves the session
    // authoritative and repairRetroProjections recreates what is missing.
    // startedAt is this flow's own stamp: the record's is authoritative for
    // repairs, but the record may not have synced back yet, and the title
    // only needs the day.
    await ensureBoardRecord(
      roomId,
      { sessionId: session.sessionId, boardId, startedAt },
      "active",
      ctx,
    );
    await ensureStartCard(roomId, session.sessionId);
    return { started: true, boardId, session };
  };

  const closeRetro = async (roomId: string, ctx: CeremonyContext): Promise<RetroClose> => {
    const records = readSessionRecords(client, roomId);
    // The live session when one runs; else the NEWEST frozen one — a
    // re-issued close after a crash between steps completes the remaining
    // projections without redoing completed ones.
    const record = liveSessionRecord(records) ?? newestOf(records);
    if (record === null) throw new CeremonyError("NotFound", `No retro session in ${roomId}`);
    const session = record.content;
    const boardId = session.boardId ?? roomId;
    const ref: SessionRef = {
      sessionId: session.sessionId,
      boardId: session.boardId,
      startedAt: session.startedAt ?? record.ts,
    };

    // §2.4 step 1 — freeze the canvas FIRST, so everything step 2 reads is
    // final. Archiving is a no-op for a legacy session: its board is an
    // ordinary one the retro merely ran on, and freezing it would lock a
    // canvas the room still uses (see ownedBoardIdOf).
    await ensureBoardRecord(roomId, ref, "archived", ctx);

    // §2.4 step 2 — close the ceremony, embedding the summary. Skipped when
    // already ended: the frozen record is the authority, and recomputing
    // from a scene that kept living would mint a second truth.
    //
    // The skip is read-your-writes deep, no deeper: a retry that still sees
    // the session live — its own end not yet synced back, or the response
    // lost — recomputes and rewrites. Topics, ranking and action ids are
    // deterministic functions of the same state (see RetroFlowsDeps.
    // newActionId), so what can churn is the close stamp and whatever the
    // relay accepted in between; the record is last-write authority, and a
    // card left describing a superseded summary is corrected by content
    // match in ensureSummaryCard.
    let computed: RetroSummaryContent | undefined;
    if (session.endedAt === undefined) {
      computed = await computeSummary(roomId, boardId, record, ctx);
      await store.endSessionWithSummary(boardId, computed, ctx);
    }

    // §2.4 step 3 — publish, from the FROZEN record re-read out of state
    // (close and repair must produce identical cards, and the record is the
    // authority the card projects). The local computation is the fallback
    // for a real client whose own write has not synced back yet — the same
    // bytes, since this client wrote them. A frozen record without a
    // summary — ended by a plain endSession, never through this flow — has
    // nothing to publish and nothing is invented for it.
    const frozen = readSessionRecords(client, roomId).find(
      (r) => r.content.sessionId === session.sessionId,
    );
    const summary = frozen?.content.summary ?? computed;
    if (summary !== undefined) {
      await ensureSummaryCard(roomId, session.sessionId, summary);
    }
    if (frozen !== undefined) await reconcileSlot(roomId, frozen.content);
    return {
      sessionId: session.sessionId,
      boardId,
      ...(summary === undefined ? {} : { summary }),
    };
  };

  /**
   * Catches the legacy slot up to a keyed freeze whose slot write crashed.
   * The freeze writes keyed-then-slot; if only the keyed write landed, every
   * ordinary read suppresses the stale slot copy in favour of the keyed
   * record — correct for consumers, but it means no retry would ever LOOK
   * at the slot again, and a pre-keying client reading only the slot would
   * watch a retro that never ends. This is the one place the raw slot is
   * read back for exactly that state.
   */
  const reconcileSlot = async (roomId: string, frozen: CeremonySessionContent): Promise<void> => {
    if (frozen.endedAt === undefined) return;
    const slot = readLegacySlot(client, roomId);
    if (slot?.sessionId !== frozen.sessionId || slot.endedAt !== undefined) return;
    await client.sendStateEvent(roomId, CEREMONY_STATE_EVENT, frozen, "");
  };

  const repairRetroProjections = async (
    roomId: string,
    sessionId: string,
    ctx: CeremonyContext,
  ): Promise<void> => {
    const record = readSessionRecords(client, roomId).find(
      (r) => r.content.sessionId === sessionId,
    );
    if (record === undefined) {
      throw new CeremonyError("NotFound", `No session ${sessionId} in ${roomId}`);
    }
    const session = record.content;
    const ref: SessionRef = {
      sessionId: session.sessionId,
      boardId: session.boardId,
      startedAt: session.startedAt ?? record.ts,
    };
    if (session.endedAt === undefined) {
      // A LIVE session: §2.2's retryable projections, both recomputable from
      // the session alone and both convergent — the record by derived state
      // key, the card by best-effort timeline match.
      await ensureBoardRecord(roomId, ref, "active", ctx);
      await ensureStartCard(roomId, sessionId);
      return;
    }
    // An ENDED session: complete the close's remaining projections from the
    // FROZEN record alone — never the scene, which may have changed since
    // the close read it. A missing board record is recreated already
    // archived. A missing START card is not re-posted: the meeting is over,
    // the card's only remaining job was threading, and the summary posts
    // plain without it.
    await ensureBoardRecord(roomId, ref, "archived", ctx);
    if (session.summary !== undefined) {
      await ensureSummaryCard(roomId, sessionId, session.summary);
    }
    await reconcileSlot(roomId, session);
  };

  // Awaits nothing — the records come from the sync cache — but the refusal
  // must REJECT, not throw, so a caller's .catch() sees it: the same
  // contract as the store's reads (see MatrixCeremonyStore).
  const listRetroSessions = (
    roomId: string,
    ctx: CeremonyContext,
  ): Promise<readonly RetroSessionEntry[]> => {
    if (!ctx.capabilities.has("view")) {
      return Promise.reject(
        new CeremonyError("Forbidden", "listing sessions requires the view capability"),
      );
    }
    const roster = rosterOf(roomId);
    const records = readSessionRecords(client, roomId);
    // THE live session is the elected one (§2.2's amended bound): a mutually
    // blind start race can leave a second live claim, and every reader must
    // agree which record is the room's meeting. A shadowed claim is listed to
    // NOBODY — not marked ended, which it is not, but suppressed whole: no
    // draft or ballot ever went to it, joining it would split the room, and
    // the winner's close clears it from state entirely (see the store's
    // freeze). Sorted newest-first, an unsuppressed shadow would in fact be
    // the entry a hub picks.
    const elected = liveSessionRecord(records);
    const entries = records
      .filter((record) => record.content.endedAt !== undefined || record === elected)
      .map((record): RetroSessionEntry => {
        const content = record.content;
        const live = content.endedAt === undefined;
        return {
          sessionId: content.sessionId,
          live,
          startedAt: sessionRecordStamp(record),
          participants: live ? roster : (content.summary?.participants ?? []),
          ...(content.boardId === undefined ? {} : { boardId: content.boardId }),
          ...(content.endedAt === undefined ? {} : { endedAt: content.endedAt }),
          ...(content.summary === undefined ? {} : { summary: content.summary }),
        };
      })
      .sort((a, b) => b.startedAt - a.startedAt || a.sessionId.localeCompare(b.sessionId));
    return Promise.resolve(entries);
  };

  return { startRetro, closeRetro, repairRetroProjections, listRetroSessions };
};
