import type { BoardEvent } from "@board-kit/contracts";
import { createPresence } from "./presence.ts";
import type { PeerCursor } from "./session.ts";
import { createFakeSession } from "./test-doubles.ts";

/**
 * Presence: the roster goes UP as a BoardEvent, cursors stay INSIDE the engine.
 *
 * The fixtures use `new Set(...)`, and that is correct here. `createPresence`
 * consumes a `JamSession`, which sits DOWNSTREAM of the wire decode — by this
 * point capabilities are already `Set`s and match the board layer's
 * `Participant`. The array shape belongs only between `jam-sync` and
 * `createJamSession`; these tests use `createFakeSession` (decoded), not a fake
 * socket (wire).
 */

const participant = (userId: string, displayName: string) => ({
  userId,
  displayName,
  capabilities: new Set(["view"] as const),
});

const latest = <T>(items: readonly T[]): T => {
  const item = items.at(-1);
  if (item === undefined) throw new Error("Expected at least one item");
  return item;
};

describe("cursors, engine-internal", () => {
  it("publishes a cursor to the transport", () => {
    const session = createFakeSession();
    createPresence(session).publishCursor({ x: 1, y: 2 });
    expect(session.sent.filter((m) => m.type === "cursor")).toHaveLength(1);
  });

  it("delivers peer cursors to engine-internal subscribers", () => {
    const session = createFakeSession();
    const seen: PeerCursor[] = [];
    createPresence(session).onPeerCursors((cursors) => seen.push(...cursors));
    session.emit({ type: "cursor", userId: "@b:example.org", x: 5, y: 6 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ userId: "@b:example.org", x: 5, y: 6 });
  });

  it("keeps the latest position per peer, not a trail", () => {
    const session = createFakeSession();
    const presence = createPresence(session);
    const frames: (readonly PeerCursor[])[] = [];
    presence.onPeerCursors((cursors) => frames.push(cursors));
    session.emit({ type: "cursor", userId: "@b:example.org", x: 5, y: 6 });
    session.emit({ type: "cursor", userId: "@b:example.org", x: 7, y: 8 });
    expect(latest(frames)).toEqual([{ userId: "@b:example.org", x: 7, y: 8 }]);
  });

  it("drops a departed participant's cursor", () => {
    // A cursor with no one behind it points at nothing: presence keyed by the
    // roster is what stops a leaver's pointer haunting the board.
    const session = createFakeSession();
    const presence = createPresence(session);
    const frames: (readonly PeerCursor[])[] = [];
    presence.onPeerCursors((cursors) => frames.push(cursors));
    session.emit({
      type: "roster",
      participants: [participant("@a:example.org", "A"), participant("@b:example.org", "B")],
    });
    session.emit({ type: "cursor", userId: "@b:example.org", x: 5, y: 6 });
    session.emit({ type: "roster", participants: [participant("@a:example.org", "A")] });
    expect(latest(frames)).toEqual([]);
  });
});

describe("the roster boundary", () => {
  it("exposes only roster fields upward — never cursor coordinates", () => {
    const session = createFakeSession();
    const presence = createPresence(session);
    session.emit({
      type: "roster",
      participants: [
        { userId: "@a:example.org", displayName: "A", capabilities: new Set(["view"]) },
      ],
    });
    // Spec §5.4, structurally: if cursor coordinates ever appear on a roster
    // participant, this fails.
    const [first] = presence.roster();
    expect(first).toEqual({
      userId: "@a:example.org",
      displayName: "A",
      capabilities: new Set(["view"]),
    });
    expect(first).not.toHaveProperty("x");
    expect(first).not.toHaveProperty("y");
  });

  it("emits a roster BoardEvent so the shell can render presence", () => {
    const session = createFakeSession();
    const events: BoardEvent[] = [];
    createPresence(session, (event) => events.push(event));
    session.emit({
      type: "roster",
      participants: [
        { userId: "@a:example.org", displayName: "A", capabilities: new Set(["view"]) },
      ],
    });
    expect(events.map((event) => event.type)).toContain("roster");
  });

  it("emits no BoardEvent for a peer cursor", () => {
    // The split made operational: cursors stay entirely inside the engine,
    // which is what keeps BoardEvent engine-neutral across two engines with
    // incompatible coordinate models.
    const session = createFakeSession();
    const events: BoardEvent[] = [];
    createPresence(session, (event) => events.push(event));
    session.emit({ type: "cursor", userId: "@b:example.org", x: 5, y: 6 });
    expect(events).toHaveLength(0);
  });
});

describe("throttling", () => {
  const throttled = () => {
    const session = createFakeSession();
    let at = 0;
    const waits: { ms: number; fire: () => void }[] = [];
    const presence = createPresence(session, undefined, {
      throttleMs: 50,
      now: () => at,
      wait: (ms, fn) => {
        waits.push({ ms, fire: fn });
        return () => undefined;
      },
    });
    return { session, presence, waits, tick: (to: number) => (at = to) };
  };

  const cursorsSent = (session: ReturnType<typeof createFakeSession>) =>
    session.sent.filter((m) => m.type === "cursor");

  it("sends at most one cursor per interval, then the latest as the trailing edge", () => {
    const { session, presence, waits, tick } = throttled();
    presence.publishCursor({ x: 1, y: 2 });
    tick(10);
    presence.publishCursor({ x: 3, y: 4 });
    tick(20);
    presence.publishCursor({ x: 5, y: 6 });
    // Every mouse move is a frame on a shared socket; unthrottled, one waving
    // pointer outshouts the document traffic for everyone on the board.
    expect(cursorsSent(session)).toHaveLength(1);
    expect(cursorsSent(session)[0]).toMatchObject({ x: 1, y: 2 });

    tick(50);
    latest(waits).fire();
    // The trailing edge carries where the pointer ENDED UP: dropping it would
    // freeze every peer's view of this cursor mid-path.
    expect(cursorsSent(session)).toHaveLength(2);
    expect(latest(cursorsSent(session))).toMatchObject({ x: 5, y: 6 });
  });

  it("sends immediately again once the interval has passed", () => {
    const { session, presence, waits, tick } = throttled();
    presence.publishCursor({ x: 1, y: 2 });
    tick(60);
    presence.publishCursor({ x: 3, y: 4 });
    expect(cursorsSent(session)).toHaveLength(2);
    expect(waits).toHaveLength(0);
  });
});

describe("closing", () => {
  it("detaches from the session and stops publishing", () => {
    const session = createFakeSession();
    const events: BoardEvent[] = [];
    const presence = createPresence(session, (event) => events.push(event));
    presence.close();
    session.emit({
      type: "roster",
      participants: [
        { userId: "@a:example.org", displayName: "A", capabilities: new Set(["view"]) },
      ],
    });
    presence.publishCursor({ x: 1, y: 2 });
    // A closed presence emitting into the shell is the late-event class the
    // engine port forbids, one layer down.
    expect(events).toHaveLength(0);
    expect(presence.roster()).toHaveLength(0);
    expect(session.sent.filter((m) => m.type === "cursor")).toHaveLength(0);
  });
});
