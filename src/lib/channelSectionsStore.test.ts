import { describe, it, expect } from "vitest";
import { decodeStore, applyMutation } from "./channelSectionsStore";
import { createCategory, renameCategory } from "./channelSections";

describe("decodeStore", () => {
  it("returns an empty store for null / malformed input, not readonly", () => {
    for (const bad of [null, undefined, 42, "x", { categories: "nope" }]) {
      const d = decodeStore(bad);
      expect(d.store.categories).toEqual([]);
      expect(d.readOnly).toBe(false);
    }
  });
  it("marks readOnly when stored version is newer than known", () => {
    expect(decodeStore({ version: 2, categories: [], assignments: {} }).readOnly).toBe(true);
  });
  it("captures unknown top-level keys", () => {
    const d = decodeStore({ version: 1, categories: [], assignments: {}, future: { x: 1 } });
    expect(d.unknown).toEqual({ future: { x: 1 } });
  });
});

describe("applyMutation", () => {
  // NOTE: `content` is Record<string, unknown> — index into it directly (content.future);
  // do NOT use `as any` (repo lints @typescript-eslint/no-explicit-any as an error).
  it("preserves unknown TOP-LEVEL fields through a write", () => {
    const raw = { version: 1, categories: [], assignments: {}, future: 7 };
    const { content, readOnly } = applyMutation(raw, (s) => createCategory(s, "c1", "A"));
    expect(readOnly).toBe(false);
    expect(content.future).toBe(7);
    expect(content.categories).toHaveLength(1);
  });
  it("preserves unknown PER-CATEGORY fields through a write", () => {
    const raw = {
      version: 1,
      categories: [{ id: "c1", name: "A", order: 0, color: "red" }],
      assignments: {},
    };
    const { content } = applyMutation(raw, (s) => renameCategory(s, "c1", "B"));
    expect(content.categories).toEqual([{ id: "c1", name: "B", order: 0, color: "red" }]);
  });
  it("refuses to write (readOnly) when version is newer", () => {
    const { readOnly, content } = applyMutation({ version: 3 }, (s) =>
      createCategory(s, "c1", "A"),
    );
    expect(readOnly).toBe(true);
    expect(content).toEqual({ version: 3 }); // untouched
  });
});
