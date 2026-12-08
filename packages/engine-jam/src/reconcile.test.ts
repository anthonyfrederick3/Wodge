// @vitest-environment node
import { readFileSync } from "node:fs";
import type { JamElement } from "./document.ts";
import { orderElements, reconcile, selectWinners, winner } from "./reconcile.ts";

/**
 * The merge rules, read rather than restated.
 *
 * The vectors are a shared file so the relay can be held to the same rules from its
 * own side: two implementations that agree in prose and differ in code produce boards
 * that drift, and the drift is silent.
 */

interface Case {
  readonly name: string;
  readonly why: string;
  readonly local: JamElement[];
  readonly incoming: JamElement[];
  readonly expected: JamElement[];
}

/**
 * THROWS if the file cannot be read or is empty.
 *
 * A loader that returned zero cases would turn this suite into a test of nothing —
 * a failure mode this codebase has shipped before, and one that looks exactly like
 * success.
 */
const vectors = (): readonly Case[] => {
  // `import.meta.url`, not `__dirname`: this package is ESM, so `__dirname` is
  // undefined and the suite would fail before reading a vector.
  //
  // And the node environment above, not the repo's jsdom default: under jsdom
  // `import.meta.url` is an `http:` URL and `readFileSync` refuses it. Merging a
  // scene touches no DOM, so the environment costs nothing here — but the failure
  // is at collection time and reads as "no tests", which is indistinguishable from
  // a suite that ran and found nothing to do.
  const raw = readFileSync(new URL("../../../vectors/reconcile.json", import.meta.url), "utf8");
  const cases = JSON.parse(raw) as Case[];
  if (cases.length === 0) throw new Error("reconcile vectors are empty");
  return cases;
};

const byId = (elements: readonly JamElement[]): Map<string, JamElement> =>
  new Map(elements.map((element) => [element.id, element]));

describe("reconcile", () => {
  const cases = vectors();

  // The COUNT, asserted. A truncated or partially-parsed file otherwise passes by
  // running fewer cases than it contains.
  it("runs every vector", () => {
    expect(cases.length).toBe(15);
  });

  it("gives every vector a reason", () => {
    // The file is the shared artifact. A case whose name is its only explanation
    // cannot be re-derived by whoever implements the other side.
    for (const testCase of cases) {
      expect(testCase.why.length).toBeGreaterThan(40);
    }
  });

  it.each(cases)("$name", ({ local, incoming, expected }) => {
    expect(reconcile(local, incoming)).toEqual(expected);
  });

  // The properties, which a single call cannot show. A runner that only ever
  // evaluated `reconcile(local, incoming)` would pass vectors named "idempotent" and
  // "order-independent" against an implementation that is neither — the names would
  // be the only thing asserting them.
  it.each(cases)("$name is idempotent", ({ local, incoming }) => {
    const once = reconcile(local, incoming);
    expect(reconcile(once, incoming)).toEqual(once);
    // And against itself: a reconnect that replays the whole scene must change
    // nothing.
    expect(reconcile(once, once)).toEqual(once);
  });

  it.each(cases)("$name picks the same winners in either order", ({ local, incoming }) => {
    // Per ELEMENT, not per array. Two disjoint sets merge to `[a, b]` one way and
    // `[b, a]` the other, and both are correct: array position is z-order, so an
    // implementation made to satisfy array equality would sort the scene and
    // silently restack everything on it.
    expect(byId(reconcile(local, incoming))).toEqual(byId(reconcile(incoming, local)));
  });

  it.each(cases)("$name keeps whole elements, never blends two", ({ local, incoming }) => {
    // Every surviving element must be one of the inputs, field for field. A merge
    // that took the newer geometry and the newer text from different copies would
    // produce an element neither client holds — and it would do it most often during
    // the simultaneous editing this mechanism exists to support.
    const candidates = [...local, ...incoming];
    for (const survivor of reconcile(local, incoming)) {
      expect(candidates).toContainEqual(survivor);
    }
  });
});

