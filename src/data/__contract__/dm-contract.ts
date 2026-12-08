import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";

const PARTNER = "@bob:agency.gov";

/**
 * Harness for the DM contract. `seedDmRoom` plants a room that IS a direct
 * message (with `partner`); `seedNormalRoom` plants one that is not.
 */
export interface DmHarness {
  layer: MatrixDataLayer;
  seedDmRoom: (partner: string, roomId: string) => void;
  seedNormalRoom: (roomId: string) => void;
}

/**
 * Reusable DM contract. Both layers must: reject createDm("") with InvalidInput;
 * resolve createDm(userId) to an `isDm` room while emitting room.updated; and
 * return only DM rooms from listDms.
 */
export function describeDmContract(name: string, makeHarness: () => DmHarness): void {
  describe(`${name} — DM contract`, () => {
    it("rejects createDm with an empty userId (InvalidInput)", async () => {
      const { layer } = makeHarness();
      await expect(layer.createDm("")).rejects.toMatchObject({ code: "InvalidInput" });
    });

    it("createDm resolves to a DM room and emits room.updated", async () => {
      const { layer } = makeHarness();
      const received: EventByType<"room.updated">[] = [];
      layer.subscribe("room.updated", (e) => received.push(e));
      const dm = await layer.createDm(PARTNER);
      expect(dm.isDm).toBe(true);
      expect(received.some((e) => e.roomId === dm.id)).toBe(true);
    });

    it("createDm reuses an existing DM with the same user", async () => {
      const { layer } = makeHarness();
      const first = await layer.createDm(PARTNER);
      const second = await layer.createDm(PARTNER);
      expect(second.id).toBe(first.id);
    });

    it("listDms returns only DM rooms", async () => {
      const { layer, seedDmRoom, seedNormalRoom } = makeHarness();
      seedDmRoom(PARTNER, "!dm:agency.gov");
      seedNormalRoom("!normal:agency.gov");
      const dms = await layer.listDms();
      expect(dms.map((r) => r.id)).toEqual(["!dm:agency.gov"]);
      expect(dms.every((r) => r.isDm)).toBe(true);
    });
  });
}
