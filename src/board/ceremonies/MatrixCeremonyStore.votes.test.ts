import type { CeremonyContext, CeremonyDefinition } from "@board-kit/ceremonies";
import { createFakeHomeserver } from "./matrix-ceremony-harness";
import { CEREMONY_POWER_LEVEL_OVERRIDES, CEREMONY_VOTE_EVENT } from "./matrix-events";
import { createMatrixCeremonyStore } from "./MatrixCeremonyStore";

/**
 * Vote integrity against a non-conforming client.
 *
 * Any room member can PUT their own ballot with a hand-rolled client, so
 * `castVote`'s checks constrain only well-behaved ones. Everything here writes
 * state directly, bypassing the store, and asserts the READ path holds.
 */

const ctxFor = (
  author: string,
  canManage = false,
  capabilities: readonly string[] = ["view", "comment", "edit"],
): CeremonyContext =>
  ({ author, capabilities: new Set(capabilities), canManage }) as CeremonyContext;

const FAC = ctxFor("@fac:example.org", true);
const ALICE = ctxFor("@alice:example.org");
const MALLORY = ctxFor("@mallory:example.org");

const VOTING: CeremonyDefinition = {
  kind: "retro",
  buckets: [{ id: "went-well", label: "Went well" }],
  phases: [
    { id: "reflect", label: "Reflect", mode: "private-draft" },
    {
      id: "vote",
      label: "Vote",
      mode: "vote",
      voteRule: {
        budget: 3,
        maxPerNode: 2,
        allowSelfVote: true,
        talliesVisibleDuringVoting: true,
      },
    },
  ],
};

const setup = async (definition: CeremonyDefinition = VOTING, firstVotePhase = "vote") => {
  const server = createFakeHomeserver("b1");
  server.members = [FAC.author, ALICE.author, MALLORY.author];
  server.powerLevels.users[FAC.author] = 50;
  Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
  let clock = 1_700_000_000_000;
  let seq = 0;
  const storeFor = (ctx: CeremonyContext) =>
    createMatrixCeremonyStore({
      client: server.clientFor(ctx.author),
      now: () => (clock += 1),
      newSessionId: () => `session-${String((seq += 1))}`,
    });

  const fac = storeFor(FAC);
  await fac.startSession("b1", definition, FAC);
  await fac.advance("b1", firstVotePhase, FAC);
  const session = (await fac.getState("b1", FAC))?.sessionId ?? "";

  /**
   * Writes a ballot straight to room state, as a non-conforming client would.
   * The bare `votes` field is ALSO the legacy wire shape — what a client from
   * before phase scoping recorded — so the same forge covers both attackers
   * and history.
   */
  const forgeBallot = (ctx: CeremonyContext, votes: Record<string, number>) =>
    server
      .clientFor(ctx.author)
      .sendStateEvent("b1", CEREMONY_VOTE_EVENT, { sessionId: session, votes }, ctx.author);

  /** Arbitrary ballot content, for forging phase-scoped shapes. */
  const forgeRaw = (ctx: CeremonyContext, content: Record<string, unknown>) =>
    server
      .clientFor(ctx.author)
      .sendStateEvent("b1", CEREMONY_VOTE_EVENT, { sessionId: session, ...content }, ctx.author);

  return { server, storeFor, fac, session, forgeBallot, forgeRaw };
};

