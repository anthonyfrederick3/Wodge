import { boardIdFor, scopeOf } from "./index.js";

/**
 * The grammar, from both ends.
 *
 * The scope half of a board id selects the room whose access control applies, so
 * a parse that returns the wrong one grades a board against the wrong room. That
 * makes constructor/parser agreement the property under test here, not merely
 * round-tripping the happy case.
 */

describe("board identity", () => {
  it("round-trips a scope through an id", () => {
    expect(scopeOf(boardIdFor("!room:agency.gov", "abc"))).toBe("!room:agency.gov");
  });

  it("refuses to build an id whose parts would break the grammar", () => {
    // A separator inside either half makes the id parse back to a DIFFERENT
    // scope — `!r:s|a|b` reads as `!r:s|a` — so the board would be graded
    // against a room it does not belong to, or be unopenable if no such room
    // exists. Refused where it is created, because nothing downstream can tell
    // a mangled id from a legitimate one.
    expect(() => boardIdFor("!r:agency.gov", "a|b")).toThrow();
    expect(() => boardIdFor("!weird|name:agency.gov", "abc")).toThrow();
    expect(() => boardIdFor("!r:agency.gov", "")).toThrow();
    expect(() => boardIdFor("", "abc")).toThrow();
  });

  it("refuses an id that does not round-trip", () => {
    expect(scopeOf("no-separator")).toBeNull();
    // Empty scope: would authorise against no room at all.
    expect(scopeOf("|abc")).toBeNull();
    // Empty unique: names a scope but no board within it.
    expect(scopeOf("!r:agency.gov|")).toBeNull();
    // Ambiguous: cannot have come from `boardIdFor`, and picking a boundary is
    // picking which room governs the board.
    expect(scopeOf("!r:agency.gov|a|b")).toBeNull();
    expect(scopeOf("")).toBeNull();
  });

  it("accepts every id the constructor can produce", () => {
    // The two halves must agree exactly. A parser stricter than the builder
    // rejects live boards; one looser than it accepts ids the builder would
    // never make, which is where a wrong-but-plausible scope comes from.
    for (const unique of ["abc", "a-b_c", "0", "AZ09", "3"]) {
      const id = boardIdFor("!room:agency.gov", unique);
      expect(scopeOf(id)).toBe("!room:agency.gov");
    }
  });
});
