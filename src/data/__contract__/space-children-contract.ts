import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "../errors";

const SPACE = "!space:agency.gov";
const ROOM = "!room:agency.gov";

/** Harness for the space-children contract. `seedSpace` plants an empty space. */
export interface SpaceChildrenHarness {
  layer: MatrixDataLayer;
  seedSpace: (spaceId: string) => void;
}

/**
 * Reusable add/remove-room-to-space contract. Both layers must add a child
 * (surfaced by getSpaceTree), carry + update its `suggested` flag, remove it,
 * emit room.updated on the space, and reject an unknown space with NotFound.
 */
export function describeSpaceChildrenContract(
  name: string,
  makeHarness: () => SpaceChildrenHarness,
): void {
  describe(`${name} — space children contract`, () => {
    it("adds a room to the space (shows in the tree) and emits room.updated", async () => {
      const { layer, seedSpace } = makeHarness();
      seedSpace(SPACE);
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));

      await layer.addRoomToSpace(SPACE, ROOM, false);

      const tree = await layer.getSpaceTree(SPACE);
      expect(tree.children.some((c) => c.id === ROOM)).toBe(true);
      expect(received.some((e) => e.roomId === SPACE)).toBe(true);
    });

    it("carries the suggested flag, and re-adding updates it", async () => {
      const { layer, seedSpace } = makeHarness();
      seedSpace(SPACE);

      await layer.addRoomToSpace(SPACE, ROOM, true);
      expect((await layer.getSpaceTree(SPACE)).children.find((c) => c.id === ROOM)?.suggested).toBe(
        true,
      );

      await layer.addRoomToSpace(SPACE, ROOM, false);
      const child = (await layer.getSpaceTree(SPACE)).children.find((c) => c.id === ROOM);
      expect(child?.suggested).toBe(false);
      // Re-adding updates in place — no duplicate child entry.
      expect((await layer.getSpaceTree(SPACE)).children.filter((c) => c.id === ROOM)).toHaveLength(
        1,
      );
    });

    it("removes a room from the space", async () => {
      const { layer, seedSpace } = makeHarness();
      seedSpace(SPACE);
      await layer.addRoomToSpace(SPACE, ROOM, false);

      await layer.removeRoomFromSpace(SPACE, ROOM);

      expect((await layer.getSpaceTree(SPACE)).children.some((c) => c.id === ROOM)).toBe(false);
    });

    it("rejects an unknown space with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.addRoomToSpace("!missing:agency.gov", ROOM, false)).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotFound",
      );
    });
  });
}
