import { EventTimeline, type MatrixClient } from "matrix-js-sdk";
import {
  RETRO_DEFINITION,
  bucketsOf,
  createCeremonyRunner,
  type CeremonyContext,
} from "@board-kit/ceremonies";
import { createFakeBoardDocumentOps } from "@board-kit/ceremonies/testing";
import { BOARD_EVENT_TYPES, parseBoardEventContent } from "@chat/contracts/boards/parse";
import type { BoardEventContentDTO, BoardStateEventDTO } from "@chat/contracts/dtos/rooms";
import { createFakeHomeserver, type FakeHomeserver } from "./matrix-ceremony-harness";
import {
  CEREMONY_POWER_LEVEL_OVERRIDES,
  CEREMONY_STATE_EVENT,
  RETRO_CARD_MSGTYPE,
  type CeremonySessionContent,
  type RetroCardContent,
} from "./matrix-events";
import { createMatrixCeremonyStore } from "./MatrixCeremonyStore";
import { liveSessionRecord, readLegacySlot, readSessionRecords } from "./session-records";
import {
  RETRO_ACTIONS_BUCKET_ID,
  createRetroFlows,
  renderRetroSummaryBody,
  type RetroFlowsDeps,
} from "./retro";

const ROOM = "!room:example.org";
const FAC = "@fac:example.org";
const ALICE = "@alice:example.org";
const BOARD_STATE_EVENT_TYPE = BOARD_EVENT_TYPES[0];

const ctxFor = (author: string): CeremonyContext => ({
  author,
  capabilities: new Set(["view", "comment", "edit"] as const),
  canManage: true,
});

/**
 * A ceremony room with two facilitators. Board records are provisioned at
 * PL 0 like an enabled room would, and the ceremony overrides are applied —
 * the same shape `enableBoards` leaves behind.
 */
const provisioned = (): FakeHomeserver => {
  const server = createFakeHomeserver(ROOM);
  server.members = [FAC, ALICE];
  server.powerLevels.users[FAC] = 50;
  server.powerLevels.users[ALICE] = 50;
  server.powerLevels.events[BOARD_STATE_EVENT_TYPE] = 0;
  Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
  return server;
};

/**
 * The `boards` slice over the harness client — the same read/parse/write
 * rules as the real layers, shrunk to what the flows consume, so a
 * provisioned record must survive `parseBoardEventContent` exactly as it
 * must in production.
 */
const boardsOver = (client: MatrixClient): RetroFlowsDeps["boards"] => ({
  // eslint-disable-next-line @typescript-eslint/require-await -- the layer contract is async
  listBoardEvents: async (roomId: string): Promise<BoardStateEventDTO[]> => {
    const state = client.getRoom(roomId)?.getLiveTimeline().getState(EventTimeline.FORWARDS);
    const out: BoardStateEventDTO[] = [];
    for (const event of state?.getStateEvents(BOARD_STATE_EVENT_TYPE) ?? []) {
      const boardId = event.getStateKey();
      if (boardId == null || boardId === "") continue;
      const content = parseBoardEventContent(event.getContent());
      if (!content) continue;
      out.push({ boardId, content });
    }
    return out;
  },
  putBoardEvent: async (
    roomId: string,
    boardId: string,
    content: BoardEventContentDTO,
  ): Promise<void> => {
    const parsed = parseBoardEventContent(content);
    if (!parsed) throw new Error("Malformed board content");
    await client.sendStateEvent(roomId, BOARD_STATE_EVENT_TYPE, parsed, boardId);
  },
});

const cardsIn = (client: MatrixClient, phase: RetroCardContent["phase"]): RetroCardContent[] =>
  (client.getRoom(ROOM)?.getLiveTimeline().getEvents() ?? [])
    .filter((e) => e.getType() === "m.room.message")
    .map((e) => e.getContent<Partial<RetroCardContent>>())
    .filter((c): c is RetroCardContent => c.msgtype === RETRO_CARD_MSGTYPE && c.phase === phase);

/**
 * A client with one method replaced. The harness client is a plain object
 * behind its cast, so this is a spread at heart — routed through Record to
 * say so, since spreading a CLASS instance would rightly be flagged.
 */
const withMethods = (client: MatrixClient, overrides: Record<string, unknown>): MatrixClient =>
  ({ ...(client as unknown as Record<string, unknown>), ...overrides }) as unknown as MatrixClient;

