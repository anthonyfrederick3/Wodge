import type { MatrixClient } from "matrix-js-sdk";
import { runCeremonyStoreConformance } from "@board-kit/ceremonies/conformance";
import { createFakeHomeserver } from "./matrix-ceremony-harness";
import {
  CEREMONY_DRAFTS_EVENT,
  CEREMONY_POWER_LEVEL_OVERRIDES,
  CEREMONY_STATE_EVENT,
} from "./matrix-events";
import { createMatrixCeremonyStore } from "./MatrixCeremonyStore";
import { readLegacySlot, readSessionRecords } from "./session-records";

/**
 * The Matrix adapter is held to the same portable contract as the reference
 * store. Anything it cannot satisfy is a finding about the contract, not a
 * licence to special-case the adapter.
 */

const SUITE_AUTHORS = [
  "@fac:example.org",
  "@alice:example.org",
  "@bob:example.org",
  "@stranger:example.org",
  "@viewer:example.org",
  "@commenter:example.org",
];

runCeremonyStoreConformance("matrix", () => {
  const server = createFakeHomeserver("b1");
  // Everyone is joined, so the projected roster is non-empty — the case that
  // would catch an adapter asserting an empty participants list.
  server.members = [...SUITE_AUTHORS];
  // Provision the room as a ceremony room: the facilitator manages the session,
  // everyone else is PL0 and needs the override to write their own ballot.
  server.powerLevels.users["@fac:example.org"] = 50;
  Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);

  let clock = 1_700_000_000_000;
  // Monotonic so two sessions on one board cannot share a sessionId.
  const now = () => (clock += 1);

  return (author: string) => createMatrixCeremonyStore({ client: server.clientFor(author), now });
});

describe("a definition that declares NO valid buckets", () => {
  it("rejects every draft — declared-empty is not legacy-absent", async () => {
    const server = createFakeHomeserver("b1");
    server.members = ["@fac:example.org", "@alice:example.org"];
    server.powerLevels.users["@fac:example.org"] = 50;
    Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
    let clock = 1_700_000_000_000;
    const now = () => (clock += 1);
    const fac = createMatrixCeremonyStore({ client: server.clientFor("@fac:example.org"), now });
    const alice = createMatrixCeremonyStore({
      client: server.clientFor("@alice:example.org"),
      now,
    });
    const FAC = {
      author: "@fac:example.org",
      capabilities: new Set(["view", "comment", "edit"] as const),
      canManage: true,
    };
    const ALICE = {
      author: "@alice:example.org",
      capabilities: new Set(["view", "comment", "edit"] as const),
      canManage: false,
    };

    await fac.startSession(
      "b1",
      {
        kind: "retro",
        buckets: [],
        phases: [{ id: "reflect", label: "Reflect", mode: "private-draft" }],
      },
      FAC,
    );
    await expect(
      alice.putDraft(
        "b1",
        { draftId: "d1", text: "x", bucket: "went-well", anonymous: true },
        ALICE,
      ),
    ).rejects.toMatchObject({ code: "UnknownBucket" });

    // A PRESENT-but-malformed declaration is broken, not legacy: it also
    // validates, and rejects what it cannot vouch for.
    await fac.endSession("b1", FAC);
    await fac.startSession(
      "b1",
      {
        kind: "retro",
        buckets: "garbage",
        phases: [{ id: "reflect", label: "Reflect", mode: "private-draft" }],
      } as unknown as Parameters<typeof fac.startSession>[1],
      FAC,
    );
    await expect(
      alice.putDraft(
        "b1",
        { draftId: "d2", text: "x", bucket: "went-well", anonymous: true },
        ALICE,
      ),
    ).rejects.toMatchObject({ code: "UnknownBucket" });
  });
});

