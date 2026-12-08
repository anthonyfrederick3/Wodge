import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

const ROOM = "!r:agency.gov";
const TARGET = "@bob:agency.gov";

/**
 * Harness for the moderation contract. `seedModeratableRoom` plants a room the
 * current user can moderate (admin-level). `targetUserId` is the user the
 * actions are applied to — the contract only asserts the calls resolve (not
 * their membership side effects), so the target need not be pre-seeded as a
 * member.
 */
export interface ModerationHarness {
  layer: MatrixDataLayer;
  seedModeratableRoom: (roomId: string, targetUserId: string) => void;
}

/**
 * Reusable moderation contract. Both layers must reject an unknown room with
 * NotFound and resolve each action against a room the user can moderate.
 * Authorization nuances (Forbidden when under-powered) are the homeserver's job
 * on Web and are covered separately for InMemory, so they aren't asserted here.
 */
export function describeModerationContract(
  name: string,
  makeHarness: () => ModerationHarness,
): void {
  describe(`${name} — moderation contract`, () => {
    it("rejects each action on an unknown room with NotFound", async () => {
      const { layer } = makeHarness();
      const missing = "!missing:agency.gov";
      await expect(layer.setPowerLevel(missing, TARGET, 50)).rejects.toMatchObject({
        code: "NotFound",
      });
      await expect(layer.kickMember(missing, TARGET, null)).rejects.toMatchObject({
        code: "NotFound",
      });
      await expect(layer.banMember(missing, TARGET, null)).rejects.toMatchObject({
        code: "NotFound",
      });
      await expect(layer.unbanMember(missing, TARGET)).rejects.toMatchObject({ code: "NotFound" });
    });

    it("classifies setPowerLevel as a permission change", async () => {
      const { layer, seedModeratableRoom } = makeHarness();
      seedModeratableRoom(ROOM, TARGET);
      const seen: { changed?: string }[] = [];
      const off = layer.subscribe("room.updated", (e) => seen.push(e));
      await layer.setPowerLevel(ROOM, TARGET, 50);
      off();
      // A consumer showing capability-gated affordances fails closed on this,
      // so it must be distinguishable from ordinary activity.
      expect(seen.some((e) => e.changed === "permissions")).toBe(true);
    });

    it("resolves setPowerLevel for a moderatable room", async () => {
      const { layer, seedModeratableRoom } = makeHarness();
      seedModeratableRoom(ROOM, TARGET);
      await expect(layer.setPowerLevel(ROOM, TARGET, 50)).resolves.toBeUndefined();
    });

    it("resolves kick / ban / unban for a moderatable room", async () => {
      const { layer, seedModeratableRoom } = makeHarness();
      seedModeratableRoom(ROOM, TARGET);
      await expect(layer.kickMember(ROOM, TARGET, "spam")).resolves.toBeUndefined();
      await expect(layer.banMember(ROOM, TARGET, null)).resolves.toBeUndefined();
      await expect(layer.unbanMember(ROOM, TARGET)).resolves.toBeUndefined();
    });
  });
}
