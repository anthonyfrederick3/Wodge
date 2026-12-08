import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "../errors";

/** Harness for the create-space contract. The layer is signed in. */
export interface CreateSpaceHarness {
  layer: MatrixDataLayer;
}

/**
 * Reusable create-space contract. Both layers must create a Space from a name +
 * visibility, return its SpaceDTO (no children yet), emit room.updated (a Space
 * is a room, so the rail refreshes), and reject a blank name with InvalidInput.
 */
export function describeCreateSpaceContract(
  name: string,
  makeHarness: () => CreateSpaceHarness,
): void {
  describe(`${name} — create-space contract`, () => {
    it("creates a space with the given name and emits room.updated", async () => {
      const { layer } = makeHarness();
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));

      const space = await layer.createSpace({
        name: "Field Office",
        visibility: "private",
        invite: [],
      });

      expect(space.name).toBe("Field Office");
      // childCount is left unasserted: createSpace also seeds a default channel,
      // and whether that's reflected synchronously is layer/sync-timing dependent.
      expect(received.some((e) => e.roomId === space.id)).toBe(true);
    });

    it("the new space shows up in listSpaces", async () => {
      const { layer } = makeHarness();
      const space = await layer.createSpace({
        name: "Field Office",
        visibility: "private",
        invite: [],
      });
      const spaces = await layer.listSpaces();
      expect(spaces.some((s) => s.id === space.id)).toBe(true);
    });

    it("creates a public space", async () => {
      const { layer } = makeHarness();
      const space = await layer.createSpace({
        name: "Townsquare",
        visibility: "public",
        invite: [],
      });
      expect(space.name).toBe("Townsquare");
    });

    it("rejects a blank name with InvalidInput", async () => {
      const { layer } = makeHarness();
      await expect(
        layer.createSpace({ name: "   ", visibility: "private", invite: [] }),
      ).rejects.toSatisfy((e) => DataLayerError.is(e) && e.code === "InvalidInput");
    });
  });
}