/** A client whose ended-card post is lost — the §2.4 step-3 crash window. */
const losingSummaryPost = (client: MatrixClient): MatrixClient =>
  withMethods(client, {
    sendEvent: (roomId: string, type: string, content: unknown) => {
      if ((content as Partial<RetroCardContent>).phase === "ended") {
        return Promise.reject(new Error("summary post lost"));
      }
      return (client.sendEvent as (a: string, b: string, c: unknown) => Promise<unknown>)(
        roomId,
        type,
        content,
      );
    },
  });

interface Fixture {
  readonly server: FakeHomeserver;
  readonly client: MatrixClient;
  readonly boards: RetroFlowsDeps["boards"];
  readonly ops: ReturnType<typeof createFakeBoardDocumentOps>;
  readonly now: () => number;
}

const fixture = (): Fixture => {
  const server = provisioned();
  const client = server.clientFor(FAC);
  let clock = 1_800_000_000_000;
  return {
    server,
    client,
    boards: boardsOver(client),
    ops: createFakeBoardDocumentOps(),
    now: () => (clock += 1),
  };
};

const flowsFor = (
  f: Fixture,
  overrides: Partial<RetroFlowsDeps> & { readonly sessionId?: string } = {},
) =>
  createRetroFlows({
    client: overrides.client ?? f.client,
    boards: overrides.boards ?? f.boards,
    ops: overrides.ops ?? f.ops,
    now: overrides.now ?? f.now,
    newSessionId: overrides.newSessionId ?? (() => overrides.sessionId ?? "s1"),
    newActionId: overrides.newActionId ?? (() => "a1"),
  });

describe("the actions bucket convention", () => {
  it("names a bucket the canonical retro template actually declares", () => {
    // The close resolves the Actions column by this id; if the template ever
    // renames its bucket, lifting would silently produce empty action lists.
    expect(bucketsOf(RETRO_DEFINITION).some((b) => b.id === RETRO_ACTIONS_BUCKET_ID)).toBe(true);
  });
});

describe("startRetro", () => {
  it("claims the session first, then provisions the derived board, then posts the card", async () => {
    const f = fixture();
    const result = await flowsFor(f).startRetro(ROOM, ctxFor(FAC));

    expect(result.started).toBe(true);
    expect(result.boardId).toBe(`${ROOM}|retro-s1`);
    expect(result.session.sessionId).toBe(`${ROOM}|retro-s1:s1`);

    // The board record: purpose-tagged, session-owned, valid under the SHARED
    // parser (boardsOver parses on read, so a malformed record would vanish).
    const records = await f.boards.listBoardEvents(ROOM);
    expect(records).toHaveLength(1);
    expect(records[0]?.boardId).toBe(`${ROOM}|retro-s1`);
    expect(records[0]?.content).toMatchObject({
      kind: "jam",
      lifecycle: "active",
      purpose: "retro",
      sessionId: `${ROOM}|retro-s1:s1`,
      createdBy: FAC,
    });

    // The start card, with the plaintext fallback every other client renders.
    const cards = cardsIn(f.client, "started");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.sessionId).toBe(`${ROOM}|retro-s1:s1`);
    expect(cards[0]?.body).toBe("Retro started — open Activities to join");

    // The session record lives KEYED under its own id, not in the slot.
    const state = f.client.getRoom(ROOM)?.getLiveTimeline().getState(EventTimeline.FORWARDS);
    expect(state?.getStateEvents(CEREMONY_STATE_EVENT, `${ROOM}|retro-s1:s1`)).not.toBeNull();
    expect(state?.getStateEvents(CEREMONY_STATE_EVENT, "")).toBeNull();
  });

  it("lets the loser of a concurrent race join the winner — one session, one board, no orphans", async () => {
    const f = fixture();
    const facFlows = flowsFor(f, { sessionId: "s-fac" });
    const aliceClient = f.server.clientFor(ALICE);
    const aliceFlows = flowsFor(f, {
      client: aliceClient,
      boards: boardsOver(aliceClient),
      sessionId: "s-alice",
    });

    const [facResult, aliceResult] = await Promise.all([
      facFlows.startRetro(ROOM, ctxFor(FAC)),
      aliceFlows.startRetro(ROOM, ctxFor(ALICE)),
    ]);

    // One winner, one joiner, and they agree on which session exists.
    expect([facResult.started, aliceResult.started].sort()).toEqual([false, true]);
    expect(aliceResult.session.sessionId).toBe(facResult.session.sessionId);
    expect(aliceResult.boardId).toBe(facResult.boardId);

    // Exactly one session record, one board record, one start card — the
    // loser's generated id named nothing anywhere.
    expect(readSessionRecords(f.client, ROOM)).toHaveLength(1);
    expect(await f.boards.listBoardEvents(ROOM)).toHaveLength(1);
    expect(cardsIn(f.client, "started")).toHaveLength(1);
  });

  it("concedes when a rival claim raced past the local check, clearing its own record", async () => {
    // The keyed-record race the single slot never had: both clients pass the
    // local liveness check before either write syncs. Simulated by planting
    // the rival's EARLIER claim immediately after ours lands — exactly what
    // a sync catching up mid-flight looks like.
    const f = fixture();
    const raw = f.client;
    const rivalId = `${ROOM}|retro-rival:rival`;
    const ourId = `${ROOM}|retro-ours:ours`;
    const planted: CeremonySessionContent = {
      sessionId: rivalId,
      boardId: `${ROOM}|retro-rival`,
      definition: RETRO_DEFINITION,
      currentPhaseId: "reflect",
      // EARLIER than anything our clock will stamp — the rival wins the
      // deterministic election every reader runs.
      startedAt: 1_700_000_000_000,
    };
    const client = withMethods(raw, {
      sendStateEvent: async (roomId: string, type: string, content: unknown, key: string) => {
        const result = await raw.sendStateEvent(roomId, type as never, content as never, key);
        if (type === CEREMONY_STATE_EVENT && key === ourId) {
          await raw.sendStateEvent(roomId, type as never, planted as never, rivalId);
        }
        return result;
      },
    });

    const result = await flowsFor(f, { client, sessionId: "ours" }).startRetro(ROOM, ctxFor(FAC));

    expect(result.started).toBe(false);
    expect(result.session.sessionId).toBe(rivalId);
    // Our record was cleared — one live session remains, and no board or
    // card was minted under the conceded id.
    const records = readSessionRecords(raw, ROOM);
    expect(records).toHaveLength(1);
    expect(records[0]?.content.sessionId).toBe(rivalId);
    expect(await f.boards.listBoardEvents(ROOM)).toHaveLength(0);
    expect(cardsIn(raw, "started")).toHaveLength(0);
  });
});

