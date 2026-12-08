import { describe, it, expect } from "vitest";
import { ReactionCache } from "./reactions";

describe("ReactionCache", () => {
  it("seeds reactions as an incomplete entry and covers their keys", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "$r1", sender: "@b:x", key: "👍", pending: false });
    const e = cache.entry("$t");
    expect(e.complete).toBe(false);
    expect(e.reactions).toHaveLength(1);
    expect(e.coveredKeys.has("👍")).toBe(true);
  });

  it("markComplete makes a missing key covered (count resolves to 0)", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "$r1", sender: "@b:x", key: "👍", pending: false });
    cache.markComplete("$t");
    const e = cache.entry("$t");
    expect(e.complete).toBe(true);
    // A complete entry covers any key for aggregation purposes.
    expect(e.coveredKeys.has("anything")).toBe(true);
  });

  it("removeReaction deletes by id and returns its target", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "$r1", sender: "@b:x", key: "👍", pending: false });
    expect(cache.removeReaction("$r1")).toEqual({ targetId: "$t" });
    expect(cache.entry("$t").reactions).toHaveLength(0);
  });

  it("rekey moves a reaction from local id to canonical id", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "~local", sender: "@a:x", key: "🎉", pending: true });
    cache.rekey("~local", "$canon");
    expect(cache.removeReaction("$canon")).toEqual({ targetId: "$t" });
  });

  it("setPending flips a reaction's pending flag", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "$r1", sender: "@a:x", key: "🎉", pending: true });
    cache.setPending("$r1", false);
    expect(cache.entry("$t").reactions[0]?.pending).toBe(false);
  });

  it("returns an empty entry for unknown targets", () => {
    const cache = new ReactionCache();
    const e = cache.entry("$nope");
    expect(e.reactions).toEqual([]);
    expect(e.complete).toBe(false);
    expect(e.coveredKeys.size).toBe(0);
  });

  it("removeReaction returns null for an unknown reaction id", () => {
    expect(new ReactionCache().removeReaction("$nope")).toBeNull();
  });

  it("rekey is a no-op for an unknown reaction id", () => {
    const cache = new ReactionCache();
    cache.rekey("$nope", "$other");
    expect(cache.removeReaction("$other")).toBeNull();
  });

  it("setPending is a no-op for an unknown reaction id", () => {
    const cache = new ReactionCache();
    expect(() => {
      cache.setPending("$nope", true);
    }).not.toThrow();
  });
});
