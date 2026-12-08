import { describe, it, expect } from "vitest";
import {
  emptyStore,
  createCategory,
  renameCategory,
  deleteCategory,
  reorderCategories,
  assign,
  unassign,
  groupChannels,
  sortChannels,
  type ChannelLike,
} from "./channelSections";

const base = () => createCategory(emptyStore(), "cat-a", "Team");

describe("channelSections mutations", () => {
  it("createCategory appends with the next order", () => {
    const s = createCategory(base(), "cat-b", "Ops");
    expect(s.categories.map((c) => [c.id, c.order])).toEqual([
      ["cat-a", 0],
      ["cat-b", 1],
    ]);
  });
  it("renameCategory changes only the name", () => {
    expect(renameCategory(base(), "cat-a", "Renamed").categories[0]?.name).toBe("Renamed");
  });
  it("deleteCategory removes it AND unassigns its channels", () => {
    const s = assign(base(), "!r1", "cat-a");
    const after = deleteCategory(s, "cat-a");
    expect(after.categories).toEqual([]);
    expect(after.assignments["!r1"]).toBeUndefined();
  });
  it("assign is single-category (reassign replaces)", () => {
    let s = createCategory(base(), "cat-b", "Ops");
    s = assign(assign(s, "!r1", "cat-a"), "!r1", "cat-b");
    expect(s.assignments["!r1"]).toBe("cat-b");
  });
  it("unassign drops the mapping", () => {
    expect(unassign(assign(base(), "!r1", "cat-a"), "!r1").assignments["!r1"]).toBeUndefined();
  });
  it("reorderCategories renumbers order densely", () => {
    let s = createCategory(base(), "cat-b", "Ops");
    s = reorderCategories(s, ["cat-b", "cat-a"]);
    expect(s.categories.map((c) => [c.id, c.order])).toEqual([
      ["cat-b", 0],
      ["cat-a", 1],
    ]);
  });
  it("groupChannels splits into ordered categories + catch-all", () => {
    const s = assign(base(), "!r1", "cat-a");
    const rooms: ChannelLike[] = [
      { id: "!r1", name: "One", lastActivityTs: 1 },
      { id: "!r2", name: "Two", lastActivityTs: 2 },
    ];
    const g = groupChannels(s, rooms);
    expect(g.categories[0]?.category.id).toBe("cat-a");
    expect(g.categories[0]?.rooms.map((r) => r.id)).toEqual(["!r1"]);
    expect(g.uncategorized.map((r) => r.id)).toEqual(["!r2"]);
  });
  it("sortChannels recent = lastActivityTs desc; alpha = name asc", () => {
    const rooms: ChannelLike[] = [
      { id: "!a", name: "Beta", lastActivityTs: 1 },
      { id: "!b", name: "Alpha", lastActivityTs: 2 },
    ];
    expect(sortChannels(rooms, "recent").map((r) => r.id)).toEqual(["!b", "!a"]);
    expect(sortChannels(rooms, "alpha").map((r) => r.id)).toEqual(["!b", "!a"]);
  });
});
