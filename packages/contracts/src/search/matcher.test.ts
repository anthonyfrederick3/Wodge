import { describe, it, expect } from "vitest";
import { parseSearchQuery } from "./query-parser";
import {
  isEmptyQuery,
  matchesFilters,
  matchesText,
  roomMatchesRef,
  searchNeedle,
  type SearchCandidate,
} from "./matcher";

function candidate(over: Partial<SearchCandidate> = {}): SearchCandidate {
  return { senderId: "@alice:hs", ts: 1_000, body: "hello world", msgType: "m.text", ...over };
}

describe("isEmptyQuery", () => {
  it("is true for a query with no text and no filters", () => {
    expect(isEmptyQuery(parseSearchQuery("   "))).toBe(true);
    expect(isEmptyQuery(parseSearchQuery("from:"))).toBe(true);
  });

  it("is false when there is text or any filter", () => {
    expect(isEmptyQuery(parseSearchQuery("hello"))).toBe(false);
    expect(isEmptyQuery(parseSearchQuery("from:@a:hs"))).toBe(false);
    expect(isEmptyQuery(parseSearchQuery("after:2026-01-01"))).toBe(false);
  });
});

describe("searchNeedle", () => {
  it("joins free text and phrases, dropping operators", () => {
    expect(searchNeedle(parseSearchQuery('from:@a:hs deploy "rolled back" notes'))).toBe(
      "deploy notes rolled back",
    );
  });
});

describe("roomMatchesRef", () => {
  const ref = { id: "!ops:hs", name: "Ops", alias: "#ops:hs" };

  it("matches on id, name, or alias (exact, case-insensitive)", () => {
    expect(roomMatchesRef(ref, "!ops:hs")).toBe(true);
    expect(roomMatchesRef(ref, "ops")).toBe(true);
    expect(roomMatchesRef(ref, "OPS")).toBe(true);
    expect(roomMatchesRef(ref, "#ops:hs")).toBe(true);
  });

  it("does not partial-match (in:ops must not hit ops-planning)", () => {
    expect(roomMatchesRef({ id: "!x:hs", name: "ops-planning" }, "ops")).toBe(false);
  });

  it("tolerates a missing alias", () => {
    expect(roomMatchesRef({ id: "!x:hs", name: "HR" }, "hr")).toBe(true);
    expect(roomMatchesRef({ id: "!x:hs", name: "HR" }, "nope")).toBe(false);
  });
});

describe("matchesText", () => {
  it("requires every term and phrase (AND, case-insensitive)", () => {
    const ast = parseSearchQuery('Deploy "rolled back"');
    expect(matchesText("we deploy after it rolled back", ast)).toBe(true);
    expect(matchesText("we deploy now", ast)).toBe(false); // missing the phrase
  });

  it("matches any body when there is no free text", () => {
    expect(matchesText("anything", parseSearchQuery("from:@a:hs"))).toBe(true);
  });
});

describe("matchesFilters", () => {
  it("from: matches full id or bare localpart, OR across repeats", () => {
    expect(matchesFilters(candidate(), parseSearchQuery("from:@alice:hs"))).toBe(true);
    expect(matchesFilters(candidate(), parseSearchQuery("from:alice"))).toBe(true);
    expect(matchesFilters(candidate(), parseSearchQuery("from:bob"))).toBe(false);
    expect(matchesFilters(candidate(), parseSearchQuery("from:bob from:alice"))).toBe(true);
  });

  it("after: is inclusive, before: is exclusive", () => {
    const c = candidate({ ts: Date.parse("2026-05-20T12:00:00Z") });
    expect(matchesFilters(c, parseSearchQuery("after:2026-05-20"))).toBe(true);
    expect(matchesFilters(c, parseSearchQuery("after:2026-05-21"))).toBe(false);
    expect(matchesFilters(c, parseSearchQuery("before:2026-05-21"))).toBe(true);
    // before its own day's midnight → excluded.
    const midnight = candidate({ ts: Date.parse("2026-05-20T00:00:00Z") });
    expect(matchesFilters(midnight, parseSearchQuery("before:2026-05-20"))).toBe(false);
  });

  it("type: maps short names to msgtypes (OR across repeats)", () => {
    expect(matchesFilters(candidate({ msgType: "m.image" }), parseSearchQuery("type:image"))).toBe(
      true,
    );
    expect(matchesFilters(candidate({ msgType: "m.text" }), parseSearchQuery("type:image"))).toBe(
      false,
    );
    expect(
      matchesFilters(candidate({ msgType: "m.file" }), parseSearchQuery("type:image type:file")),
    ).toBe(true);
  });

  it("has:link matches a URL in the body; has:file/image match msgtype", () => {
    expect(
      matchesFilters(candidate({ body: "see https://x.io/y" }), parseSearchQuery("has:link")),
    ).toBe(true);
    expect(matchesFilters(candidate({ body: "no link here" }), parseSearchQuery("has:link"))).toBe(
      false,
    );
    expect(matchesFilters(candidate({ msgType: "m.file" }), parseSearchQuery("has:file"))).toBe(
      true,
    );
  });

  it("has: repeats are AND", () => {
    const fileWithLink = candidate({ msgType: "m.file", body: "doc https://x.io/a" });
    expect(matchesFilters(fileWithLink, parseSearchQuery("has:file has:link"))).toBe(true);
    expect(
      matchesFilters(candidate({ msgType: "m.file" }), parseSearchQuery("has:file has:link")),
    ).toBe(false);
  });

  it("combines different operators with AND", () => {
    const c = candidate({ senderId: "@alice:hs", ts: Date.parse("2026-05-20T00:00:00Z") });
    expect(matchesFilters(c, parseSearchQuery("from:alice after:2026-05-01"))).toBe(true);
    expect(matchesFilters(c, parseSearchQuery("from:alice after:2026-06-01"))).toBe(false);
  });
});