describe("which copy of an element survives", () => {
  const el = (over: Partial<JamElement> & { id: string }): JamElement => ({
    type: "rectangle",
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    version: 1,
    versionNonce: 100,
    index: "a1",
    ...over,
  });

  it("keeps a tombstone through repeated round trips", () => {
    // A peer that has not seen the delete keeps sending the live element back. It
    // must lose every time, or two clients oscillate, each correcting the other.
    const deleted = el({ id: "a", version: 2, isDeleted: true });
    const live = el({ id: "a", version: 1 });
    let scene: readonly JamElement[] = [deleted];
    for (let round = 0; round < 5; round += 1) {
      scene = reconcile(scene, [live]);
      expect(scene).toEqual([deleted]);
    }
  });

  it("lets a later edit revive a deleted element", () => {
    // A tombstone is not permanent — it is an element with a flag, and a later change
    // outranks it. Undo depends on this.
    const [revived] = reconcile(
      [el({ id: "a", version: 2, isDeleted: true })],
      [el({ id: "a", version: 3 })],
    );
    expect(revived?.isDeleted).toBeUndefined();
    expect(revived?.version).toBe(3);
  });

  it("does not let an older live copy revive a deletion", () => {
    const [survivor] = reconcile(
      [el({ id: "a", version: 5, isDeleted: true })],
      [el({ id: "a", version: 4 })],
    );
    expect(survivor?.isDeleted).toBe(true);
  });

  it("breaks an equal-version tie by the lower nonce, from both sides", () => {
    const low = el({ id: "a", version: 2, versionNonce: 1 });
    const high = el({ id: "a", version: 2, versionNonce: 2 });
    expect(winner(low, high)).toBe(low);
    expect(winner(high, low)).toBe(low);
  });

  it("is stable when both copies are the same change", () => {
    const a = el({ id: "a" });
    const b = el({ id: "a" });
    expect(winner(a, b)).toBe(a);
    expect(winner(b, a)).toBe(b);
  });

  it("has no opinion about order", () => {
    // A Map, not an array: an ordered result would invite a caller to trust an order
    // this step never reasoned about.
    const winners = selectWinners([el({ id: "a", index: "a9" })], [el({ id: "b", index: "a1" })]);
    expect(winners).toBeInstanceOf(Map);
    expect([...winners.keys()].sort()).toEqual(["a", "b"]);
  });
});

describe("what order the survivors sit in", () => {
  const at = (id: string, index: string | null): JamElement => ({
    id,
    type: "rectangle",
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    index,
  });

  it("orders by fractional index, not by id", () => {
    // The trap this whole separation exists for: sorting by id converges perfectly
    // and restacks the board. Here the ids run backwards against the indices, so an
    // id sort is visible.
    expect(orderElements([at("z", "a1"), at("a", "a2"), at("m", "a3")]).map((e) => e.id)).toEqual([
      "z",
      "a",
      "m",
    ]);
  });

  it("does not reorder elements that are already in index order", () => {
    const scene = [at("first", "a1"), at("second", "a2"), at("third", "a3")];
    expect(orderElements(scene)).toEqual(scene);
  });

  it("puts unplaced elements last, in the order they were seen", () => {
    // An element with no index has not been placed in a scene. Inventing a position
    // for it is how a merge quietly restacks a board.
    expect(
      orderElements([at("new", null), at("placed", "a2"), at("newer", null)]).map((e) => e.id),
    ).toEqual(["placed", "new", "newer"]);
  });

  it("breaks a duplicate index by id, so both clients agree", () => {
    // Only here, where the document has already failed to say which comes first.
    expect(orderElements([at("b", "a1"), at("a", "a1")]).map((e) => e.id)).toEqual(["a", "b"]);
    expect(orderElements([at("a", "a1"), at("b", "a1")]).map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("is the same from either side", () => {
    const left = [at("a", "a1"), at("b", "a3")];
    const right = [at("c", "a2")];
    expect(reconcile(left, right).map((e) => e.id)).toEqual(
      reconcile(right, left).map((e) => e.id),
    );
  });
});
