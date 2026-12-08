import type { JamElement } from "./document.ts";
import { createNonces, exportExcalidraw, importExcalidraw } from "./io.ts";

/**
 * `.excalidraw` files, in and out.
 *
 * A file is the one input that arrives with NO peer on the other end: written by any
 * Excalidraw version, possibly hand-edited, possibly truncated by the disk it came
 * from. These cases pin what the importer refuses outright, what it drops element by
 * element, and what it carries through untouched — and that the identity it mints on
 * the way in can never be the identity another client minted from the same file.
 */

/** The plan's shared fixture: one rectangle, versioned, in a well-formed file. */
const VALID = JSON.stringify({
  type: "excalidraw",
  version: 2,
  source: "https://excalidraw.com",
  elements: [
    { id: "a", type: "rectangle", x: 0, y: 0, width: 5, height: 5, version: 1, versionNonce: 1 },
  ],
  appState: {},
});

/** A well-formed file around arbitrary element payloads. */
const file = (elements: readonly unknown[]): string =>
  JSON.stringify({ type: "excalidraw", version: 2, source: "test", elements, appState: {} });

const rect = (over: Record<string, unknown>): Record<string, unknown> => ({
  id: "a",
  type: "rectangle",
  x: 0,
  y: 0,
  width: 5,
  height: 5,
  version: 1,
  versionNonce: 1,
  ...over,
});

/**
 * A generator with KNOWN output — the injection point the spec demands.
 *
 * Determinism lives here, in the test, never in the production generator: a
 * production counter chosen to make a test readable is a counter every browser
 * context shares, which recreates the very collision the nonces exist to avoid.
 * Exhaustion throws rather than repeating, so a test cannot silently assert two
 * elements got "fresh" nonces that were the same recycled value.
 */
const sequence = (...values: readonly number[]): (() => number) => {
  let at = 0;
  return () => {
    const value = values[at];
    at += 1;
    if (value === undefined) throw new Error("nonce sequence exhausted");
    return value;
  };
};

describe("importing a .excalidraw file", () => {
  it("imports elements from a valid file", () => {
    expect(importExcalidraw(VALID).map((e) => e.id)).toEqual(["a"]);
  });

  it("rejects a file of the wrong type", () => {
    expect(() =>
      importExcalidraw(JSON.stringify({ type: "not-excalidraw", elements: [] })),
    ).toThrow(/not an excalidraw file/i);
    // Valid JSON that is no kind of file at all: an array, a bare string. Parsing
    // succeeds for both, so the refusal has to come from the shape check — an
    // importer that only caught parse errors would crash on `.elements` instead.
    expect(() => importExcalidraw("[]")).toThrow(/not an excalidraw file/i);
    expect(() => importExcalidraw('"excalidraw"')).toThrow(/not an excalidraw file/i);
  });

  it("rejects malformed json", () => {
    expect(() => importExcalidraw("{{{")).toThrow(/could not be read/i);
  });

  it("rejects a file with no elements array", () => {
    // A file typed `excalidraw` with its elements missing is a truncated or
    // hand-edited file, not an empty board. Importing `[]` from it would look
    // exactly like success while losing everything the file was supposed to hold.
    expect(() => importExcalidraw(JSON.stringify({ type: "excalidraw", version: 2 }))).toThrow(
      /no elements array/i,
    );
    expect(() =>
      importExcalidraw(JSON.stringify({ type: "excalidraw", version: 2, elements: "nope" })),
    ).toThrow(/no elements array/i);
  });

  it("imports an empty board", () => {
    expect(importExcalidraw(file([]))).toEqual([]);
  });

  it("carries fields it does not understand", () => {
    // The classic import bug: rebuilding elements from the fields the engine names
    // would strip every stroke colour, font, point list and seed the user drew with
    // — and the file would LOOK imported, because id and geometry survive.
    const [element] = importExcalidraw(
      file([
        rect({
          strokeColor: "#e64980",
          seed: 42,
          points: [
            [0, 0],
            [3, 4],
          ],
          index: "a2",
          version: 7,
        }),
      ]),
      { nonces: sequence(11) },
    );
    expect(element?.strokeColor).toBe("#e64980");
    expect(element?.seed).toBe(42);
    expect(element?.points).toEqual([
      [0, 0],
      [3, 4],
    ]);
    // `version` and `index` are what reconciliation and z-order run on. An import
    // that reset them would make every imported element lose to any peer's copy.
    expect(element?.version).toBe(7);
    expect(element?.index).toBe("a2");
    // The nonce alone is minted here — the file's value must never survive.
    expect(element?.versionNonce).toBe(11);
  });

  it("drops entries that cannot be elements, without dropping the file", () => {
    // A hand-edited file with a stray null or a bare string in `elements`. Refusing
    // the whole file over one entry loses everything else in it; passing the entry
    // through crashes whoever reads `.id` off it later. Dropping is the same rule
    // the socket path applies to an element with no id.
    const imported = importExcalidraw(file([null, "junk", 7, [], { type: "rectangle" }, rect({})]));
    expect(imported.map((e) => e.id)).toEqual(["a"]);
  });

  it("drops tombstones instead of importing a deletion", () => {
    // Peer sync carries tombstones because a peer may hold a live copy the flag has
    // to defeat. A FILE lands in boards that never held the element: there, a
    // tombstone is not content but an instruction — it deletes whatever live element
    // on the target board happens to share its id, and where nothing does, it squats
    // the id so the real element can never win a merge. "Import a file" must add to
    // a board, never delete from it.
    const imported = importExcalidraw(
      file([rect({ id: "gone", isDeleted: true }), rect({ id: "here" })]),
    );
    expect(imported.map((e) => e.id)).toEqual(["here"]);
  });

  it("resolves two copies of one id by their own versions, in the first copy's place", () => {
    // Two entries claiming one id are two copies of one element, and duplicates
    // cannot be let through: a comment would have two anchors, and the first merge
    // would keep whichever copy a Map happened to iterate last — decided by array
    // position instead of by the versions the file itself carries.
    const imported = importExcalidraw(
      file([
        rect({ id: "a", version: 1, strokeColor: "red" }),
        rect({ id: "b" }),
        rect({ id: "a", version: 2, strokeColor: "blue" }),
      ]),
    );
    expect(imported.map((e) => e.id)).toEqual(["a", "b"]);
    expect(imported[0]?.strokeColor).toBe("blue");

    // And from the other order, so the survivor is decided by version, not by
    // whichever copy the loop saw last.
    const reversed = importExcalidraw(
      file([
        rect({ id: "a", version: 2, strokeColor: "blue" }),
        rect({ id: "a", version: 1, strokeColor: "red" }),
      ]),
    );
    expect(reversed.map((e) => e.id)).toEqual(["a"]);
    expect(reversed[0]?.strokeColor).toBe("blue");
  });

  it("imports nothing for an element whose own file tombstones it", () => {
    // A live copy at version 1 and a tombstone at version 2: the file's last word on
    // this element is that it was deleted. Filtering tombstones BEFORE resolving
    // duplicates would import the stale live copy — undeleting by import.
    const imported = importExcalidraw(
      file([rect({ id: "a", version: 1 }), rect({ id: "a", version: 2, isDeleted: true })]),
    );
    expect(imported).toEqual([]);
  });

  it("takes every nonce from the injected generator, in order", () => {
    const imported = importExcalidraw(file([rect({ id: "a" }), rect({ id: "b" })]), {
      nonces: sequence(11, 22),
    });
    expect(imported.map((e) => e.versionNonce)).toEqual([11, 22]);
  });

  it("assigns fresh version nonces on import so merges do not collide", () => {
    // Importing one file twice into one board with the file's own nonces would give
    // both copies identical `version`/`versionNonce` pairs — making reconciliation
    // ties non-deterministic exactly when the tie-break rule is needed.
    const first = importExcalidraw(VALID);
    const second = importExcalidraw(VALID);
    expect(first[0]?.versionNonce).not.toBe(second[0]?.versionNonce);
  });

  it("does not collide with another client importing the same file", () => {
    // Two INDEPENDENT generators, as two browser contexts have. Calling one
    // generator twice tests a sequence, not two clients — and a shared counter
    // passes that while failing this.
    const a = importExcalidraw(VALID, { nonces: createNonces() });
    const b = importExcalidraw(VALID, { nonces: createNonces() });
    expect(a[0]?.versionNonce).not.toBe(b[0]?.versionNonce);
  });
});

