import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

const ROOM = "!r:agency.gov";

/**
 * Harness for the typing contract. `seedRoom` plants a joined room (typing
 * reads reject unknown rooms with NotFound); `simulateTyping` drives the
 * underlying SDK as if an `m.typing` ephemeral event had arrived — REPLACE
 * semantics, `userIds` is the room's whole typing set; `typingCalls` reports
 * what `setTyping` sent, in call order.
 */
export interface TypingHarness {
  layer: MatrixDataLayer;
  seedRoom: (roomId: string) => void;
  simulateTyping: (roomId: string, userIds: string[]) => void;
  typingCalls: () => { roomId: string; typing: boolean }[];
}

/**
 * Reusable typing contract. All layers guarantee: an empty TypingDTO before
 * any observed typing, a `typing.changed` event (payload = the new set) on
 * every simulated change, REPLACE semantics on the stored set, and
 * `setTyping` reaching the implementation verbatim.
 */
export function describeTypingContract(name: string, makeHarness: () => TypingHarness): void {
  describe(`${name} — typing contract`, () => {
    it("getTyping is empty for a room with no observed typing", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM);
      const dto = await layer.getTyping(ROOM);
      expect(dto.roomId).toBe(ROOM);
      expect(dto.userIds).toEqual([]);
    });

    it("rejects getTyping on an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.getTyping("!missing:agency.gov")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("emits typing.changed on a simulated change and getTyping reflects it", async () => {
      const { layer, seedRoom, simulateTyping } = makeHarness();
      seedRoom(ROOM);
      const seen: { roomId: string; userIds: string[] }[] = [];
      layer.subscribe("typing.changed", (e) => {
        seen.push({ roomId: e.roomId, userIds: e.userIds });
      });
      simulateTyping(ROOM, ["@bob:agency.gov"]);
      expect(seen).toEqual([{ roomId: ROOM, userIds: ["@bob:agency.gov"] }]);
      expect((await layer.getTyping(ROOM)).userIds).toEqual(["@bob:agency.gov"]);
    });

    it("replaces the typing set rather than unioning it", async () => {
      const { layer, seedRoom, simulateTyping } = makeHarness();
      seedRoom(ROOM);
      simulateTyping(ROOM, ["@bob:agency.gov", "@carol:agency.gov"]);
      simulateTyping(ROOM, ["@carol:agency.gov"]);
      expect((await layer.getTyping(ROOM)).userIds).toEqual(["@carol:agency.gov"]);
      simulateTyping(ROOM, []);
      expect((await layer.getTyping(ROOM)).userIds).toEqual([]);
    });

    it("setTyping(true) then setTyping(false) reaches the implementation", async () => {
      const { layer, seedRoom, typingCalls } = makeHarness();
      seedRoom(ROOM);
      await layer.setTyping(ROOM, true);
      await layer.setTyping(ROOM, false);
      expect(typingCalls()).toEqual([
        { roomId: ROOM, typing: true },
        { roomId: ROOM, typing: false },
      ]);
    });

    it("rejects setTyping on an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.setTyping("!missing:agency.gov", true)).rejects.toMatchObject({
        code: "NotFound",
      });
    });
  });
}
