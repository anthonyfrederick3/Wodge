import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { at } from "../../test-utils/at";

/**
 * Harness for the invites contract. `seedInvite` plants a pending invite the
 * current user has received (so listInvites has something to return).
 */
export interface InvitesHarness {
  layer: MatrixDataLayer;
  seedInvite: (invite: { roomId: string; name: string; inviterId: string; isDm?: boolean }) => void;
}

/**
 * Reusable invites contract. Both layers must surface pending invites via
 * `listInvites`, mapping the room id, a display name, who sent the invite, and
 * whether it's a DM invite.
 */
export function describeInvitesContract(name: string, makeHarness: () => InvitesHarness): void {
  describe(`${name} — invites contract`, () => {
    it("returns an empty list when there are no pending invites", async () => {
      const { layer } = makeHarness();
      await expect(layer.listInvites()).resolves.toEqual([]);
    });

    it("returns seeded pending invites with the room, inviter, and DM flag", async () => {
      const { layer, seedInvite } = makeHarness();
      seedInvite({
        roomId: "!inv:agency.gov",
        name: "Project X",
        inviterId: "@admin:agency.gov",
      });
      const invites = await layer.listInvites();
      expect(invites).toHaveLength(1);
      const invite = at(invites, 0);
      expect(invite.roomId).toBe("!inv:agency.gov");
      expect(invite.name).toBe("Project X");
      expect(invite.inviterId).toBe("@admin:agency.gov");
      expect(invite.isDm).toBe(false);
    });
  });
}
