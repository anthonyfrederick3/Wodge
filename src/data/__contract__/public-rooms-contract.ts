import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/**
 * Harness for the public-rooms contract. `seedDirectory` plants the directory
 * entries `searchPublicRooms` searches over (name/alias/topic).
 */
export interface PublicRoomsHarness {
  layer: MatrixDataLayer;
  seedDirectory: (rooms: { id: string; name: string; topic?: string }[]) => void;
}

/**
 * Reusable public-room directory contract. Both layers must list the directory
 * for an empty term and narrow to matching rooms for a search term.
 */
export function describePublicRoomsContract(
  name: string,
  makeHarness: () => PublicRoomsHarness,
): void {
  describe(`${name} — public rooms contract`, () => {
    it("returns all directory entries for an empty term", async () => {
      const { layer, seedDirectory } = makeHarness();
      seedDirectory([
        { id: "!a:agency.gov", name: "Random" },
        { id: "!b:agency.gov", name: "Engineering" },
      ]);
      const page = await layer.searchPublicRooms("", null, 50);
      expect(page.items.map((r) => r.id).sort()).toEqual(["!a:agency.gov", "!b:agency.gov"]);
    });

    it("narrows to rooms matching the search term", async () => {
      const { layer, seedDirectory } = makeHarness();
      seedDirectory([
        { id: "!a:agency.gov", name: "Random" },
        { id: "!b:agency.gov", name: "Engineering" },
      ]);
      const page = await layer.searchPublicRooms("random", null, 50);
      expect(page.items.map((r) => r.id)).toEqual(["!a:agency.gov"]);
    });
  });
}
