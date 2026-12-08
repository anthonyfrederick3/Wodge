import { describe, it, expect } from "vitest";
import { searchTerms, splitHighlights } from "./search-highlight";

describe("searchTerms", () => {
  it("returns the plain words of a query", () => {
    expect(searchTerms("hello world")).toEqual(["hello", "world"]);
  });

  it("drops key:value operator tokens", () => {
    expect(searchTerms("from:bob deploy in:ops")).toEqual(["deploy"]);
  });

  it("keeps unknown word:value tokens because the shared matcher treats them as text", () => {
    expect(searchTerms("url:https://example.test deploy")).toEqual([
      "url:https://example.test",
      "deploy",
    ]);
  });

  it("keeps a quoted phrase whole", () => {
    expect(searchTerms('"release notes" draft')).toEqual(["release notes", "draft"]);
  });

  it("de-duplicates case-insensitively", () => {
    expect(searchTerms("Deploy deploy DEPLOY")).toEqual(["Deploy"]);
  });

  it("returns nothing for an operators-only query", () => {
    expect(searchTerms("from:bob in:ops")).toEqual([]);
  });
});

describe("splitHighlights", () => {
  it("returns one unmatched segment when there are no terms", () => {
    expect(splitHighlights("hello", [])).toEqual([{ value: "hello", match: false }]);
  });

  it("marks a single match between unmatched runs", () => {
    expect(splitHighlights("the deploy failed", ["deploy"])).toEqual([
      { value: "the ", match: false },
      { value: "deploy", match: true },
      { value: " failed", match: false },
    ]);
  });

  it("matches case-insensitively but preserves the original casing", () => {
    expect(splitHighlights("Deploy now", ["deploy"])).toEqual([
      { value: "Deploy", match: true },
      { value: " now", match: false },
    ]);
  });

  it("highlights every occurrence of multiple terms", () => {
    expect(splitHighlights("red and blue and red", ["red", "blue"])).toEqual([
      { value: "red", match: true },
      { value: " and ", match: false },
      { value: "blue", match: true },
      { value: " and ", match: false },
      { value: "red", match: true },
    ]);
  });

  it("prefers the longer term on overlap", () => {
    expect(splitHighlights("deployment", ["deploy", "deployment"])).toEqual([
      { value: "deployment", match: true },
    ]);
  });

  it("treats regex metacharacters in a term literally", () => {
    expect(splitHighlights("a.b a×b", ["a.b"])).toEqual([
      { value: "a.b", match: true },
      { value: " a×b", match: false },
    ]);
  });
});
