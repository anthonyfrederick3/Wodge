import type { CeremonyContext, CeremonyDefinition, CeremonyState } from "@board-kit/ceremonies";
import { createFakeHomeserver } from "./matrix-ceremony-harness";
import { createMatrixCeremonyStore } from "./MatrixCeremonyStore";

/**
 * Roster projection is host-specific — the portable suite asserts only that
 * `participants` is unchanged across `putDraft`, since it cannot know whether a
 * given host has a roster at all. Matrix does, so the projection is pinned here.
 */

const ctxFor = (
  author: string,
  canManage = false,
  capabilities: readonly string[] = ["view", "comment", "edit"],
): CeremonyContext =>
  ({ author, capabilities: new Set(capabilities), canManage }) as CeremonyContext;

const FAC = ctxFor("@fac:example.org", true);
const ALICE = ctxFor("@alice:example.org");

const RETRO: CeremonyDefinition = {
  kind: "retro",
  buckets: [{ id: "went-well", label: "Went well" }],
  phases: [
    { id: "reflect", label: "Reflect", mode: "private-draft" },
    { id: "reveal", label: "Reveal", mode: "reveal" },
  ],
};

const setup = () => {
  const server = createFakeHomeserver("b1");
  server.members = [FAC.author];
  server.powerLevels.users[FAC.author] = 50;
  let clock = 1_700_000_000_000;
  const now = () => (clock += 1);
  const storeFor = (ctx: CeremonyContext, serviceAccountIds?: ReadonlySet<string>) =>
    createMatrixCeremonyStore({
      client: server.clientFor(ctx.author),
      now,
      ...(serviceAccountIds === undefined ? {} : { serviceAccountIds }),
    });
  return { server, storeFor };
};

describe("MatrixCeremonyStore roster", () => {
  it("projects room membership, reflecting a mid-ceremony join", async () => {
    const { server, storeFor } = setup();
    const fac = storeFor(FAC);
    const started = await fac.startSession("b1", RETRO, FAC);
    expect(started.participants).toEqual([FAC.author]);

    server.members = [FAC.author, ALICE.author];

    // A roster written into the state event at startSession would still say one.
    expect((await fac.getState("b1", FAC))?.participants).toEqual([FAC.author, ALICE.author]);
  });

  it("keeps configured service accounts out of the projected roster", async () => {
    // A service account (jam relay, design gateway) joins the room to read
    // state, not to take part — the hub counts `participants` as "N
    // participants", so a service among them is a miscount.
    const service = "@jam-sync:example.org";
    const { server, storeFor } = setup();
    const fac = storeFor(FAC, new Set([service]));
    server.members = [FAC.author, service];

    const started = await fac.startSession("b1", RETRO, FAC);
    expect(started.participants).toEqual([FAC.author]);

    // …and it stays out as humans come and go.
    server.members = [FAC.author, ALICE.author, service];
    expect((await fac.getState("b1", FAC))?.participants).toEqual([FAC.author, ALICE.author]);
  });

  it("emits the updated roster through subscribe", async () => {
    const { server, storeFor } = setup();
    const fac = storeFor(FAC);
    await fac.startSession("b1", RETRO, FAC);

    const seen: CeremonyState[] = [];
    const off = fac.subscribe("b1", FAC, (s) => seen.push(s));
    server.members = [FAC.author, ALICE.author];
    await fac.advance("b1", "reveal", FAC);
    off();

    expect(seen.at(-1)?.participants).toEqual([FAC.author, ALICE.author]);
  });

  it("emits nothing when a participant drafts", async () => {
    const { server, storeFor } = setup();
    server.members = [FAC.author, ALICE.author];
    const fac = storeFor(FAC);
    await fac.startSession("b1", RETRO, FAC);

    const seen: CeremonyState[] = [];
    const off = fac.subscribe("b1", FAC, (s) => seen.push(s));

    // Alice's own client writes her own room account data.
    await storeFor(ALICE).putDraft(
      "b1",
      { draftId: "d1", text: "x", bucket: "went-well", anonymous: true },
      ALICE,
    );
    // The facilitator must not learn that Alice drafted, nor when.
    expect(seen).toHaveLength(0);

    await fac.advance("b1", "reveal", FAC);
    expect(seen.length).toBeGreaterThan(0);
    off();
  });

  it("refuses a context naming another user", async () => {
    const { storeFor } = setup();
    const aliceStore = storeFor(ALICE);
    // This client can only ever write Alice's account data; acting as Bob would
    // silently misattribute the write.
    await expect(aliceStore.listOwnDrafts("b1", ctxFor("@bob:example.org"))).rejects.toThrow(
      /acts as/,
    );
  });
});
