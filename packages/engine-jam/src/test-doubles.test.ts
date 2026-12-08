import { createFakeSession, createMemoryBoard, FIXTURE_ELEMENTS } from "./test-doubles.ts";

/**
 * The double is tested because the engine's conformance rests on it.
 *
 * A fake that quietly failed to echo an edit, or resolved a commit before taking
 * it, would let the engine pass by emitting nothing — and the failure would look
 * like the engine's. Every behaviour asserted here is one a conformance case reads
 * through.
 */

const BOARD = "!r:agency.gov|abc";
const OTHER = "!r:agency.gov|def";
const BOB = {
  userId: "@bob:agency.gov",
  displayName: "Bob",
  capabilities: new Set(["view" as const]),
};

describe("the in-memory jam board", () => {
  it("starts every board from the fixture scene", () => {
    // Non-empty, or the index cases assert shapes over nothing.
    const board = createMemoryBoard();
    expect(board.connect(BOARD).elements()).toEqual(FIXTURE_ELEMENTS);
    expect(FIXTURE_ELEMENTS.length).toBeGreaterThan(0);
  });

  it("carries a connector with both endpoints", () => {
    // The suite's connector assertions never run for a fixture without one, so
    // this is what keeps that coverage from being silently absent.
    const arrow = FIXTURE_ELEMENTS.find((e) => e.type === "arrow");
    expect(arrow?.startBinding?.elementId).toBe("rect-1");
    expect(arrow?.endBinding?.elementId).toBe("rect-2");
  });

  it("shows one connection's commit to another on the same board", () => {
    const board = createMemoryBoard();
    const mine = board.connect(BOARD);
    const theirs = board.connect(BOARD);
    const seen: unknown[] = [];
    theirs.onElements((elements) => seen.push(elements));

    const next = [{ id: "rect-3", type: "rectangle", x: 5, y: 5, width: 10, height: 10 }];
    return mine.commit(next).then(() => {
      expect(seen).toEqual([next]);
      expect(theirs.elements()).toEqual(next);
    });
  });

  it("keeps two boards' scenes apart", () => {
    // A module-level scene would make this impossible to test, and a board showing
    // another board's elements is the worst failure this port can have.
    const board = createMemoryBoard();
    const here = board.connect(BOARD);
    const there = board.connect(OTHER);
    return here
      .commit([{ id: "only-here", type: "rectangle", x: 0, y: 0, width: 1, height: 1 }])
      .then(() => {
        expect(there.elements()).toEqual(FIXTURE_ELEMENTS);
      });
  });

  it("resolves a commit only after the document holds it", async () => {
    // The resolution is the `saved` boundary the shell shows. Resolving on send
    // would report saved for an edit still in flight.
    const board = createMemoryBoard();
    const document = board.connect(BOARD);
    let echoed = false;
    document.onElements(() => {
      echoed = true;
    });
    const pending = document.commit([
      { id: "x", type: "rectangle", x: 0, y: 0, width: 1, height: 1 },
    ]);
    // Not yet: a synchronous resolution would let the engine emit dirty and saved
    // in one turn, and ordering could not be shown.
    expect(echoed).toBe(false);
    await pending;
    expect(echoed).toBe(true);
  });

  it("refuses a commit after the document is closed", async () => {
    // Accepted and dropped, the engine would report `saved` for work nothing holds.
    const board = createMemoryBoard();
    const document = board.connect(BOARD);
    document.close();
    await expect(
      document.commit([{ id: "x", type: "rectangle", x: 0, y: 0, width: 1, height: 1 }]),
    ).rejects.toThrow(/closed/i);
  });

  it("reaches every open board when a participant joins", () => {
    const board = createMemoryBoard();
    const document = board.connect(BOARD);
    const seen: unknown[] = [];
    document.onParticipants((participants) => seen.push(participants));
    board.join(BOB);
    expect(seen).toHaveLength(1);
    expect(document.participants().map((p) => p.userId)).toContain(BOB.userId);
  });

  it("does not list a rejoining participant twice", () => {
    const board = createMemoryBoard();
    const document = board.connect(BOARD);
    board.join(BOB);
    board.join(BOB);
    expect(document.participants().filter((p) => p.userId === BOB.userId)).toHaveLength(1);
  });

  it("stops delivering to a listener that unsubscribed", () => {
    // The engine unsubscribes on unmount, and the conformance case for going silent
    // after unmount is only meaningful if this actually stops.
    const board = createMemoryBoard();
    const document = board.connect(BOARD);
    const seen: unknown[] = [];
    const stop = document.onParticipants((p) => seen.push(p));
    stop();
    board.join(BOB);
    expect(seen).toEqual([]);
  });

  it("detaches a closed connection's listeners", () => {
    // The engine closes its document on unmount, and board-kit's port forbids any
    // event after that. A listener left registered is called for work arriving after
    // the caller stopped listening, so "goes silent after unmount" would pass here
    // and fail against a real relay.
    const board = createMemoryBoard();
    const leaving = board.connect(BOARD);
    const staying = board.connect(BOARD);
    const gone: unknown[] = [];
    const live: unknown[] = [];
    leaving.onParticipants((p) => gone.push(p));
    leaving.onCapabilities?.((c) => gone.push(c));
    leaving.onElements((e) => gone.push(e));
    staying.onParticipants((p) => live.push(p));

    leaving.close();
    board.join(BOB);
    board.reportCapabilities(new Set(["view"]));

    expect(gone).toEqual([]);
    // And the board is still reachable, because another connection holds it open.
    expect(live).toHaveLength(1);
  });

  it("stops reaching a board once its last connection closes", () => {
    const board = createMemoryBoard();
    const only = board.connect(BOARD);
    const seen: unknown[] = [];
    only.onParticipants((p) => seen.push(p));
    only.close();
    board.join(BOB);
    expect(seen).toEqual([]);
  });

  it("keeps two connections apart when they share a callback", () => {
    // The listener sets are keyed by function identity, so one shared callback —
    // a helper in a test, or a bound method from an engine mounted twice — would
    // collapse to a single entry, and closing either connection would silently
    // unsubscribe the other.
    const board = createMemoryBoard();
    const first = board.connect(BOARD);
    const second = board.connect(BOARD);
    const seen: unknown[] = [];
    const shared = (p: unknown): void => {
      seen.push(p);
    };
    first.onParticipants(shared);
    second.onParticipants(shared);
    first.close();
    board.join(BOB);
    expect(seen).toHaveLength(1);
  });

  it("survives closing the same connection twice", () => {
    // A double close must not decrement the board's count twice and take a live
    // connection's board out from under it.
    const board = createMemoryBoard();
    const first = board.connect(BOARD);
    const second = board.connect(BOARD);
    const seen: unknown[] = [];
    second.onParticipants((p) => seen.push(p));
    first.close();
    first.close();
    board.join(BOB);
    expect(seen).toHaveLength(1);
  });

  it("reports a capability change to every connection", () => {
    const board = createMemoryBoard();
    const document = board.connect(BOARD);
    const seen: unknown[] = [];
    document.onCapabilities?.((capabilities) => seen.push([...capabilities]));
    board.reportCapabilities(new Set(["view"]));
    expect(seen).toEqual([["view"]]);
  });

  it("names snapshots deterministically", async () => {
    // A random or clock-based id makes a failure unreproducible, and the engine
    // treats them as opaque anyway.
    const board = createMemoryBoard();
    const document = board.connect(BOARD);
    expect(await document.snapshot()).toBe("snapshot-1");
    expect(await document.snapshot()).toBe("snapshot-2");
    expect(board.snapshots()).toEqual(["snapshot-1", "snapshot-2"]);
  });

  it("records what was committed, in order", async () => {
    const board = createMemoryBoard();
    const document = board.connect(BOARD);
    const first = [{ id: "a", type: "rectangle", x: 0, y: 0, width: 1, height: 1 }];
    const second = [{ id: "b", type: "rectangle", x: 1, y: 1, width: 1, height: 1 }];
    await document.commit(first);
    await document.commit(second);
    expect(board.commits()).toEqual([first, second]);
  });
});

