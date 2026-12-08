import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "../errors";

/** Harness for the update-room contract. `seedRoom` plants an editable room. */
export interface UpdateRoomHarness {
  layer: MatrixDataLayer;
  seedRoom: (room: { id: string; name: string }) => void;
}

/**
 * Reusable update-room contract. Both layers must apply a name change (reflected
 * by getRoom) and emit room.updated, reject a blank name with InvalidInput, and
 * reject an unknown room with NotFound.
 */
export function describeUpdateRoomContract(
  name: string,
  makeHarness: () => UpdateRoomHarness,
): void {
  describe(`${name} — update-room contract`, () => {
    it("updates the room name and emits room.updated", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom({ id: "!r:agency.gov", name: "Old name" });
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));

      await layer.updateRoom("!r:agency.gov", { name: "New name" });

      const room = await layer.getRoom("!r:agency.gov");
      expect(room.name).toBe("New name");
      expect(received.some((e) => e.roomId === "!r:agency.gov")).toBe(true);
    });

    it("rejects a blank name with InvalidInput", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom({ id: "!r:agency.gov", name: "Old name" });
      await expect(layer.updateRoom("!r:agency.gov", { name: "   " })).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "InvalidInput",
      );
    });

    it("rejects an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.updateRoom("!missing:agency.gov", { name: "X" })).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotFound",
      );
    });

    it("enables encryption on an unencrypted room (getRoom reflects e2ee, emits room.updated)", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom({ id: "!r:agency.gov", name: "Room" });
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));

      const before = await layer.getRoom("!r:agency.gov");
      expect(before.encryption).toEqual({ kind: "off" });

      await layer.enableRoomEncryption("!r:agency.gov");

      const after = await layer.getRoom("!r:agency.gov");
      expect(after.encryption).toEqual({ kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" });
      expect(received.some((e) => e.roomId === "!r:agency.gov")).toBe(true);
    });

    it("rejects enabling encryption on an already-encrypted room (InvalidInput, one-way)", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom({ id: "!r:agency.gov", name: "Room" });
      await layer.enableRoomEncryption("!r:agency.gov");
      await expect(layer.enableRoomEncryption("!r:agency.gov")).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "InvalidInput",
      );
    });

    it("rejects enabling encryption on an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.enableRoomEncryption("!missing:agency.gov")).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotFound",
      );
    });
  });
}
