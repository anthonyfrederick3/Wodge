import { describe, it, expect } from "vitest";
import type { AuditAction } from "@chat/contracts/audit";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/** One audit entry to seed, identified by action + optional room target. */
export interface AuditSeed {
  action: AuditAction;
  roomId?: string;
}

/**
 * Harness for the audit-log read contract. `seed` gets entries into the layer
 * however that layer populates audit (InMemory seeds DTOs; Web records via its
 * recorder). Entries are given oldest-first.
 */
export interface AuditHarness {
  layer: MatrixDataLayer;
  seed: (entries: AuditSeed[]) => Promise<void>;
}

/**
 * Reusable getAuditLog read contract: both layers must return entries
 * newest-first and filter by a room's `target.roomId`.
 */
export function describeAuditContract(name: string, makeHarness: () => AuditHarness): void {
  describe(`${name} — audit log contract`, () => {
    it("returns entries newest-first", async () => {
      const { layer, seed } = makeHarness();
      await seed([
        { action: "ban_member", roomId: "!a:agency.gov" },
        { action: "kick_member", roomId: "!a:agency.gov" },
      ]);
      const page = await layer.getAuditLog(null, null, 50);
      expect(page.items.map((e) => e.action)).toEqual(["kick_member", "ban_member"]);
    });

    it("filters by roomId via the target field", async () => {
      const { layer, seed } = makeHarness();
      await seed([
        { action: "ban_member", roomId: "!a:agency.gov" },
        { action: "kick_member", roomId: "!b:agency.gov" },
      ]);
      const page = await layer.getAuditLog("!a:agency.gov", null, 50);
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.action).toBe("ban_member");
    });
  });
}