describe("exporting a .excalidraw file", () => {
  it("writes a file Excalidraw and this importer both recognise", () => {
    const parsed = JSON.parse(exportExcalidraw(importExcalidraw(VALID))) as Record<string, unknown>;
    expect(parsed.type).toBe("excalidraw");
    // The FORMAT's version, not this app's: readers dispatch on it.
    expect(parsed.version).toBe(2);
    expect(typeof parsed.source).toBe("string");
    expect(parsed.source).not.toBe("");
    expect(parsed.appState).toEqual({});
    expect(Array.isArray(parsed.elements)).toBe(true);
  });

  it("exports elements whole, opaque fields included", () => {
    const els = importExcalidraw(file([rect({ strokeColor: "#e64980", seed: 42 })]), {
      nonces: sequence(11),
    });
    const parsed = JSON.parse(exportExcalidraw(els)) as { elements?: unknown };
    expect(parsed.elements).toEqual(els);
  });

  it("leaves tombstones out of the file", () => {
    // Excalidraw's own export does the same. A file is a snapshot of what the board
    // shows, shared into boards that never held the element — where a deletion flag
    // is a delete instruction aimed at whatever shares its id.
    const live: JamElement = { id: "here", type: "rectangle", x: 0, y: 0, width: 1, height: 1 };
    const dead: JamElement = {
      id: "gone",
      type: "rectangle",
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      isDeleted: true,
    };
    const parsed = JSON.parse(exportExcalidraw([live, dead])) as {
      elements?: readonly { id?: unknown }[];
    };
    expect(parsed.elements?.map((e) => e.id)).toEqual(["here"]);
  });

  it("round-trips through export and import", () => {
    const els = importExcalidraw(VALID);
    // Identity fields are REGENERATED on import (cross-client uniqueness), so an
    // exact round trip can never hold. Compare everything else, and assert the
    // nonce changed rather than ignoring it.
    const stripIdentity = (list: readonly JamElement[]) =>
      list.map(({ versionNonce: _nonce, ...rest }) => rest);
    const reimported = importExcalidraw(exportExcalidraw(els), { nonces: createNonces() });
    expect(stripIdentity(reimported)).toEqual(stripIdentity(els));
    expect(reimported[0]?.versionNonce).not.toBe(els[0]?.versionNonce);
  });
});

describe("createNonces", () => {
  it("stays inside the 31-bit range Excalidraw's own nonces use", () => {
    // Ties break toward the LOWER nonce, so a generator drawing from a wider range
    // than the app's own 31-bit one would make imported elements systematically lose
    // ties to app-edited copies — a bias no single draw reveals. 64 draws make a
    // 32-bit generator fail this with near certainty (top bit set at least once).
    const nonces = createNonces();
    for (let draw = 0; draw < 64; draw += 1) {
      const value = nonces();
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(2 ** 31);
    }
  });
});
