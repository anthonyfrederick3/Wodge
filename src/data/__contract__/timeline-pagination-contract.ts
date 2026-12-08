import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

const ROOM = "!r:agency.gov";

/**
 * Harness for the timeline pagination contract. `seedTimeline` plants an ordered
 * run of message events (oldest → newest), however the implementation stores
 * them.
 */
export interface TimelinePaginationHarness {
  layer: MatrixDataLayer;
  seedTimeline: (roomId: string, eventIds: string[]) => void;
}

/**
 * Reusable timeline pagination contract. Both layers must page backward
 * gap-free: page from the tip, then keep passing the oldest displayed event id
 * as `before` (exclusive) to walk older. `prevCursor` is non-null while older
 * events remain and null once the room start is reached, and the concatenated
 * pages reconstruct the full timeline with no gaps or overlaps.
 */
export function describeTimelinePaginationContract(
  name: string,
  makeHarness: () => TimelinePaginationHarness,
): void {
  describe(`${name} — timeline pagination contract`, () => {
    it("pages backward gap-free from the tip to the room start", async () => {
      const { layer, seedTimeline } = makeHarness();
      const ids = Array.from({ length: 10 }, (_, i) => `$${String(i)}`); // $0 … $9
      seedTimeline(ROOM, ids);

      const p1 = await layer.getTimeline(ROOM, null, 4);
      expect(p1.events.map((e) => e.id)).toEqual(["$6", "$7", "$8", "$9"]);
      expect(p1.prevCursor).not.toBeNull();

      const p2 = await layer.getTimeline(ROOM, p1.events[0]?.id ?? null, 4);
      expect(p2.events.map((e) => e.id)).toEqual(["$2", "$3", "$4", "$5"]);
      expect(p2.prevCursor).not.toBeNull();

      const p3 = await layer.getTimeline(ROOM, p2.events[0]?.id ?? null, 4);
      expect(p3.events.map((e) => e.id)).toEqual(["$0", "$1"]);
      expect(p3.prevCursor).toBeNull(); // room start reached

      // The three pages reconstruct the whole timeline — no gaps, no overlaps.
      const all = [...p3.events, ...p2.events, ...p1.events].map((e) => e.id);
      expect(all).toEqual(ids);
    });

    it("returns the latest page with prevCursor null when the room is smaller than the limit", async () => {
      const { layer, seedTimeline } = makeHarness();
      seedTimeline(ROOM, ["$0", "$1", "$2"]);
      const page = await layer.getTimeline(ROOM, null, 10);
      expect(page.events.map((e) => e.id)).toEqual(["$0", "$1", "$2"]);
      expect(page.prevCursor).toBeNull();
    });
  });
}