describe("repairRetroProjections on a live session", () => {
  it("re-posts a missing start card from state alone", async () => {
    const f = fixture();
    // The facilitator's card post crashes; the session and board stand.
    let failCards = 1;
    const crashing = withMethods(f.client, {
      sendEvent: (roomId: string, type: string, content: unknown) => {
        if (failCards > 0) {
          failCards -= 1;
          return Promise.reject(new Error("card post lost"));
        }
        return (f.client.sendEvent as (a: string, b: string, c: unknown) => Promise<unknown>)(
          roomId,
          type,
          content,
        );
      },
    });

    await expect(flowsFor(f, { client: crashing }).startRetro(ROOM, ctxFor(FAC))).rejects.toThrow(
      "card post lost",
    );
    expect(cardsIn(f.client, "started")).toHaveLength(0);
    expect(await f.boards.listBoardEvents(ROOM)).toHaveLength(1);

    // ANOTHER authorized client observes the live session and repairs it.
    const aliceClient = f.server.clientFor(ALICE);
    const aliceFlows = flowsFor(f, { client: aliceClient, boards: boardsOver(aliceClient) });
    await aliceFlows.repairRetroProjections(ROOM, `${ROOM}|retro-s1:s1`, ctxFor(ALICE));

    const cards = cardsIn(f.client, "started");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.sessionId).toBe(`${ROOM}|retro-s1:s1`);

    // Idempotent: a second repair finds the card and posts nothing.
    await aliceFlows.repairRetroProjections(ROOM, `${ROOM}|retro-s1:s1`, ctxFor(ALICE));
    expect(cardsIn(f.client, "started")).toHaveLength(1);
    expect(await f.boards.listBoardEvents(ROOM)).toHaveLength(1);
  });

  it("recreates a missing board record from the session id", async () => {
    const f = fixture();
    // A board write that never landed: session claimed, then crash.
    const failing: RetroFlowsDeps["boards"] = {
      listBoardEvents: f.boards.listBoardEvents,
      putBoardEvent: () => Promise.reject(new Error("board write lost")),
    };
    await expect(flowsFor(f, { boards: failing }).startRetro(ROOM, ctxFor(FAC))).rejects.toThrow(
      "board write lost",
    );
    expect(await f.boards.listBoardEvents(ROOM)).toHaveLength(0);

    await flowsFor(f).repairRetroProjections(ROOM, `${ROOM}|retro-s1:s1`, ctxFor(FAC));

    const records = await f.boards.listBoardEvents(ROOM);
    expect(records).toHaveLength(1);
    expect(records[0]?.boardId).toBe(`${ROOM}|retro-s1`);
    expect(records[0]?.content.purpose).toBe("retro");
    expect(records[0]?.content.lifecycle).toBe("active");
  });
});

