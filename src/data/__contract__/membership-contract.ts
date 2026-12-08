import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";

/**
 * Harness for the membership contract. `seedRoom` plants a room the user is
 * already in (so leaveRoom has something to leave).
 */
export interface MembershipHarness {
  layer: MatrixDataLayer;
  seedRoom: (roomId: string) => void;
}

/**
 * Reusable join/leave contract. Both layers must: return a room with the
 * requested id from joinRoom and emit room.updated; resolve leaveRoom for a
 * seeded room and emit room.removed.
 */
export function describeMembershipContract(
  name: string,
  makeHarness: () => MembershipHarness,
): void {
  describe(`${name} — membership contract`, () => {
    it("joinRoom returns the room and emits room.updated", async () => {
      const { layer } = makeHarness();
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));
      const room = await layer.joinRoom("!joined:agency.gov");
      expect(room.id).toBe("!joined:agency.gov");
      expect(received.some((e) => e.roomId === "!joined:agency.gov")).toBe(true);
    });

    it("leaveRoom resolves for a joined room and emits room.removed", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom("!r:agency.gov");
      const received: EventByType<"room.removed">[] = [];
      layer.subscribe("room.removed", (e) => received.push(e));
      await expect(layer.leaveRoom("!r:agency.gov")).resolves.toBeUndefined();
      expect(received).toContainEqual({ type: "room.removed", roomId: "!r:agency.gov" });
    });
  });
}