describe("vote integrity", () => {
  it.each([
    ["negative", -3],
    ["zero", 0],
    ["fractional", 1.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])("ignores a ballot with a %s weight", async (_label, weight) => {
    const { fac, forgeBallot } = await setup();
    await forgeBallot(MALLORY, { "node-1": weight });

    // A negative weight would also refund budget, letting the sender cast
    // unlimited votes elsewhere — so dropping it protects more than the tally.
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("ignores a ballot exceeding the budget", async () => {
    const { fac, forgeBallot } = await setup();
    // budget is 3.
    await forgeBallot(MALLORY, { "node-1": 2, "node-2": 2 });
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("ignores a ballot exceeding maxPerNode", async () => {
    const { fac, forgeBallot } = await setup();
    // maxPerNode is 2.
    await forgeBallot(MALLORY, { "node-1": 3 });
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("drops only the offending ballot, not the whole tally", async () => {
    const { fac, storeFor, forgeBallot } = await setup();
    await storeFor(ALICE).castVote("b1", "node-1", 2, ALICE);
    await forgeBallot(MALLORY, { "node-1": -5 });

    // One bad actor must not be able to erase everyone else's votes.
    expect(await fac.tallies("b1", FAC)).toEqual(new Map([["node-1", 2]]));
  });

  it("counts a well-formed ballot from a second voter", async () => {
    const { fac, storeFor } = await setup();
    await storeFor(ALICE).castVote("b1", "node-1", 2, ALICE);
    await storeFor(MALLORY).castVote("b1", "node-1", 1, MALLORY);
    expect(await fac.tallies("b1", FAC)).toEqual(new Map([["node-1", 3]]));
  });

  it("refuses to write another voter's ballot, as the homeserver would", async () => {
    const { server, session } = await setup();
    // Matrix rejects a state_key beginning with @ unless it matches the sender.
    await expect(
      server
        .clientFor(MALLORY.author)
        .sendStateEvent(
          "b1",
          CEREMONY_VOTE_EVENT,
          { sessionId: session, votes: { "node-1": 99 } },
          ALICE.author,
        ),
    ).rejects.toThrow(/M_FORBIDDEN/);
  });

  it("counts one member's forged non-MXID ballots as no votes at all", async () => {
    const { server, session, fac } = await setup();
    const mallory = server.clientFor(MALLORY.author);

    // The state_key rule only binds keys beginning with `@`. Because the vote
    // event is writable at PL0, one member could otherwise mint an unlimited
    // electorate under keys the homeserver does not police.
    for (const key of ["mallory-1", "mallory-2", "ballot", ""]) {
      await mallory.sendStateEvent(
        "b1",
        CEREMONY_VOTE_EVENT,
        { sessionId: session, votes: { "node-1": 2 } },
        key,
      );
    }
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("ignores a ballot from someone no longer in the room", async () => {
    const { server, storeFor, fac } = await setup();
    await storeFor(MALLORY).castVote("b1", "node-1", 2, MALLORY);
    expect(await fac.tallies("b1", FAC)).toEqual(new Map([["node-1", 2]]));

    // Their state event survives being removed; their vote should not.
    server.members = server.members.filter((m) => m !== MALLORY.author);
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("refuses to vote in a room that never opted in, naming the cause", async () => {
    const server = createFakeHomeserver("b1");
    server.members = [FAC.author, ALICE.author];
    server.powerLevels.users[FAC.author] = 50;
    // Deliberately no CEREMONY_POWER_LEVEL_OVERRIDES: state_default stays 50.
    const storeFor = (ctx: CeremonyContext) =>
      createMatrixCeremonyStore({ client: server.clientFor(ctx.author) });

    const fac = storeFor(FAC);
    await fac.startSession("b1", VOTING, FAC);
    await fac.advance("b1", "vote", FAC);

    // Every local rule passes; only the room's power levels stop this. Without
    // the pre-check the homeserver rejects it with an opaque 403 instead.
    await expect(storeFor(ALICE).castVote("b1", "node-1", 1, ALICE)).rejects.toThrow(
      /does not permit .* CEREMONY_POWER_LEVEL_OVERRIDES|does not permit/,
    );
  });

  it("does not carry votes across sessions", async () => {
    const { fac, storeFor } = await setup();
    await storeFor(ALICE).castVote("b1", "node-1", 2, ALICE);
    expect(await fac.tallies("b1", FAC)).toEqual(new Map([["node-1", 2]]));

    await fac.endSession("b1", FAC);
    await fac.startSession("b1", VOTING, FAC);
    await fac.advance("b1", "vote", FAC);

    // Ballots are state events that persist; scoping is by sessionId.
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });
});

/** Two vote phases: the budget is per PHASE, and tallies span the retro. */
const TWO_VOTE_PHASES: CeremonyDefinition = {
  kind: "retro",
  buckets: [{ id: "went-well", label: "Went well" }],
  phases: [
    { id: "reflect", label: "Reflect", mode: "private-draft" },
    {
      id: "vote-1",
      label: "First vote",
      mode: "vote",
      voteRule: { budget: 3, maxPerNode: 2, allowSelfVote: true, talliesVisibleDuringVoting: true },
    },
    {
      id: "vote-2",
      label: "Second vote",
      mode: "vote",
      voteRule: { budget: 3, maxPerNode: 2, allowSelfVote: true, talliesVisibleDuringVoting: true },
    },
    { id: "discuss", label: "Discuss", mode: "discuss" },
  ],
};

describe("phase-scoped votes", () => {
  it("starts a second vote phase with a fresh budget, while tallies aggregate", async () => {
    const { fac, storeFor } = await setup(TWO_VOTE_PHASES, "vote-1");
    const alice = storeFor(ALICE);

    // The whole budget, spent in the first phase…
    await alice.castVote("b1", "node-1", 2, ALICE);
    await alice.castVote("b1", "node-2", 1, ALICE);
    await expect(alice.castVote("b1", "node-3", 1, ALICE)).rejects.toMatchObject({
      code: "VoteRejected",
    });

    // …does not encumber the second: the rule reads "votes a participant may
    // cast in THIS phase".
    await fac.advance("b1", "vote-2", FAC);
    await alice.castVote("b1", "node-1", 2, ALICE);
    await alice.castVote("b1", "node-3", 1, ALICE);

    // Public counts are cumulative — the ranking reflects the whole retro.
    expect(await fac.tallies("b1", FAC)).toEqual(
      new Map([
        ["node-1", 4],
        ["node-2", 1],
        ["node-3", 1],
      ]),
    );
  });

  it("charges a legacy no-phase ballot against EVERY phase's budget", async () => {
    const { fac, storeFor, forgeBallot } = await setup(TWO_VOTE_PHASES, "vote-1");
    // Written by a pre-phase-scoping client: no phase recorded. The
    // conservative reading is the only one that can never enable overspend.
    await forgeBallot(ALICE, { "node-1": 2 });
    const alice = storeFor(ALICE);

    // Budget 3, legacy already holds 2 — and maxPerNode 2 is already met on
    // node-1, so the refusals name both rules.
    await expect(alice.castVote("b1", "node-1", 1, ALICE)).rejects.toMatchObject({
      code: "VoteRejected",
    });
    await expect(alice.castVote("b1", "node-2", 2, ALICE)).rejects.toMatchObject({
      code: "VoteRejected",
    });
    await alice.castVote("b1", "node-2", 1, ALICE);

    // The SECOND phase is charged the same way.
    await fac.advance("b1", "vote-2", FAC);
    await expect(alice.castVote("b1", "node-2", 2, ALICE)).rejects.toMatchObject({
      code: "VoteRejected",
    });
    await alice.castVote("b1", "node-2", 1, ALICE);
  });

  it("counts a legacy ballot exactly once in aggregate tallies", async () => {
    const { fac, storeFor, forgeBallot } = await setup(TWO_VOTE_PHASES, "vote-1");
    await forgeBallot(ALICE, { "node-1": 2 });
    const alice = storeFor(ALICE);

    // A cast in each phase — each write rewrites the whole state event, and
    // must carry the legacy entries through rather than laundering them into
    // a phase or dropping them.
    await alice.castVote("b1", "node-2", 1, ALICE);
    await fac.advance("b1", "vote-2", FAC);
    await alice.castVote("b1", "node-2", 1, ALICE);

    expect(await fac.tallies("b1", FAC)).toEqual(
      new Map([
        ["node-1", 2],
        ["node-2", 2],
      ]),
    );
  });

  it("ignores a forged phase bucket that breaks its own phase's rule", async () => {
    const { fac, forgeRaw } = await setup(TWO_VOTE_PHASES, "vote-1");
    // Over vote-2's budget, forged while vote-1 is current: each bucket is
    // validated against ITS phase's rule, not the current one's.
    await forgeRaw(MALLORY, { phaseVotes: { "vote-2": { "node-1": 4 } } });
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("ignores a ballot naming a phase the definition does not declare", async () => {
    const { fac, forgeRaw } = await setup(TWO_VOTE_PHASES, "vote-1");
    // An unknown phase has no rule to validate against; trusting it would be
    // an unbounded side budget.
    await forgeRaw(MALLORY, { phaseVotes: { reflect: { "node-1": 1 } } });
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
    await forgeRaw(MALLORY, { phaseVotes: { bogus: { "node-1": 1 } } });
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("ignores a ballot whose legacy and phase entries only overspend COMBINED", async () => {
    const { fac, forgeRaw } = await setup(TWO_VOTE_PHASES, "vote-1");
    // Each part fits budget 3 alone; together they spend 4 in vote-1 — and
    // legacy charges every phase.
    await forgeRaw(MALLORY, { votes: { "node-1": 2 }, phaseVotes: { "vote-1": { "node-2": 2 } } });
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("drops an oversized legacy ballot even after voting has closed", async () => {
    const { fac, forgeBallot } = await setup(TWO_VOTE_PHASES, "vote-1");
    // Over every phase's budget. Validated only against the CURRENT phase's
    // rule, this would wait out the voting — no rule is current during
    // discuss — and surface in the final ranking.
    await forgeBallot(MALLORY, { "node-1": 4 });
    await fac.advance("b1", "discuss", FAC);
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("drops a legacy ballot that breaks a NON-current phase's tighter rule", async () => {
    const tiered: CeremonyDefinition = {
      kind: "retro",
      buckets: [{ id: "went-well", label: "Went well" }],
      phases: [
        { id: "reflect", label: "Reflect", mode: "private-draft" },
        {
          id: "vote-1",
          label: "First vote",
          mode: "vote",
          voteRule: { budget: 3, allowSelfVote: true, talliesVisibleDuringVoting: true },
        },
        {
          id: "vote-2",
          label: "Second vote",
          mode: "vote",
          voteRule: { budget: 1, allowSelfVote: true, talliesVisibleDuringVoting: true },
        },
      ],
    };
    const { fac, forgeBallot } = await setup(tiered, "vote-1");
    // Fits vote-1's budget of 3, breaks vote-2's budget of 1. Legacy charges
    // EVERY phase, so it must fit every phase's rule — accepted here, it
    // would stand as an un-cast-able 2-vote spend against vote-2.
    await forgeBallot(MALLORY, { "node-1": 2 });
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });

  it("drops a legacy ballot when the definition declares no vote phase", async () => {
    const voteless: CeremonyDefinition = {
      kind: "retro",
      buckets: [{ id: "went-well", label: "Went well" }],
      phases: [
        { id: "reflect", label: "Reflect", mode: "private-draft" },
        { id: "discuss", label: "Discuss", mode: "discuss" },
      ],
    };
    const { fac, forgeBallot } = await setup(voteless, "discuss");
    // No vote phase means no rule this ballot could ever have been cast
    // under — it is a forgery by construction.
    await forgeBallot(MALLORY, { "node-1": 1 });
    expect(await fac.tallies("b1", FAC)).toEqual(new Map());
  });
});

describe("session ids", () => {
  it("are unique even when two sessions start in the same millisecond", async () => {
    const server = createFakeHomeserver("b1");
    server.members = [FAC.author];
    server.powerLevels.users[FAC.author] = 50;
    const frozen = () => 1_700_000_000_000;
    const store = createMatrixCeremonyStore({ client: server.clientFor(FAC.author), now: frozen });

    const first = await store.startSession("b1", VOTING, FAC);
    await store.endSession("b1", FAC);
    const second = await store.startSession("b1", VOTING, FAC);

    // A clock-derived id would collide here, collapsing draft and vote scoping
    // across two different retros on the same board.
    expect(second.sessionId).not.toBe(first.sessionId);
  });
});