describe("a tag-stripped board record", () => {
  it("is re-tagged on repair and still freezes at close", async () => {
    // An older client rewriting the record drops purpose/sessionId. The
    // derived key says whose board it is; an untagged record would rejoin
    // the catalogue AND refuse the freeze — a "closed" retro over a board
    // the relay still grades writable.
    const f = fixture();
    const flows = flowsFor(f);
    const { boardId, session } = await flows.startRetro(ROOM, ctxFor(FAC));

    const [record] = await f.boards.listBoardEvents(ROOM);
    if (record === undefined) throw new Error("no board record");
    const { purpose: _p, sessionId: _s, ...stripped } = record.content;
    await f.boards.putBoardEvent(ROOM, boardId, stripped);

    // Live repair restores the tags without touching the lifecycle.
    await flows.repairRetroProjections(ROOM, session.sessionId, ctxFor(ALICE));
    const [repaired] = await f.boards.listBoardEvents(ROOM);
    if (repaired === undefined) throw new Error("no repaired record");
    expect(repaired.content.purpose).toBe("retro");
    expect(repaired.content.sessionId).toBe(session.sessionId);
    expect(repaired.content.lifecycle).toBe("active");

    // Strip again: the close itself must reconcile AND archive.
    const { purpose: _p2, sessionId: _s2, ...strippedAgain } = repaired.content;
    await f.boards.putBoardEvent(ROOM, boardId, strippedAgain);
    await flows.closeRetro(ROOM, ctxFor(FAC));
    const [frozen] = await f.boards.listBoardEvents(ROOM);
    expect(frozen?.content.purpose).toBe("retro");
    expect(frozen?.content.lifecycle).toBe("archived");
  });
});

