import type { BoardEvent, CapabilitySet } from "@board-kit/contracts";
import { anchorFromSelection, resolveAnchor } from "./anchors.ts";
import type { JamElement } from "./document.ts";
import { createJamEngine } from "./engine.ts";
import { createFakeSurface, createMemoryBoard } from "./test-doubles.ts";

/**
 * Comment anchors: which element a thread binds to, and where that element is NOW.
 *
 * A comment names a node, never coordinates — elements move, and a thread pinned
 * to where a sticky used to be is a review of empty canvas. The other direction
 * matters just as much: an anchor whose element is gone must say so, because the
 * shell renders an orphaned thread specially rather than at a stale position.
 */

const el = (id: string, over: Partial<JamElement> = {}): JamElement => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
  ...over,
});

describe("choosing an anchor from the selection", () => {
  it("anchors to the single selected element", () => {
    expect(anchorFromSelection([el("a")], ["a"])).toMatchObject({ nodeId: "a" });
  });

  it("anchors to the first of a multi-selection", () => {
    // Selection order, not scene order: the first thing the user put in the
    // selection is what they meant to comment on. Scene order would silently
    // re-aim the comment at whichever selected shape sits lowest in the stack.
    expect(anchorFromSelection([el("a"), el("b")], ["b", "a"])).toMatchObject({ nodeId: "b" });
  });

  it("returns undefined with no selection", () => {
    expect(anchorFromSelection([el("a")], [])).toBeUndefined();
  });

  it("carries the anchored element's position as the point", () => {
    // The whole anchor, strictly: the point is what lets the shell open its
    // composer at the shape without re-deriving geometry, and a nodeId alone
    // would compile while leaving every composer at 0,0.
    expect(anchorFromSelection([el("a", { x: 5, y: 7 })], ["a"])).toStrictEqual({
      nodeId: "a",
      point: { x: 5, y: 7 },
    });
  });

  it("skips a selected element that was deleted and anchors the next live one", () => {
    // A peer's delete can race the user's comment click. Giving up because the
    // first selected element just died would swallow the request while a live
    // selected element is still there; anchoring to the tombstone instead would
    // create a thread orphaned from birth.
    expect(
      anchorFromSelection([el("dead", { isDeleted: true }), el("live")], ["dead", "live"]),
    ).toMatchObject({ nodeId: "live" });
  });

  it("skips a selected id that names no element at all", () => {
    // A selection can outlive the scene it was made against — a remote scene
    // replacement drops elements outright, not just flags them.
    expect(anchorFromSelection([el("real")], ["ghost", "real"])).toMatchObject({
      nodeId: "real",
    });
  });

  it("returns undefined when nothing selected is still in the scene", () => {
    expect(
      anchorFromSelection([el("dead", { isDeleted: true })], ["dead", "ghost"]),
    ).toBeUndefined();
  });
});

describe("resolving an anchor against the live scene", () => {
  it("resolves an anchor to its element's current position", () => {
    expect(resolveAnchor([el("a", { x: 30, y: 40 })], "a")).toEqual({ x: 30, y: 40 });
  });

  it("returns undefined for an anchor whose element was deleted", () => {
    // Comments must degrade gracefully when their anchor is deleted, rather than
    // rendering at coordinates that no longer mean anything.
    expect(resolveAnchor([el("a", { isDeleted: true })], "a")).toBeUndefined();
  });

  it("returns undefined for an anchor naming no element in the scene", () => {
    expect(resolveAnchor([el("a")], "b")).toBeUndefined();
  });

  it("returns undefined when the element's position is not a usable point", () => {
    // Elements arrive over a socket from other clients. A NaN point places the
    // thread nowhere, and Infinity places it confidently off every screen.
    expect(resolveAnchor([el("a", { x: Number.NaN })], "a")).toBeUndefined();
    expect(resolveAnchor([el("a", { y: Number.POSITIVE_INFINITY })], "a")).toBeUndefined();
  });

  it("resolves an element whose size is garbage, because a point needs only the corner", () => {
    // Deliberately laxer than the index's whole-box rule: the element is still on
    // the canvas, and orphaning its thread because the WIDTH was garbage would
    // detach a comment from a shape the user can see.
    expect(resolveAnchor([el("a", { x: 3, y: 4, width: Number.NaN })], "a")).toEqual({
      x: 3,
      y: 4,
    });
  });
});

describe("what a comment request emits", () => {
  const BOARD = "board-anchors";
  const caps = (...c: ("view" | "comment" | "edit")[]): CapabilitySet => new Set(c);

  const mounted = async (initial: readonly JamElement[]) => {
    const board = createMemoryBoard(initial);
    const surface = createFakeSurface();
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => surface.mountSurface,
    });
    const events: BoardEvent[] = [];
    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });
    return { board, surface, events, session };
  };

  const lastAnchor = (events: readonly BoardEvent[]): BoardEvent | undefined =>
    events.filter((event) => event.type === "comment-anchor").at(-1);

  it("emits the comment-anchor carrying the node's point", async () => {
    const { surface, events, session } = await mounted([el("subject", { x: 12, y: 34 })]);
    surface.requestComment("subject");
    // Strictly, so a `point: undefined` snuck into the event would fail here:
    // the shell spreads the event into stored anchors, and an explicit undefined
    // is a value exactOptionalPropertyTypes exists to keep out.
    expect(lastAnchor(events)).toStrictEqual({
      type: "comment-anchor",
      nodeId: "subject",
      point: { x: 12, y: 34 },
    });
    session.unmount();
  });

  it("resolves the point from the scene as it is now, not as it was at mount", async () => {
    const { board, surface, events, session } = await mounted([el("subject", { x: 12, y: 34 })]);
    // A peer moves the shape after mount. The comment must land where the shape
    // is, not where it was when the board opened.
    const peer = board.connect(BOARD);
    await peer.commit([el("subject", { x: 99, y: 77 })]);
    surface.requestComment("subject");
    expect(lastAnchor(events)).toStrictEqual({
      type: "comment-anchor",
      nodeId: "subject",
      point: { x: 99, y: 77 },
    });
    peer.close();
    session.unmount();
  });

  it("emits the anchor without a point when the requested node is already deleted", async () => {
    // The click still happened, and swallowing it would make the comment button
    // silently dead — the shell owns deciding what an unanchorable request
    // becomes. But no point rides along: a fabricated one would pin the composer
    // to a shape that is not there.
    const { surface, events, session } = await mounted([el("gone", { isDeleted: true })]);
    surface.requestComment("gone");
    expect(lastAnchor(events)).toStrictEqual({ type: "comment-anchor", nodeId: "gone" });
    session.unmount();
  });
});
