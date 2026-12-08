import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

const ROOM = "!r:agency.gov";

/**
 * Harness for the read-receipt contract. `seedRoom` plants a room containing a
 * readable event with the given id, however the implementation represents it.
 * `lastReceiptType` reports the receipt kind the implementation last sent,
 * normalised to the contract vocabulary (`"read"` / `"read.private"`).
 */
export interface ReadReceiptHarness {
  layer: MatrixDataLayer;
  seedRoom: (roomId: string, eventId: string) => void;
  lastReceiptType: () => "read" | "read.private" | null;
}

/**
 * Reusable read-receipt contract. Both layers guarantee: `NotFound` for an
 * unknown room, and a resolving `markRead` for a known room + event. (How the
 * unread count then clears differs per layer — InMemory zeroes it directly, Web
 * relies on the server's receipt echo — so that is covered in each layer's own
 * tests, not here.)
 */
export function describeReadReceiptContract(
  name: string,
  makeHarness: () => ReadReceiptHarness,
): void {
  describe(`${name} — read-receipt contract`, () => {
    it("rejects markRead on an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.markRead("!missing:agency.gov", "$e1")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("resolves markRead for a known room and event", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM, "$e1");
      await expect(layer.markRead(ROOM, "$e1")).resolves.toBeUndefined();
    });

    it("rejects markRead for an unknown event in a known room with NotFound", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM, "$e1");
      await expect(layer.markRead(ROOM, "$nope")).rejects.toMatchObject({ code: "NotFound" });
    });

    it("getReadMarker is null until read, then reflects the last markRead", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM, "$e1");
      expect(await layer.getReadMarker(ROOM)).toBeNull();
      await layer.markRead(ROOM, "$e1");
      expect(await layer.getReadMarker(ROOM)).toBe("$e1");
    });

    it("rejects getReadMarker on an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.getReadMarker("!missing:agency.gov")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("defaults markRead to a public read receipt", async () => {
      const { layer, seedRoom, lastReceiptType } = makeHarness();
      seedRoom(ROOM, "$e1");
      await layer.markRead(ROOM, "$e1");
      expect(lastReceiptType()).toBe("read");
    });

    it("passes a private receipt type through to the implementation", async () => {
      const { layer, seedRoom, lastReceiptType } = makeHarness();
      seedRoom(ROOM, "$e1");
      await layer.markRead(ROOM, "$e1", { receiptType: "read.private" });
      expect(lastReceiptType()).toBe("read.private");
      // A private receipt still advances the read position locally.
      expect(await layer.getReadMarker(ROOM)).toBe("$e1");
    });
  });
}