describe("closeRetro", () => {
  /**
   * Runs a whole retro through the REAL runner — draft, reveal, vote — so
   * the close lifts from the geometry the reveal actually produced. This is
   * the drift guard for the mirrored column pitch: if board-kit moved its
   * columns, the action sticky would leave the Actions column and this test
   * would lift nothing.
   */
  const ceremonyRun = async (f: Fixture) => {
    const flows = flowsFor(f);
    const start = await flows.startRetro(ROOM, ctxFor(FAC));
    const boardId = start.boardId;
    const store = createMatrixCeremonyStore({ client: f.client, now: f.now });
    const runner = createCeremonyRunner({ store, ops: f.ops, hash: (s) => s });

    await store.putDraft(
      boardId,
      { draftId: "d-topic", text: "deploys are slow", bucket: "went-well", anonymous: true },
      ctxFor(FAC),
    );
    await store.putDraft(
      boardId,
      { draftId: "d-action", text: "add a build cache", bucket: "actions", anonymous: true },
      ctxFor(FAC),
    );
    await store.advance(boardId, "reveal", ctxFor(FAC));
    const revealed = await runner.revealOwn(boardId, ctxFor(FAC));
    const nodeOf = (draftId: string): string => {
      const mapping = revealed.mappings.find((m) => m.key.draftId === draftId);
      if (!mapping) throw new Error(`draft ${draftId} not revealed`);
      return mapping.nodeId;
    };

    await store.advance(boardId, "vote", ctxFor(FAC));
    await store.castVote(boardId, nodeOf("d-topic"), 2, ctxFor(FAC));
    return { flows, boardId, store, topicNode: nodeOf("d-topic"), actionNode: nodeOf("d-action") };
  };

  it("archives, freezes with the summary, and threads the summary card", async () => {
    const f = fixture();
    const { flows, boardId, topicNode, actionNode } = await ceremonyRun(f);

    // Closed FROM the vote phase, whose rule HIDES tallies — the close must
    // read past that visibility rule, or the frozen record loses the votes.
    const closed = await flows.closeRetro(ROOM, ctxFor(FAC));

    expect(closed.boardId).toBe(boardId);
    const summary = closed.summary;
    expect(summary).toBeDefined();
    expect(summary?.topics).toEqual([{ nodeId: topicNode, text: "deploys are slow", votes: 2 }]);
    expect(summary?.actionItems).toEqual([
      {
        actionId: "a1",
        text: "add a build cache",
        status: "open",
        sourceSessionId: `${ROOM}|retro-s1:s1`,
        sourceNodeId: actionNode,
      },
    ]);
    expect(summary?.participants).toEqual([FAC, ALICE]);

    // The board froze.
    const board = (await f.boards.listBoardEvents(ROOM)).find((e) => e.boardId === boardId);
    expect(board?.content.lifecycle).toBe("archived");

    // The frozen record embeds the summary — state alone can re-render it.
    const record = readSessionRecords(f.client, ROOM).find(
      (r) => r.content.sessionId === closed.sessionId,
    );
    expect(record?.content.endedAt).toBe(summary?.endedAt);
    expect(record?.content.summary).toEqual(summary);

    // The summary card threads under the start card and carries the rendered
    // text as its fallback body.
    const ended = cardsIn(f.client, "ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]?.body).toBe(summary === undefined ? "" : renderRetroSummaryBody(summary));
    expect(ended[0]?.body).toContain("1 topic, 1 action item");
    const startEvent = (f.client.getRoom(ROOM)?.getLiveTimeline().getEvents() ?? []).find(
      (e) => e.getContent<RetroCardContent>().phase === "started",
    );
    expect(ended[0]?.["m.relates_to"]).toEqual({
      rel_type: "m.thread",
      event_id: startEvent?.getId(),
    });
  });

  it("archives the board BEFORE freezing the record — §2.4's order, observed", async () => {
    const f = fixture();
    await ceremonyRun(f);
    const log: string[] = [];
    const spyBoards: RetroFlowsDeps["boards"] = {
      listBoardEvents: f.boards.listBoardEvents,
      putBoardEvent: (roomId, boardId, content) => {
        log.push(`board:${content.lifecycle}`);
        return f.boards.putBoardEvent(roomId, boardId, content);
      },
    };
    const spyClient = withMethods(f.client, {
      sendStateEvent: (roomId: string, type: string, content: unknown, key: string) => {
        if (
          type === CEREMONY_STATE_EVENT &&
          (content as Partial<CeremonySessionContent>).endedAt !== undefined
        ) {
          log.push("session:end");
        }
        return f.client.sendStateEvent(roomId, type as never, content as never, key);
      },
    });

    await flowsFor(f, { client: spyClient, boards: spyBoards }).closeRetro(ROOM, ctxFor(FAC));

    // The relay-enforced freeze precedes the record write; the relay-side
    // grant re-grade itself needs a live relay and is pinned by this order.
    expect(log.indexOf("board:archived")).toBeGreaterThanOrEqual(0);
    expect(log.indexOf("session:end")).toBeGreaterThan(log.indexOf("board:archived"));
  });

  it("completes remaining projections when called again after a crash before publish", async () => {
    const f = fixture();
    await ceremonyRun(f);

    // The summary card post crashes; archive and freeze already happened.
    await expect(
      flowsFor(f, { client: losingSummaryPost(f.client) }).closeRetro(ROOM, ctxFor(FAC)),
    ).rejects.toThrow("summary post lost");
    const frozen = readSessionRecords(f.client, ROOM).find((r) => r.content.endedAt !== undefined);
    expect(frozen?.content.summary).toBeDefined();
    expect(cardsIn(f.client, "ended")).toHaveLength(0);

    // Close AGAIN: no re-archive write, no re-freeze — only the publish.
    const boardBefore = await f.boards.listBoardEvents(ROOM);
    const closed = await flowsFor(f).closeRetro(ROOM, ctxFor(FAC));
    expect(closed.summary).toEqual(frozen?.content.summary);
    expect(cardsIn(f.client, "ended")).toHaveLength(1);
    expect(await f.boards.listBoardEvents(ROOM)).toEqual(boardBefore);
    const after = readSessionRecords(f.client, ROOM).find(
      (r) => r.content.sessionId === frozen?.content.sessionId,
    );
    expect(after?.content.endedAt).toBe(frozen?.content.endedAt);
  });

  const plantRival = async (f: Fixture): Promise<string> => {
    // A rival claim from a mutually-blind start race: landed after the
    // winner, outvoted by the deterministic election, but still LIVE in
    // state — without the sweep, ending the winner would promote it.
    const rivalId = `${ROOM}|retro-rival:rival`;
    await f.client.sendStateEvent(
      ROOM,
      CEREMONY_STATE_EVENT,
      {
        sessionId: rivalId,
        boardId: `${ROOM}|retro-rival`,
        definition: RETRO_DEFINITION,
        currentPhaseId: "reflect",
        startedAt: f.now(),
      },
      rivalId,
    );
    return rivalId;
  };

  it("clears a shadowed rival claim with the close — never a session, never listed", async () => {
    const f = fixture();
    const flows = flowsFor(f);
    const start = await flows.startRetro(ROOM, ctxFor(FAC));
    const rivalId = await plantRival(f);

    await flows.closeRetro(ROOM, ctxFor(FAC));

    // CLEARED, not frozen: every draft and ballot went to the elected id,
    // so freezing the claim would forge a completed retro into listings and
    // into a retried close's newest-frozen selection.
    const records = readSessionRecords(f.client, ROOM);
    expect(records.some((r) => r.content.sessionId === rivalId)).toBe(false);
    expect(liveSessionRecord(records)).toBeNull();
    const listed = await flows.listRetroSessions(ROOM, ctxFor(FAC));
    expect(listed.map((e) => e.sessionId)).toEqual([start.session.sessionId]);
    // The room is startable again rather than haunted.
    const next = await flowsFor(f, { sessionId: "s3" }).startRetro(ROOM, ctxFor(FAC));
    expect(next.started).toBe(true);
  });

  it("sweeps shadows BEFORE the winner freezes, so a crashed close re-elects the winner", async () => {
    const f = fixture();
    await ceremonyRun(f);
    const rivalId = await plantRival(f);

    // The winner's own frozen write crashes AFTER the sweep.
    let failFreeze = 1;
    const crashing = withMethods(f.client, {
      sendStateEvent: (roomId: string, type: string, content: unknown, key: string) => {
        if (
          type === CEREMONY_STATE_EVENT &&
          failFreeze > 0 &&
          (content as Partial<CeremonySessionContent>).summary !== undefined
        ) {
          failFreeze -= 1;
          return Promise.reject(new Error("freeze write lost"));
        }
        return f.client.sendStateEvent(roomId, type as never, content as never, key);
      },
    });
    await expect(flowsFor(f, { client: crashing }).closeRetro(ROOM, ctxFor(FAC))).rejects.toThrow(
      "freeze write lost",
    );

    // The shadow is already gone and the WINNER is still live — the state a
    // retry must see, or it would elect the shadow and summarize a meeting
    // that never happened.
    const records = readSessionRecords(f.client, ROOM);
    expect(records.some((r) => r.content.sessionId === rivalId)).toBe(false);
    expect(liveSessionRecord(records)?.content.sessionId).toBe(`${ROOM}|retro-s1:s1`);

    const closed = await flowsFor(f).closeRetro(ROOM, ctxFor(FAC));
    expect(closed.sessionId).toBe(`${ROOM}|retro-s1:s1`);
    expect(closed.summary?.topics.map((t) => t.text)).toEqual(["deploys are slow"]);
  });

  it("supersedes a summary card that no longer matches the frozen record", async () => {
    const f = fixture();
    await ceremonyRun(f);
    const closed = await flowsFor(f).closeRetro(ROOM, ctxFor(FAC));

    // A card left behind by a close whose record write was later superseded
    // (retry past the sync horizon): same session, different content.
    await f.client.sendEvent(
      ROOM,
      "m.room.message" as never,
      {
        msgtype: RETRO_CARD_MSGTYPE,
        body: "Retro ended — 0 topics, 0 action items.",
        sessionId: closed.sessionId,
        phase: "ended",
      } as never,
    );

    const alice = f.server.clientFor(ALICE);
    await flowsFor(f, { client: alice, boards: boardsOver(alice) }).repairRetroProjections(
      ROOM,
      closed.sessionId,
      ctxFor(ALICE),
    );

    // The stale card is corrected by a fresh post; the matching one from the
    // original close is left alone (three total: original, stale, corrected).
    const ended = cardsIn(f.client, "ended");
    expect(ended).toHaveLength(3);
    const summary = closed.summary;
    expect(ended.at(-1)?.body).toBe(summary === undefined ? "" : renderRetroSummaryBody(summary));

    // And a repair over a MATCHING newest card posts nothing.
    await flowsFor(f, { client: alice, boards: boardsOver(alice) }).repairRetroProjections(
      ROOM,
      closed.sessionId,
      ctxFor(ALICE),
    );
    expect(cardsIn(f.client, "ended")).toHaveLength(3);
  });

  it("freezes action identity as a pure function of session and node", async () => {
    const f = fixture();
    // No injected newActionId: the DEFAULT derivation is under test, because
    // a retried close recomputes the summary and a random id would freeze
    // the same lifted sticky under two identities.
    const flows = createRetroFlows({
      client: f.client,
      boards: f.boards,
      ops: f.ops,
      now: f.now,
      newSessionId: () => "s1",
    });
    await flows.startRetro(ROOM, ctxFor(FAC));
    // A sticky placed straight into the Actions column (index 3 of the
    // canonical template, at the mirrored 260-px pitch).
    await f.ops.apply(
      `${ROOM}|retro-s1`,
      [{ op: "add-sticky", text: "do the thing", at: { x: 3 * 260, y: 0 } }],
      { author: FAC, capabilities: ctxFor(FAC).capabilities, idempotencyKey: "k1" },
    );

    const closed = await flows.closeRetro(ROOM, ctxFor(FAC));

    expect(closed.summary?.actionItems).toEqual([
      {
        actionId: `${ROOM}|retro-s1:s1#node-1`,
        text: "do the thing",
        status: "open",
        sourceSessionId: `${ROOM}|retro-s1:s1`,
        sourceNodeId: "node-1",
      },
    ]);
  });

  it("lets another client publish the summary from the frozen record ALONE", async () => {
    const f = fixture();
    await ceremonyRun(f);
    await expect(
      flowsFor(f, { client: losingSummaryPost(f.client) }).closeRetro(ROOM, ctxFor(FAC)),
    ).rejects.toThrow("summary post lost");

    // Alice's repair may not touch the document: the frozen record is the
    // authority, and the scene may have changed since the close read it.
    const untouchableOps: RetroFlowsDeps["ops"] = {
      read: () => Promise.reject(new Error("repair must not read the scene")),
    };
    const aliceClient = f.server.clientFor(ALICE);
    const frozen = readSessionRecords(aliceClient, ROOM).find(
      (r) => r.content.endedAt !== undefined,
    );
    if (frozen === undefined) throw new Error("no frozen record");
    await flowsFor(f, {
      client: aliceClient,
      boards: boardsOver(aliceClient),
      ops: untouchableOps,
    }).repairRetroProjections(ROOM, frozen.content.sessionId, ctxFor(ALICE));

    const ended = cardsIn(f.client, "ended");
    expect(ended).toHaveLength(1);
    const summary = frozen.content.summary;
    expect(ended[0]?.body).toBe(summary === undefined ? "" : renderRetroSummaryBody(summary));
  });
});

describe("the legacy single-slot migration", () => {
  const LEGACY_ID = `${ROOM}|b1:legacy`;

  const seedLegacy = async (f: Fixture): Promise<void> => {
    // The record as the previous release wrote it: the SLOT, an ordinary
    // board's id, no startedAt.
    await f.client.sendStateEvent(
      ROOM,
      CEREMONY_STATE_EVENT,
      {
        sessionId: LEGACY_ID,
        boardId: `${ROOM}|b1`,
        definition: {
          kind: "retro",
          buckets: [
            { id: "went-well", label: "Went well" },
            { id: RETRO_ACTIONS_BUCKET_ID, label: "Actions" },
          ],
          phases: [
            { id: "reflect", label: "Reflect", mode: "private-draft" },
            { id: "discuss", label: "Discuss", mode: "discuss" },
          ],
        },
        currentPhaseId: "discuss",
      },
      "",
    );
    // The ORDINARY board the retro ran on — the pre-activities model.
    await f.boards.putBoardEvent(ROOM, `${ROOM}|b1`, {
      kind: "jam",
      title: "Team board",
      lifecycle: "active",
      createdBy: FAC,
      createdAt: 1,
      updatedAt: 1,
    });
  };

  it("closes and freezes a legacy session under its id, leaving its ordinary board alone", async () => {
    const f = fixture();
    await seedLegacy(f);
    const flows = flowsFor(f);

    const closed = await flows.closeRetro(ROOM, ctxFor(FAC));
    expect(closed.sessionId).toBe(LEGACY_ID);

    // Frozen UNDER ITS ID — the new keying — with the summary embedded.
    const state = f.client.getRoom(ROOM)?.getLiveTimeline().getState(EventTimeline.FORWARDS);
    const keyedEvent = state?.getStateEvents(CEREMONY_STATE_EVENT, LEGACY_ID);
    const keyed =
      keyedEvent && !Array.isArray(keyedEvent)
        ? keyedEvent.getContent<CeremonySessionContent>()
        : null;
    expect(keyed?.endedAt).toBeDefined();
    expect(keyed?.summary).toBeDefined();

    // The SLOT caught up too, so a pre-keying client sees the end.
    const slotEvent = state?.getStateEvents(CEREMONY_STATE_EVENT, "");
    const slot =
      slotEvent && !Array.isArray(slotEvent)
        ? slotEvent.getContent<CeremonySessionContent>()
        : null;
    expect(slot?.endedAt).toBeDefined();

    // The legacy board is NOT the session's — it must stay writable.
    const board = (await f.boards.listBoardEvents(ROOM)).find((e) => e.boardId === `${ROOM}|b1`);
    expect(board?.content.lifecycle).toBe("active");

    // Deduped: one entry, frozen, despite living under two state keys.
    const listed = await flows.listRetroSessions(ROOM, ctxFor(FAC));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ sessionId: LEGACY_ID, live: false });

    // And the room is free again: a NEW retro starts over the frozen slot.
    const next = await flows.startRetro(ROOM, ctxFor(FAC));
    expect(next.started).toBe(true);
  });

  it("reconciles a slot whose catch-up write crashed, so pre-keying clients see the end", async () => {
    const f = fixture();
    await seedLegacy(f);
    // The keyed freeze lands; the slot catch-up crashes. Ordinary reads then
    // SUPPRESS the stale slot copy — correct for consumers, and exactly why
    // a retry must read the raw slot back to fix it.
    let failSlot = 1;
    const crashing = withMethods(f.client, {
      sendStateEvent: (roomId: string, type: string, content: unknown, key: string) => {
        if (
          type === CEREMONY_STATE_EVENT &&
          key === "" &&
          failSlot > 0 &&
          (content as Partial<CeremonySessionContent>).endedAt !== undefined
        ) {
          failSlot -= 1;
          return Promise.reject(new Error("slot write lost"));
        }
        return f.client.sendStateEvent(roomId, type as never, content as never, key);
      },
    });
    await expect(flowsFor(f, { client: crashing }).closeRetro(ROOM, ctxFor(FAC))).rejects.toThrow(
      "slot write lost",
    );
    expect(readLegacySlot(f.client, ROOM)?.endedAt).toBeUndefined();

    // The re-issued close completes the remaining projections: the summary
    // card AND the slot.
    await flowsFor(f).closeRetro(ROOM, ctxFor(FAC));
    const slot = readLegacySlot(f.client, ROOM);
    expect(slot?.endedAt).toBeDefined();
    expect(slot?.summary).toBeDefined();
  });
});

