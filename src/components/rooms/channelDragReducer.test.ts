import { describe, it, expect } from "vitest";
import { interpretDragEnd } from "./channelDragReducer";

describe("interpretDragEnd", () => {
  it("row onto a category => assign", () => {
    expect(interpretDragEnd("room:!r1", "cat:c1", ["c1"])).toEqual({
      kind: "assign",
      roomId: "!r1",
      categoryId: "c1",
    });
  });
  it("row onto the catch-all => unassign", () => {
    expect(interpretDragEnd("room:!r1", "cat:__uncategorized__", [])).toEqual({
      kind: "unassign",
      roomId: "!r1",
    });
  });
  it("category header past another => reorderCategories", () => {
    expect(interpretDragEnd("cathdr:c2", "cathdr:c1", ["c1", "c2"])).toEqual({
      kind: "reorderCategories",
      orderedIds: ["c2", "c1"],
    });
  });
  it("no over target => noop", () => {
    expect(interpretDragEnd("room:!r1", null, [])).toEqual({ kind: "noop" });
  });
});
