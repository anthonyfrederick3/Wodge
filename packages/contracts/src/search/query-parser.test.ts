import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { parseSearchQuery } from "./query-parser";

describe("parseSearchQuery", () => {
  it("collects bare words as free text", () => {
    const ast = parseSearchQuery("ops planning notes");
    expect(ast.text).toEqual(["ops", "planning", "notes"]);
    expect(ast.phrases).toEqual([]);
  });

  it("keeps quoted phrases whole (quotes stripped)", () => {
    const ast = parseSearchQuery('deploy "exact phrase here" rollback');
    expect(ast.phrases).toEqual(["exact phrase here"]);
    expect(ast.text).toEqual(["deploy", "rollback"]);
  });

  it("extracts sender / room / space filters", () => {
    const ast = parseSearchQuery('from:@alice:agency.gov in:#ops-planning in-space:"Air Mobility"');
    expect(ast.senders).toEqual(["@alice:agency.gov"]);
    expect(ast.rooms).toEqual(["#ops-planning"]);
    expect(ast.spaces).toEqual(["Air Mobility"]);
    // Operators are consumed, not left in free text.
    expect(ast.text).toEqual([]);
  });

  it("preserves a colon-bearing sender value after the first colon", () => {
    const ast = parseSearchQuery("from:@bob:matrix.example.org");
    expect(ast.senders).toEqual(["@bob:matrix.example.org"]);
  });

  it("lowercases type and has values and accumulates repeats", () => {
    const ast = parseSearchQuery("type:Image has:Link has:file");
    expect(ast.types).toEqual(["image"]);
    expect(ast.has).toEqual(["link", "file"]);
  });

  it("parses before/after dates to UTC-midnight epoch ms", () => {
    const ast = parseSearchQuery("after:2026-05-15 before:2026-06-01");
    expect(ast.after).toBe(Date.parse("2026-05-15T00:00:00Z"));
    expect(ast.before).toBe(Date.parse("2026-06-01T00:00:00Z"));
  });

  it("drops a malformed date rather than throwing", () => {
    const ast = parseSearchQuery("before:nope after:2026-13-99");
    expect(ast.before).toBeUndefined();
    expect(ast.after).toBeUndefined();
  });

  it("drops impossible-but-shaped calendar dates (no silent normalization)", () => {
    // Date.parse would normalize these (2026-02-31 → 2026-03-03); they must drop.
    expect(parseSearchQuery("before:2026-02-31").before).toBeUndefined();
    expect(parseSearchQuery("after:2026-04-31").after).toBeUndefined();
    expect(parseSearchQuery("before:2026-00-10").before).toBeUndefined();
    // A real leap day still parses.
    expect(parseSearchQuery("after:2024-02-29").after).toBe(Date.parse("2024-02-29T00:00:00Z"));
  });

  it("treats an unknown word:value (e.g. a URL) as free text", () => {
    const ast = parseSearchQuery("see https://example.com/path");
    expect(ast.text).toEqual(["see", "https://example.com/path"]);
    expect(ast.rooms).toEqual([]);
  });

  it("accepts operator names case-insensitively", () => {
    const ast = parseSearchQuery("From:@a:hs IN:#room");
    expect(ast.senders).toEqual(["@a:hs"]);
    expect(ast.rooms).toEqual(["#room"]);
  });

  it("ignores empty operator values", () => {
    const ast = parseSearchQuery('from: in:"" deploy');
    expect(ast.senders).toEqual([]);
    expect(ast.rooms).toEqual([]);
    expect(ast.text).toEqual(["deploy"]);
  });

  it("returns all-empty lists for an empty/whitespace query", () => {
    const ast = parseSearchQuery("   ");
    expect(ast).toEqual({
      text: [],
      phrases: [],
      senders: [],
      rooms: [],
      spaces: [],
      types: [],
      has: [],
    });
  });

  // Property: never throws and never emits empty/whitespace-only tokens.
  it("is total and emits no blank tokens for arbitrary input", () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const ast = parseSearchQuery(raw);
        const allValues = [
          ...ast.text,
          ...ast.phrases,
          ...ast.senders,
          ...ast.rooms,
          ...ast.spaces,
          ...ast.types,
          ...ast.has,
        ];
        return allValues.every((v) => v.length > 0 && v.trim() === v);
      }),
    );
  });
});