describe("listRetroSessions", () => {
  it("lists live and frozen sessions newest first, shaped for the hub", async () => {
    const f = fixture();
    const flows = flowsFor(f);
    await flows.startRetro(ROOM, ctxFor(FAC));
    await flows.closeRetro(ROOM, ctxFor(FAC));
    const second = await flowsFor(f, { sessionId: "s2" }).startRetro(ROOM, ctxFor(FAC));

    const listed = await flows.listRetroSessions(ROOM, ctxFor(FAC));
    expect(listed.map((e) => [e.sessionId, e.live])).toEqual([
      [second.session.sessionId, true],
      [`${ROOM}|retro-s1:s1`, false],
    ]);
    // Live participants are the roster; frozen ones are the record's.
    expect(listed[0]?.participants).toEqual([FAC, ALICE]);
    expect(listed[1]?.participants).toEqual(listed[1]?.summary?.participants);
    expect(listed[1]?.endedAt).toBeDefined();
    expect(listed[0]?.boardId).toBe(`${ROOM}|retro-s2`);
  });

  it("suppresses a shadowed live claim — only the ELECTED session is anyone's meeting", async () => {
    const f = fixture();
    const flows = flowsFor(f);
    const start = await flows.startRetro(ROOM, ctxFor(FAC));
    // A rival claim from a mutually-blind race (§2.2's amended bound): LIVE
    // in state, newer stamp, outvoted by the deterministic election. The
    // listing sorts newest first, so an unsuppressed shadow would be exactly
    // the entry the hub's Live now joins — a meeting no draft or ballot ever
    // went to.
    const rivalId = `${ROOM}|retro-rival:rival`;
    await f.client.sendStateEvent(
      ROOM,
      CEREMONY_STATE_EVENT,
      {
        sessionId: rivalId,
        boardId: `${ROOM}|retro-rival`,
        definition: RETRO_DEFINITION,
        currentPhaseId: "reflect",
        startedAt: f.now(),
      },
      rivalId,
    );

    const listed = await flows.listRetroSessions(ROOM, ctxFor(FAC));
    expect(listed.map((e) => [e.sessionId, e.live])).toEqual([[start.session.sessionId, true]]);
  });

  it("rejects without the view capability", async () => {
    const f = fixture();
    await expect(
      flowsFor(f).listRetroSessions(ROOM, {
        author: FAC,
        capabilities: new Set<never>(),
        canManage: false,
      }),
    ).rejects.toMatchObject({ code: "Forbidden" });
  });
});
