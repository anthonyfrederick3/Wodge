import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { DataLayerError } from "../errors";

/**
 * Harness for the space-rooms contract. `seed` plants a space whose direct
 * children are: "Alpha" (joined, not suggested) and "Beta" (NOT joined,
 * suggested) — so the contract can assert metadata, joined, and suggested.
 */
export interface SpaceRoomsHarness {
  layer: MatrixDataLayer;
  seed: () => { spaceId: string };
}

/**
 * Reusable getSpaceRooms contract. Both layers must return a space's direct
 * child rooms (not the space itself) with name + joined + suggested, including
 * a real name for a child the user has NOT joined, and reject a non-space id.
 */
export function describeSpaceRoomsContract(
  name: string,
  makeHarness: () => SpaceRoomsHarness,
): void {
  describe(`${name} — space-rooms contract`, () => {
    it("returns child rooms (not the space) with joined + suggested flags", async () => {
      const { layer, seed } = makeHarness();
      const { spaceId } = seed();

      const rooms = await layer.getSpaceRooms(spaceId);

      expect(rooms.some((r) => r.id === spaceId)).toBe(false);
      const alpha = rooms.find((r) => r.name === "Alpha");
      expect(alpha).toMatchObject({ name: "Alpha", joined: true, suggested: false });
    });

    it("includes a not-yet-joined child with a real name + suggested flag", async () => {
      const { layer, seed } = makeHarness();
      const { spaceId } = seed();

      const beta = (await layer.getSpaceRooms(spaceId)).find((r) => r.name === "Beta");
      expect(beta).toMatchObject({ name: "Beta", joined: false, suggested: true, isSpace: false });
    });

    it("rejects a non-space id with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.getSpaceRooms("!missing:agency.gov")).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotFound",
      );
    });
  });
}
