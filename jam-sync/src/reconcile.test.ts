import { readFileSync } from "node:fs";
import { reconcile, type SceneElement } from "./reconcile.js";

/**
 * The client's vectors, run against the relay's implementation.
 *
 * The two implementations are separate code in separate packages; this file is the
 * only thing holding them to the same rules. A rule change that lands on one side
 * fails here loudly — which is the entire alternative to the failure mode where
 * every round trip through the relay shifts the board a little, silently.
 */

interface Case {
  readonly name: string;
  readonly why: string;
  readonly local: SceneElement[];
  readonly incoming: SceneElement[];
  readonly expected: SceneElement[];
}

/**
 * THROWS if the file cannot be read or is empty. A loader that returned zero cases
 * would turn this suite into a test of nothing — a failure mode this codebase has
 * shipped before, and one that looks exactly like success.
 */
const vectors = (): readonly Case[] => {
  const raw = readFileSync(new URL("../../vectors/reconcile.json", import.meta.url), "utf8");
  const cases = JSON.parse(raw) as Case[];
  if (cases.length === 0) throw new Error("reconcile vectors are empty");
  return cases;
};

const byId = (elements: readonly SceneElement[]): Map<string, SceneElement> =>
  new Map(elements.map((element) => [element.id, element]));

describe("the relay's reconcile, against the shared vectors", () => {
  const cases = vectors();

  // The COUNT, and the same count the client asserts. A vector added on one side
  // without the other fails one of the two suites immediately.
  it("runs every vector", () => {
    expect(cases.length).toBe(15);
  });

  it.each(cases)("$name", ({ local, incoming, expected }) => {
    expect(reconcile(local, incoming)).toEqual(expected);
  });

  it.each(cases)("$name is idempotent", ({ local, incoming }) => {
    const once = reconcile(local, incoming);
    expect(reconcile(once, incoming)).toEqual(once);
    // A reconnect replays the whole scene; it must change nothing.
    expect(reconcile(once, once)).toEqual(once);
  });

  it.each(cases)("$name picks the same winners in either order", ({ local, incoming }) => {
    // Per ELEMENT, not per array: array order is z-order, and an implementation made
    // to satisfy array equality would sort the scene and restack the board.
    expect(byId(reconcile(local, incoming))).toEqual(byId(reconcile(incoming, local)));
  });

  it.each(cases)("$name keeps whole elements, never blends two", ({ local, incoming }) => {
    const candidates = [...local, ...incoming];
    for (const survivor of reconcile(local, incoming)) {
      expect(candidates).toContainEqual(survivor);
    }
  });
});
