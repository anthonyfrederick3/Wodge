import { createBoardCatalog } from "@chat/board-matrix";
import { parseBoardEventContent } from "@chat/contracts/boards/parse";
import { createDesignEngine } from "@chat/engine-design";
import { createPenpotBundleLoader } from "@chat/engine-design/penpot";
import { createJamEngine } from "@chat/engine-jam";

/**
 * Proves the workspace package SPECIFIERS resolve from application code.
 *
 * The package's own tests import `./catalog` relatively, so they would pass with
 * no manifest at all while every real consumer failed on `@chat/board-matrix`.
 * This is the only test that would catch a missing `exports` entry or a skipped
 * `npm install`.
 */
describe("workspace packages", () => {
  it.each([
    ["@chat/board-matrix", createBoardCatalog],
    ["@chat/contracts/boards/parse", parseBoardEventContent],
    // The ROOT entry only. `@chat/engine-jam/excalidraw` is browser-only — it pulls
    // in Excalidraw, which imports a JSON module a Node resolver refuses — and
    // keeping it out of this entry is what stops that reaching `buildIndex`.
    ["@chat/engine-jam", createJamEngine],
    ["@chat/engine-design", createDesignEngine],
    // BOTH entries, unlike jam's. `@chat/engine-design/penpot` names two runtime
    // URLs and imports nothing: the editor bundle is not an npm dependency of
    // this repo, so the loader is safe everywhere the engine is — which is the
    // property that keeps Penpot out of the startup chunk and out of Node.
    ["@chat/engine-design/penpot", createPenpotBundleLoader],
  ])("resolves %s from app-side code", (_name, exported) => {
    expect(typeof exported).toBe("function");
  });
});
