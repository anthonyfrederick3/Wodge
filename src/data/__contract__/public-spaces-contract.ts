import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/**
 * Harness for the public-spaces contract. `seedDirectory` plants the space
 * directory entries `searchPublicSpaces` searches over.
 */
export interface PublicSpacesHarness {
  layer: MatrixDataLayer;
  seedDirectory: (spaces: { id: string; name: string; topic?: string }[]) => void;
}

/**
 * Reusable public-space directory contract. Both layers must list the space
 * directory for an empty term and narrow to matching spaces for a search term.
 */
export function describePublicSpacesContract(
  name: string,
  makeHarness: () => PublicSpacesHarness,
): void {
  describe(`${name} — public spaces contract`, () => {
    it("returns all space directory entries for an empty term", async () => {
      const { layer, seedDirectory } = makeHarness();
      seedDirectory([
        { id: "!a:agency.gov", name: "Field Office" },
        { id: "!b:agency.gov", name: "HQ" },
      ]);
      const page = await layer.searchPublicSpaces("", null, 50);
      expect(page.items.map((r) => r.id).sort()).toEqual(["!a:agency.gov", "!b:agency.gov"]);
    });

    it("narrows to spaces matching the search term", async () => {
      const { layer, seedDirectory } = makeHarness();
      seedDirectory([
        { id: "!a:agency.gov", name: "Field Office" },
        { id: "!b:agency.gov", name: "HQ" },
      ]);
      const page = await layer.searchPublicSpaces("field", null, 50);
      expect(page.items.map((r) => r.id)).toEqual(["!a:agency.gov"]);
    });
  });
}
