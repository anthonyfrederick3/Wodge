import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

const ROOM = "!r:agency.gov";
const TARGET = "@bob:agency.gov";

/**
 * Harness for the banned-members contract. `seedModeratableRoom` plants a room
 * the current user can moderate (admin-level) with `TARGET` as a joined member,
 * so banMember has someone to ban.
 */
export interface BannedMembersHarness {
  layer: MatrixDataLayer;
  seedModeratableRoom: (roomId: string, targetUserId: string) => void;
}

/**
 * Reusable banned-members contract. Both layers must surface a banned user via
 * listBannedMembers after banMember, and drop them after unbanMember.
 */
export function describeBannedMembersContract(
  name: string,
  makeHarness: () => BannedMembersHarness,
): void {
  describe(`${name} — banned members contract`, () => {
    it("listBannedMembers rejects an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.listBannedMembers("!missing:agency.gov", null, 50)).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("banMember surfaces the user in listBannedMembers; unban removes them", async () => {
      const { layer, seedModeratableRoom } = makeHarness();
      seedModeratableRoom(ROOM, TARGET);

      await layer.banMember(ROOM, TARGET, null);
      const banned = await layer.listBannedMembers(ROOM, null, 50);
      expect(banned.items.map((m) => m.userId)).toContain(TARGET);

      await layer.unbanMember(ROOM, TARGET);
      const after = await layer.listBannedMembers(ROOM, null, 50);
      expect(after.items.map((m) => m.userId)).not.toContain(TARGET);
    });
  });
}
