import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, parse } from "node:path";

/**
 * No engine may be NAMED in code this package shares.
 *
 * The Matrix side of the board ports. It knows about rooms, events and power
 * levels; it must not know what a document is made of. An engine reference here
 * would mean Stage 1's editor cannot be swapped or added to without changing
 * the adapter that talks to the homeserver — which is the coupling the port
 * exists to prevent.
 *
 * Checked HERE rather than from board-kit's own acceptance test. That one can
 * only see board-kit's packages: this one lives in a different repository, and
 * a check that depends on a sibling checkout being present is a check that
 * silently passes wherever it is absent.
 *
 * PROSE is exempt, deliberately. A comment naming an engine does so to say what
 * this layer must not depend on, and vaguer wording would hide the boundary
 * rather than enforce it. A name in an import or an identifier is the
 * dependency; a name in a sentence is the reason there isn't one.
 */

const ENGINES = /excalidraw|penpot|tldraw/i;

const sources = (): string[] => {
  let dir = process.cwd();
  const root = parse(dir).root;
  while (!existsSync(join(dir, "packages", "board-matrix")) && dir !== root) dir = dirname(dir);
  const from = join(dir, "packages", "board-matrix", "src");
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name)) out.push(path);
    }
  };
  walk(from);
  if (out.length === 0) throw new Error("found no board-matrix sources to check");
  // This file itself, which has to spell the names out to look for them. The
  // one exemption, and it is by exact path.
  const checked = out.filter((file) => !file.endsWith("engine-boundary.test.ts"));
  if (checked.length === out.length) {
    throw new Error("the engine-name check no longer excludes itself; it will never fail");
  }
  return checked;
};

/** A line with its comment content removed, so only code remains. */
const codeOnly = (line: string): string =>
  line
    .replace(/\/\/.*$/, "")
    .replace(/^\s*\*.*$/, "")
    .replace(/\/\*.*?\*\//g, "");

describe("board-matrix names no engine in code", () => {
  it("has no engine reference in its sources", () => {
    const offenders: string[] = [];
    for (const file of sources()) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (ENGINES.test(codeOnly(line))) offenders.push(`${file}:${String(index + 1)}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  it("declares no engine dependency", () => {
    let dir = process.cwd();
    const root = parse(dir).root;
    while (!existsSync(join(dir, "packages", "board-matrix")) && dir !== root) dir = dirname(dir);
    const manifest = readFileSync(join(dir, "packages", "board-matrix", "package.json"), "utf8");

    // A dependency is the leak in its most literal form, and the source scan
    // above would miss one that nothing has imported yet.
    expect(ENGINES.test(manifest)).toBe(false);
  });
});