describe("the fake session", () => {
  it("keeps an edit pending until an emitted ack retires it", () => {
    // Presence and adapter tests key their own behaviour to the real session's
    // retire-on-ack; a fake that retired on send would let them pass against a
    // rule the real session does not have.
    const session = createFakeSession();
    const updateId = session.applyLocal([
      { id: "a", type: "rectangle", x: 0, y: 0, width: 1, height: 1 },
    ]);
    expect(updateId).not.toBeNull();
    expect(session.pendingUpdates()).toHaveLength(1);
    expect(session.sent.filter((m) => m.type === "update")).toHaveLength(1);
    if (updateId !== null) session.emit({ type: "ack", updateId });
    expect(session.pendingUpdates()).toHaveLength(0);
  });

  it("replaces the roster per frame, exactly like the session it stands in for", () => {
    const session = createFakeSession();
    session.emit({ type: "roster", participants: [BOB] });
    session.emit({
      type: "roster",
      participants: [
        { userId: "@ann:agency.gov", displayName: "Ann", capabilities: new Set(["view" as const]) },
      ],
    });
    expect(session.participants().map((p) => p.userId)).toEqual(["@ann:agency.gov"]);
  });

  it("goes to closed through the status channel and stops transmitting", () => {
    const session = createFakeSession();
    const statuses: string[] = [];
    session.onStatus((status) => statuses.push(status));
    session.close();
    session.sendCursor(1, 2);
    expect(statuses).toEqual(["closed"]);
    expect(session.status()).toBe("closed");
    expect(session.sent).toHaveLength(0);
    expect(session.applyLocal([])).toBeNull();
  });
});

const fixtureElement = (id: string) => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 1,
  height: 1,
});

describe("the fake session agrees with the real one", () => {
  // The two behaviours a cooperative fake drifts on first, pinned so a consumer
  // tested against the fake cannot pass while the real session refuses.
  it("keeps the shell's revocation through a later server grant", () => {
    const session = createFakeSession();
    session.setShellCapabilities(new Set(["view"]));
    session.emit({ type: "grant", capabilities: new Set(["view", "edit"]), canWrite: true });
    expect(session.canWrite()).toBe(false);
    expect(session.applyLocal([fixtureElement("a")])).toBeNull();
  });

  it("rolls a rejected edit off the canvas and says so", () => {
    const session = createFakeSession();
    const scenes: number[] = [];
    session.onRemote((scene) => scenes.push(scene.length));
    const updateId = session.applyLocal([fixtureElement("mine")]);
    expect(session.scene().map((element) => element.id)).toContain("mine");
    session.emit({ type: "reject", updateId: updateId ?? "", reason: "no-write-capability" });
    // Off the canvas, not just out of the queue — and announced, so a consumer
    // redraws rather than showing work nothing holds.
    expect(session.scene().map((element) => element.id)).not.toContain("mine");
    expect(scenes.at(-1)).toBe(0);
  });
});
