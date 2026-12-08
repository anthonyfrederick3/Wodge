import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "../errors";

/** Harness for the create-room contract. The layer is signed in. */
export interface CreateRoomHarness {
  layer: MatrixDataLayer;
}

/**
 * Reusable create-room contract. Both layers must create a non-DM room from a
 * name + visibility, return its RoomDTO, emit room.updated, and reject a blank
 * name with InvalidInput.
 */
export function describeCreateRoomContract(
  name: string,
  makeHarness: () => CreateRoomHarness,
): void {
  describe(`${name} — create-room contract`, () => {
    it("creates a non-DM room with the given name and emits room.updated", async () => {
      const { layer } = makeHarness();
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));

      const room = await layer.createRoom({ name: "Project X", visibility: "private", invite: [] });

      expect(room.name).toBe("Project X");
      expect(room.isDm).toBe(false);
      expect(received.some((e) => e.roomId === room.id)).toBe(true);
    });

    it("creates a public room", async () => {
      const { layer } = makeHarness();
      const room = await layer.createRoom({ name: "Townsquare", visibility: "public", invite: [] });
      expect(room.name).toBe("Townsquare");
      expect(room.isDm).toBe(false);
    });

    it("rejects a blank name with InvalidInput", async () => {
      const { layer } = makeHarness();
      await expect(
        layer.createRoom({ name: "   ", visibility: "private", invite: [] }),
      ).rejects.toSatisfy((e) => DataLayerError.is(e) && e.code === "InvalidInput");
    });

    it("creates an end-to-end encrypted room when requested", async () => {
      const { layer } = makeHarness();
      const room = await layer.createRoom({
        name: "Secret",
        visibility: "private",
        invite: [],
        encrypted: true,
      });
      expect(room.encryption).toEqual({ kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" });
    });

    it("creates an unencrypted room by default", async () => {
      const { layer } = makeHarness();
      const room = await layer.createRoom({ name: "Open", visibility: "private", invite: [] });
      expect(room.encryption).toEqual({ kind: "off" });
    });
  });
}
