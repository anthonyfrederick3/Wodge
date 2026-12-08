import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { at } from "../../test-utils/at";

/**
 * Harness for the spaces contract. `seedSpace` plants one space with the given
 * immediate children (rooms and/or sub-spaces).
 */
export interface SpacesHarness {
  layer: MatrixDataLayer;
  seedSpace: (opts: {
    spaceId: string;
    name: string;
    children: { roomId: string; name: string; suggested?: boolean; isSpace?: boolean }[];
  }) => void;
}

/**
 * Reusable spaces contract. Both layers must surface the user's spaces via
 * `listSpaces` (with a child count) and resolve a space's immediate children via
 * `getSpaceTree` (room vs sub-space kind, suggested flag).
 */
export function describeSpacesContract(name: string, makeHarness: () => SpacesHarness): void {
  describe(`${name} — spaces contract`, () => {
    it("listSpaces returns the user's spaces with a child count", async () => {
      const { layer, seedSpace } = makeHarness();
      seedSpace({
        spaceId: "!eng:agency.gov",
        name: "Engineering",
        children: [
          { roomId: "!general:agency.gov", name: "General" },
          { roomId: "!random:agency.gov", name: "Random" },
        ],
      });

      const spaces = await layer.listSpaces();

      expect(spaces).toHaveLength(1);
      const space = at(spaces, 0);
      expect(space.id).toBe("!eng:agency.gov");
      expect(space.name).toBe("Engineering");
      expect(space.childCount).toBe(2);
    });

    it("getSpaceTree returns the space and its immediate children", async () => {
      const { layer, seedSpace } = makeHarness();
      seedSpace({
        spaceId: "!eng:agency.gov",
        name: "Engineering",
        children: [
          { roomId: "!general:agency.gov", name: "General", suggested: true },
          { roomId: "!sub:agency.gov", name: "Sub-team", isSpace: true },
        ],
      });

      const tree = await layer.getSpaceTree("!eng:agency.gov");

      expect(tree.space.id).toBe("!eng:agency.gov");
      expect(tree.children.map((c) => c.id)).toEqual(["!general:agency.gov", "!sub:agency.gov"]);
      const general = tree.children.find((c) => c.id === "!general:agency.gov");
      expect(general?.kind).toBe("room");
      expect(general?.suggested).toBe(true);
      expect(tree.children.find((c) => c.id === "!sub:agency.gov")?.kind).toBe("space");
    });
  });
}
