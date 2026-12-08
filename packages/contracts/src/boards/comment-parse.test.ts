import { describe, it, expect } from "vitest";
import { boardCommentWire, isValidCommentTimestamp, parseBoardCommentContent } from "./parse";

/**
 * What this client will and will not read from another one.
 *
 * `events_default` is 0, so anyone in the room may send a board comment. This
 * parser is the whole boundary between that and the comment list, and a
 * rejected event is dropped rather than surfaced — so every rule here decides
 * whether something appears at all.
 */

const valid = {
  board_id: "b1",
  node_id: "n1",
  body: "does this need a back button?",
};

describe("parseBoardCommentContent", () => {
  it("reads a well-formed comment", () => {
    expect(parseBoardCommentContent(valid)).toEqual({
      boardId: "b1",
      nodeId: "n1",
      body: "does this need a back button?",
    });
  });

  it("rejects anything that is not an object", () => {
    for (const value of [null, undefined, "comment", 7, true, []]) {
      expect(parseBoardCommentContent(value)).toBeNull();
    }
  });

  it("requires a board id and a node id", () => {
    expect(parseBoardCommentContent({ ...valid, board_id: "" })).toBeNull();
    expect(parseBoardCommentContent({ ...valid, board_id: 7 })).toBeNull();
    expect(parseBoardCommentContent({ ...valid, node_id: undefined })).toBeNull();
    expect(parseBoardCommentContent({ ...valid, node_id: 7 })).toBeNull();
  });

  it("requires a body on anything that is not a resolution", () => {
    expect(parseBoardCommentContent({ ...valid, body: "" })).toBeNull();
    expect(parseBoardCommentContent({ ...valid, body: "   " })).toBeNull();
    expect(parseBoardCommentContent({ ...valid, body: 7 })).toBeNull();
  });

  it("allows a resolution to carry no body", () => {
    // Resolution is its own event pointing at a thread root; it has nothing to
    // say of its own.
    expect(parseBoardCommentContent({ board_id: "b1", node_id: "n1", resolves: "$root" })).toEqual({
      boardId: "b1",
      nodeId: "n1",
      body: "",
      resolves: "$root",
    });
  });

  it("rejects a resolution that names nothing", () => {
    expect(parseBoardCommentContent({ ...valid, resolves: "" })).toBeNull();
    expect(parseBoardCommentContent({ ...valid, resolves: 7 })).toBeNull();
  });

  it("rejects a parent that names nothing", () => {
    expect(parseBoardCommentContent({ ...valid, parent_id: "" })).toBeNull();
    expect(parseBoardCommentContent({ ...valid, parent_id: 7 })).toBeNull();
  });

  describe("anchor points", () => {
    it("keeps a well-formed one", () => {
      expect(parseBoardCommentContent({ ...valid, point: { x: 12, y: 34 } })?.point).toEqual({
        x: 12,
        y: 34,
      });
    });

    it("treats an absent point as ordinary", () => {
      // No pin is the common case; refusing those would hide most comments.
      expect(parseBoardCommentContent(valid)?.point).toBeUndefined();
    });

    it("rejects coordinates that are not finite numbers", () => {
      // `NaN` and `Infinity` are `typeof "number"`. They survive JSON as `null`
      // in most encoders, but a client that puts them on the wire another way
      // would otherwise anchor a comment nowhere renderable.
      for (const x of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        "12",
        null,
      ]) {
        expect(parseBoardCommentContent({ ...valid, point: { x, y: 0 } })).toBeNull();
        expect(parseBoardCommentContent({ ...valid, point: { x: 0, y: x } })).toBeNull();
      }
    });

    it("rejects a point that is not a pair of coordinates", () => {
      for (const point of [null, "12,34", 7, [], { x: 1 }, { y: 1 }]) {
        expect(parseBoardCommentContent({ ...valid, point })).toBeNull();
      }
    });
  });

  it("ignores fields it does not know", () => {
    // An older or newer client may send more. Refusing would make its comments
    // vanish; the extra field simply does not survive the parse.
    const parsed = parseBoardCommentContent({ ...valid, unknown_field: "whatever" });
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty("unknown_field");
  });
});

describe("boardCommentWire", () => {
  it("round-trips everything the parser reads", () => {
    const content = {
      boardId: "b1",
      nodeId: "n1",
      body: "here specifically",
      point: { x: 12, y: 34 },
      parentId: "$root",
    };
    expect(parseBoardCommentContent(boardCommentWire(content))).toEqual(content);
  });

  it("writes an m.thread relation beside the parent it reads", () => {
    const wire = boardCommentWire({
      boardId: "b1",
      nodeId: "n1",
      body: "answer",
      parentId: "$root",
    });
    // For OTHER Matrix clients, so a board discussion renders as a thread there
    // too. This app reads `parent_id`, so a spoofed relation cannot reparent a
    // reply here.
    expect(wire["m.relates_to"]).toEqual({ rel_type: "m.thread", event_id: "$root" });
    expect(wire.parent_id).toBe("$root");
  });

  it("writes no relation for a root comment", () => {
    const wire = boardCommentWire({ boardId: "b1", nodeId: "n1", body: "question" });
    expect(wire).not.toHaveProperty("m.relates_to");
    expect(wire).not.toHaveProperty("parent_id");
  });
});

/**
 * Mirrors `accepts_only_timestamps_the_comment_order_is_total_over` in
 * `src-tauri/src/commands/boards.rs`. Both platforms must draw this boundary in
 * the same place, or the same Matrix event orders differently on each.
 */
describe("isValidCommentTimestamp", () => {
  it("accepts a real homeserver timestamp", () => {
    expect(isValidCommentTimestamp(0)).toBe(true);
    expect(isValidCommentTimestamp(1_760_000_000_000)).toBe(true);
    expect(isValidCommentTimestamp(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it("refuses what the comment order cannot compare", () => {
    // `origin_server_ts` is another client's JSON number, and the order every
    // consumer marks positions in is built on it.
    expect(isValidCommentTimestamp(Number.NaN)).toBe(false);
    expect(isValidCommentTimestamp(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidCommentTimestamp(1.5)).toBe(false);
    // Distinct numbers whose difference rounds to zero: a comparator built on
    // subtraction calls them equal, so neither sorts before the other.
    expect(isValidCommentTimestamp(Number.MAX_SAFE_INTEGER + 2)).toBe(false);
    // Before the epoch, so it sorts ahead of the room's whole history.
    expect(isValidCommentTimestamp(-1)).toBe(false);
    expect(isValidCommentTimestamp("1760000000000")).toBe(false);
  });
});
