import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { DataLayerError } from "../errors";

const ROOM = "!r:agency.gov";

/**
 * Harness for the invite-policy contract. `seedRoom` plants a room whose
 * `m.room.power_levels` records an `invite` floor and the current user's own
 * level, however the implementation represents that.
 */
export interface InvitePolicyHarness {
  layer: MatrixDataLayer;
  seedRoom: (roomId: string, opts: { invite: number; ownLevel: number }) => void;
}

/**
 * Reusable invite-policy contract.
 *
 * `m.room.power_levels.invite` is a MATRIX field the homeserver enforces, not an
 * app convention — so every layer must surface it on `getPowerLevels`, write it
 * through `setInvitePowerLevel` without disturbing the rest of the event, and
 * refuse a caller who cannot rewrite power levels. A layer that quietly accepted
 * the write would make the UI's gating untestable: the fake would say yes where
 * the homeserver says no.
 */
export function describeInvitePolicyContract(
  name: string,
  makeHarness: () => InvitePolicyHarness,
): void {
  describe(`${name} — invite-policy contract`, () => {
    it("getPowerLevels reports the room's invite level", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM, { invite: 50, ownLevel: 100 });
      expect((await layer.getPowerLevels(ROOM)).invite).toBe(50);
    });

    it("setInvitePowerLevel writes a level getPowerLevels reads back", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM, { invite: 0, ownLevel: 100 });

      await layer.setInvitePowerLevel(ROOM, 100);

      const after = await layer.getPowerLevels(ROOM);
      expect(after.invite).toBe(100);
      // MERGED, not rebuilt. `m.room.power_levels` carries the room's whole
      // moderation model, so a write assembled from the invite level alone
      // would strip the redaction floor and every per-user grant with it — and
      // the room would read as fixed while its moderation was gone.
      expect(after.redact).toBe(50);
      expect(after.ownLevel).toBe(100);
    });

    it("setInvitePowerLevel refuses a caller without the power to change it", async () => {
      const { layer, seedRoom } = makeHarness();
      // An ordinary member: below the bar for sending m.room.power_levels.
      seedRoom(ROOM, { invite: 0, ownLevel: 0 });

      await expect(layer.setInvitePowerLevel(ROOM, 100)).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "Forbidden",
      );
    });

    it("setInvitePowerLevel rejects an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.setInvitePowerLevel("!missing:agency.gov", 50)).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotFound",
      );
    });
  });
}
