import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

const ROOM = "!r:agency.gov";

/** A member to seed, in a layer-neutral shape the harness maps to its own model. */
export interface SeedMember {
  userId: string;
  displayName: string;
  powerLevel: number;
}

export interface SeedMembersOpts {
  members: SeedMember[];
  /** Floor for users without an explicit override (m.room.power_levels users_default). */
  usersDefault?: number;
  /** The current user's effective level — drives PowerLevelsDTO.ownLevel. */
  ownLevel?: number;
}

/**
 * Harness for the members / power-levels contract. `seedRoom` plants a room with
 * the given members and power-level state, however the implementation represents
 * it (MemberDTOs for InMemory; RoomMembers + m.room.power_levels for Web).
 */
export interface MembersContractHarness {
  layer: MatrixDataLayer;
  seedRoom: (roomId: string, opts: SeedMembersOpts) => void;
}

/**
 * Reusable members / power-levels contract. Both layers guarantee: `NotFound`
 * for an unknown room, the seeded members returned by `listMembers`, and a
 * `getPowerLevels` that round-trips the default level and the current user's
 * `ownLevel`. Member ordering is a layer detail (the Web adapter sorts; InMemory
 * preserves insertion order), so the contract asserts the member *set*, not order.
 */
export function describeMembersContract(
  name: string,
  makeHarness: () => MembersContractHarness,
): void {
  describe(`${name} — members / power-levels contract`, () => {
    it("listMembers rejects an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.listMembers("!missing:agency.gov", null, 50)).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("getPowerLevels rejects an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.getPowerLevels("!missing:agency.gov")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("listMembers returns the seeded members", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM, {
        members: [
          { userId: "@alice:agency.gov", displayName: "Alice", powerLevel: 100 },
          { userId: "@bob:agency.gov", displayName: "Bob", powerLevel: 0 },
        ],
      });
      const page = await layer.listMembers(ROOM, null, 50);
      expect(page.items.map((m) => m.userId).sort()).toEqual([
        "@alice:agency.gov",
        "@bob:agency.gov",
      ]);
    });

    it("getPowerLevels round-trips the default level and the current user's ownLevel", async () => {
      const { layer, seedRoom } = makeHarness();
      seedRoom(ROOM, {
        members: [{ userId: "@alice:agency.gov", displayName: "Alice", powerLevel: 100 }],
        usersDefault: 0,
        ownLevel: 100,
      });
      const pl = await layer.getPowerLevels(ROOM);
      expect(pl.defaultUserLevel).toBe(0);
      expect(pl.ownLevel).toBe(100);
      // Both layers expose the redact level, defaulting to the Matrix spec's 50
      // when the power-levels state omits it.
      expect(pl.redact).toBe(50);
      // …and the invite level, whose spec default is 0 — the reason a room
      // nobody has configured lets any member invite. A layer that answered 50
      // here (redact's default, guessed by symmetry) would hide the invite
      // control from every member of every default room.
      expect(pl.invite).toBe(0);
      // …and `state_default`, whose spec default is 50. Every "can I send this
      // state event?" gate reads it through `levelFor`; a layer that omitted it
      // would leave them all guessing.
      expect(pl.stateDefault).toBe(50);
    });
  });
}
