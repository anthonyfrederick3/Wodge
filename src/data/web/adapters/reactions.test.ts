import { describe, it, expect } from "vitest";
import { aggregateReactions, type CachedReaction } from "./reactions";

const me = "@alice:agency.gov";
const r = (reactionId: string, sender: string, key: string, pending = false): CachedReaction => ({
  reactionId,
  sender,
  key,
  pending,
});

describe("aggregateReactions", () => {
  it("returns bundled counts when no children are loaded (cold load)", () => {
    const out = aggregateReactions([{ key: "👍", count: 3 }], [], new Set(), me);
    expect(out).toEqual([{ emoji: "👍", count: 3, userIds: [], reactedByMe: false }]);
  });

  it("cache wins for covered keys (reflects redaction/removal vs stale bundled)", () => {
    // Bundled snapshot said 3, but locally only one child survives for a covered key.
    const out = aggregateReactions(
      [{ key: "👍", count: 3 }],
      [r("$x", "@bob:agency.gov", "👍")],
      new Set(["👍"]),
      me,
    );
    expect(out).toEqual([
      { emoji: "👍", count: 1, userIds: ["@bob:agency.gov"], reactedByMe: false },
    ]);
  });

  it("counts distinct users and sets reactedByMe", () => {
    const out = aggregateReactions(
      [],
      [r("$a", me, "❤️"), r("$b", "@bob:agency.gov", "❤️"), r("$c", me, "❤️")],
      new Set(["❤️"]),
      me,
    );
    expect(out).toEqual([
      { emoji: "❤️", count: 2, userIds: [me, "@bob:agency.gov"], reactedByMe: true },
    ]);
  });

  it("includes pending echoes", () => {
    const out = aggregateReactions([], [r("$p", me, "🎉", true)], new Set(["🎉"]), me);
    expect(out).toEqual([{ emoji: "🎉", count: 1, userIds: [me], reactedByMe: true }]);
  });

  it("drops keys whose count is zero", () => {
    const out = aggregateReactions([], [], new Set(["👍"]), me);
    expect(out).toEqual([]);
  });

  it("sorts by count descending then first-seen", () => {
    const out = aggregateReactions(
      [],
      [r("$1", "@b:x", "👍"), r("$2", "@c:x", "❤️"), r("$3", "@d:x", "❤️")],
      new Set(["👍", "❤️"]),
      me,
    );
    expect(out.map((x) => x.emoji)).toEqual(["❤️", "👍"]);
  });

  it("breaks count ties by first-seen order", () => {
    // Equal counts (1 each) exercise the tiebreak branch; 👍 was seen first.
    const out = aggregateReactions(
      [],
      [r("$1", "@b:x", "👍"), r("$2", "@c:x", "❤️")],
      new Set(["👍", "❤️"]),
      me,
    );
    expect(out.map((x) => x.emoji)).toEqual(["👍", "❤️"]);
  });

  it("never marks reactedByMe when there is no current user", () => {
    const out = aggregateReactions([], [r("$1", "@b:x", "👍")], new Set(["👍"]), null);
    expect(out).toEqual([{ emoji: "👍", count: 1, userIds: ["@b:x"], reactedByMe: false }]);
  });
});