describe("room account-data sync lag", () => {
  it("reads an accepted draft before the SDK room cache receives its echo", async () => {
    const server = createFakeHomeserver("b1");
    const userId = "@fac:example.org";
    server.members = [userId];
    server.powerLevels.users[userId] = 50;
    Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
    const raw = server.clientFor(userId);
    const accepted: unknown[] = [];
    const lagging = {
      ...(raw as unknown as Record<string, unknown>),
      setRoomAccountData: (_roomId: string, _type: string, content: unknown) => {
        // The HTTP write succeeded, but this client's Room still exposes the
        // previous sync. This is the real SDK window that made every newly
        // submitted note appear only after the following submission.
        accepted.push(content);
        return Promise.resolve({});
      },
    } as unknown as MatrixClient;
    const store = createMatrixCeremonyStore({ client: lagging });
    const context = {
      author: userId,
      capabilities: new Set(["view", "comment", "edit"] as const),
      canManage: true,
    };

    await store.startSession(
      "b1",
      {
        kind: "retro",
        buckets: [{ id: "well", label: "Went well" }],
        phases: [
          { id: "reflect", label: "Reflect", mode: "private-draft" },
          { id: "reveal", label: "Reveal", mode: "reveal" },
        ],
      },
      context,
    );
    await store.putDraft(
      "b1",
      { draftId: "d1", text: "visible now", bucket: "well", anonymous: true },
      context,
    );

    expect(accepted).toHaveLength(1);
    expect(raw.getRoom("b1")?.getAccountData(CEREMONY_DRAFTS_EVENT)).toBeUndefined();
    await expect(store.listOwnDrafts("b1", context)).resolves.toMatchObject([
      { draftId: "d1", text: "visible now", bucket: "well" },
    ]);
    await expect(store.listOwnRevealableDrafts("b1", context)).resolves.toMatchObject([
      { draftId: "d1", text: "visible now", bucket: "well" },
    ]);

    // Its own sync echo retires the local authority. A later write from a
    // second tab of this same account must then become visible.
    await raw.setRoomAccountData("b1", CEREMONY_DRAFTS_EVENT, accepted[0] as never);
    await store.listOwnDrafts("b1", context);
    await raw.setRoomAccountData("b1", CEREMONY_DRAFTS_EVENT, {
      sessionId: (accepted[0] as { sessionId: string }).sessionId,
      drafts: [
        {
          draftId: "d2",
          text: "from another tab",
          bucket: "well",
          anonymous: true,
        },
      ],
    });
    await expect(store.listOwnDrafts("b1", context)).resolves.toMatchObject([
      { draftId: "d2", text: "from another tab" },
    ]);
  });
});

describe("a session persisted before buckets existed", () => {
  it("grandfathers drafts through instead of stranding the ceremony", async () => {
    const server = createFakeHomeserver("b1");
    server.members = ["@fac:example.org", "@alice:example.org"];
    server.powerLevels.users["@fac:example.org"] = 50;
    Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
    let clock = 1_700_000_000_000;
    const now = () => (clock += 1);

    const fac = createMatrixCeremonyStore({ client: server.clientFor("@fac:example.org"), now });
    const alice = createMatrixCeremonyStore({
      client: server.clientFor("@alice:example.org"),
      now,
    });
    const FAC = {
      author: "@fac:example.org",
      capabilities: new Set(["view", "comment", "edit"] as const),
      canManage: true,
    };
    const ALICE = {
      author: "@alice:example.org",
      capabilities: new Set(["view", "comment", "edit"] as const),
      canManage: false,
    };

    // The definition as the PREVIOUS release wrote it: no buckets field.
    const legacyDef = {
      kind: "retro",
      phases: [
        { id: "reflect", label: "Reflect", mode: "private-draft" },
        { id: "reveal", label: "Reveal", mode: "reveal" },
      ],
    } as unknown as Parameters<typeof fac.startSession>[1];
    await fac.startSession("b1", legacyDef, FAC);

    // A mid-upgrade participant must still be able to draft — rejecting
    // every bucket would strand the running retro.
    await expect(
      alice.putDraft(
        "b1",
        { draftId: "d1", text: "still works", bucket: "went-well", anonymous: true },
        ALICE,
      ),
    ).resolves.toEqual({ author: "@alice:example.org", draftId: "d1" });
  });
});

describe("a session persisted before the board tag existed", () => {
  it("answers to whichever board asks, instead of stranding the running retro", async () => {
    const server = createFakeHomeserver("!r:example.org");
    server.members = ["@fac:example.org"];
    server.powerLevels.users["@fac:example.org"] = 50;
    const FAC = {
      author: "@fac:example.org",
      capabilities: new Set(["view", "comment", "edit"] as const),
      canManage: true,
    };

    // The record as the PREVIOUS release wrote it: no boardId tag. Written
    // through the harness client directly, because the store now always tags.
    await server.clientFor("@fac:example.org").sendStateEvent(
      "!r:example.org",
      CEREMONY_STATE_EVENT,
      {
        sessionId: "!r:example.org:legacy",
        definition: {
          kind: "retro",
          buckets: [{ id: "went-well", label: "Went well" }],
          phases: [{ id: "reflect", label: "Reflect", mode: "private-draft" }],
        },
        currentPhaseId: "reflect",
      },
      "",
    );

    const store = createMatrixCeremonyStore({ client: server.clientFor("@fac:example.org") });
    // Absence of the tag reads as "answers to whichever board asks" — exact
    // for the one-board rooms that produced such records, and the only
    // reading that does not strand a retro mid-upgrade.
    const viaBoard = await store.getState("!r:example.org|b1", FAC);
    expect(viaBoard?.sessionId).toBe("!r:example.org:legacy");
    const viaRoom = await store.getState("!r:example.org", FAC);
    expect(viaRoom?.sessionId).toBe("!r:example.org:legacy");
  });
});

