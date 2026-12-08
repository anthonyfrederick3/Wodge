import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "../errors";

const ROOM = "!r:agency.gov";

/** Harness for the avatar contract. `seedRoom` plants a room to set an avatar on. */
export interface AvatarHarness {
  layer: MatrixDataLayer;
  seedRoom: (roomId: string) => void;
}

/**
 * Reusable set-avatar contract. Both layers must accept an image for a seeded
 * room (emitting room.updated so views refresh) and reject an unknown room.
 */
export function describeAvatarContract(name: string, makeHarness: () => AvatarHarness): void {
  describe(`${name} — avatar contract`, () => {
    it("setRoomAvatar emits room.updated", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));

      await layer.setRoomAvatar(ROOM, new Blob(["img"], { type: "image/png" }));

      expect(received.some((e) => e.roomId === ROOM)).toBe(true);
    });

    it("setRoomAvatar rejects an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.setRoomAvatar("!missing:agency.gov", new Blob(["img"]))).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotFound",
      );
    });
  });
}
