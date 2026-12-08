import { describe, it, expect } from "vitest";
import { boundedEditDistance, fuzzyMatchesText } from "./fuzzy";
import { parseSearchQuery } from "./query-parser";

describe("boundedEditDistance", () => {
  it("is 0 for identical strings", () => {
    expect(boundedEditDistance("budget", "budget", 2)).toBe(0);
  });

  it("counts single-edit typos", () => {
    expect(boundedEditDistance("buget", "budget", 2)).toBe(1); // insert 'd'
    expect(boundedEditDistance("budgte", "budget", 2)).toBe(2); // transpose → 2 edits
  });

  it("returns max+1 once the distance provably exceeds the budget", () => {
    // Real distance kitten→sitting is 3; capped at max=1 → reports 2 (max+1).
    expect(boundedEditDistance("kitten", "sitting", 1)).toBe(2);
    expect(boundedEditDistance("kitten", "sitting", 3)).toBe(3);
  });

  it("bails early on a length difference larger than the budget", () => {
    expect(boundedEditDistance("a", "abcd", 1)).toBe(2); // |1-4| > 1 → max+1
  });
});

describe("fuzzyMatchesText", () => {
  const body = "the quarterly budget is set";

  it("still matches an exact substring / prefix", () => {
    expect(fuzzyMatchesText(body, parseSearchQuery("budg"))).toBe(true);
    expect(fuzzyMatchesText(body, parseSearchQuery("BUDGET"))).toBe(true);
  });

  it("matches a typo within the edit budget", () => {
    expect(fuzzyMatchesText(body, parseSearchQuery("buget"))).toBe(true); // 1 edit
    expect(fuzzyMatchesText(body, parseSearchQuery("quartery"))).toBe(true); // 1 edit
  });

  it("does not fuzzy-match short terms (avoids cat~car noise)", () => {
    expect(fuzzyMatchesText("the red car", parseSearchQuery("cat"))).toBe(false);
  });

  it("ANDs terms — every term must match (fuzzily)", () => {
    expect(fuzzyMatchesText(body, parseSearchQuery("buget quartery"))).toBe(true);
    expect(fuzzyMatchesText(body, parseSearchQuery("buget zzzzz"))).toBe(false);
  });

  it("keeps quoted phrases exact (no fuzzing)", () => {
    expect(fuzzyMatchesText(body, parseSearchQuery('"budget is"'))).toBe(true);
    expect(fuzzyMatchesText(body, parseSearchQuery('"buget is"'))).toBe(false);
  });
});