describe("a legacy session whose slot catch-up crashed mid-write", () => {
  it("catches the slot up on the NEXT write instead of deciding by provenance", async () => {
    const server = createFakeHomeserver("!r:example.org");
    server.members = ["@fac:example.org"];
    server.powerLevels.users["@fac:example.org"] = 50;
    const FAC = {
      author: "@fac:example.org",
      capabilities: new Set(["view", "comment", "edit"] as const),
      canManage: true,
    };
    const raw = server.clientFor("@fac:example.org");
    await raw.sendStateEvent(
      "!r:example.org",
      CEREMONY_STATE_EVENT,
      {
        sessionId: "!r:example.org:legacy",
        definition: {
          kind: "retro",
          buckets: [],
          phases: [
            { id: "reflect", label: "Reflect", mode: "private-draft" },
            { id: "group", label: "Group", mode: "group" },
          ],
        },
        currentPhaseId: "reflect",
      },
      "",
    );

    // The advance lands keyed and crashes on the slot catch-up. (The harness
    // client is a plain object behind its cast; the spread routes through
    // Record so no class instance is being spread.)
    let failSlot = 1;
    const crashing = {
      ...(raw as unknown as Record<string, unknown>),
      sendStateEvent: (roomId: string, type: string, content: unknown, key: string) => {
        if (key === "" && failSlot > 0) {
          failSlot -= 1;
          return Promise.reject(new Error("slot write lost"));
        }
        return raw.sendStateEvent(roomId, type as never, content as never, key);
      },
    } as unknown as MatrixClient;
    await expect(
      createMatrixCeremonyStore({ client: crashing }).advance("!r:example.org", "group", FAC),
    ).rejects.toThrow("slot write lost");

    // Reads now serve the keyed copy and suppress the stale slot, so a
    // provenance test (`record.stateKey === ""`) would answer "keyed"
    // forever — while a pre-keying client stares at the stale slot.
    const store = createMatrixCeremonyStore({ client: raw });
    expect((await store.getState("!r:example.org", FAC))?.currentPhaseId).toBe("group");
    expect(readLegacySlot(raw, "!r:example.org")?.currentPhaseId).toBe("reflect");

    // The next write asks the RAW slot instead, and catches it up whole.
    await store.endSession("!r:example.org", FAC);
    const slot = readLegacySlot(raw, "!r:example.org");
    expect(slot?.currentPhaseId).toBe("group");
    expect(slot?.endedAt).toBeDefined();
  });
});

describe("malformed session records", () => {
  it("drops a broken core and degrades a broken summary, crashing nobody", async () => {
    // Manager-writable state reaching every member's surface: a crash here
    // is room-wide. Broken core → not a session; broken summary → a frozen
    // session without one.
    const server = createFakeHomeserver("b1");
    server.members = ["@fac:example.org"];
    server.powerLevels.users["@fac:example.org"] = 50;
    Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
    const client = server.clientFor("@fac:example.org");

    // Core broken: definition.phases is not an array.
    await client.sendStateEvent(
      "b1",
      "us.teambespin.chat.ceremony" as never,
      {
        sessionId: "bad-1",
        currentPhaseId: "reflect",
        definition: { kind: "retro", phases: "garbage" },
      } as never,
      "bad-1",
    );
    // Summary broken: actionItems malformed; core sound.
    await client.sendStateEvent(
      "b1",
      "us.teambespin.chat.ceremony" as never,
      {
        sessionId: "frozen-1",
        currentPhaseId: "discuss",
        definition: {
          kind: "retro",
          buckets: [],
          phases: [{ id: "d", label: "D", mode: "discuss" }],
        },
        startedAt: 5,
        endedAt: 9,
        summary: {
          topics: [],
          actionItems: [{ nope: true }],
          participants: [],
          startedAt: 5,
          endedAt: 9,
        },
      } as never,
      "frozen-1",
    );

    // A non-string label is a React child in the rail — throws room-wide.
    await client.sendStateEvent(
      "b1",
      "us.teambespin.chat.ceremony" as never,
      {
        sessionId: "bad-2",
        currentPhaseId: "d",
        definition: {
          kind: "retro",
          buckets: [],
          phases: [{ id: "d", label: {}, mode: "discuss" }],
        },
      } as never,
      "bad-2",
    );
    // A stamp outside Date's range RangeErrors out of the listing's title.
    await client.sendStateEvent(
      "b1",
      "us.teambespin.chat.ceremony" as never,
      {
        sessionId: "bad-4",
        currentPhaseId: "d",
        startedAt: 1e100,
        definition: {
          kind: "retro",
          buckets: [],
          phases: [{ id: "d", label: "D", mode: "discuss" }],
        },
      } as never,
      "bad-4",
    );
    // A vote phase without a usable rule dereferences in every store.
    await client.sendStateEvent(
      "b1",
      "us.teambespin.chat.ceremony" as never,
      {
        sessionId: "bad-3",
        currentPhaseId: "v",
        definition: {
          kind: "retro",
          buckets: [],
          phases: [{ id: "v", label: "Vote", mode: "vote" }],
        },
      } as never,
      "bad-3",
    );

    const records = readSessionRecords(client, "b1");
    expect(records.map((r) => r.content.sessionId)).toEqual(["frozen-1"]);
    expect(records[0]?.content.summary).toBeUndefined();
  });
});
