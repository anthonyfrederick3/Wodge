import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/** Harness for the server-admin contract (M8, authority model A: own token). */
export interface ServerAdminHarness {
  /** A freshly built, signed-out layer. */
  layer: MatrixDataLayer;
  /** A signed-in layer whose account is NOT a server admin. */
  nonAdmin?: () => Promise<MatrixDataLayer>;
  /**
   * A signed-in SERVER-ADMIN layer whose server has (at least) the given other
   * account, and — when `unjoinedRoomId` is given — a room by that id the admin
   * is NOT a member of. Returns the layer plus the admin's own user id.
   */
  admin?: (
    otherUserId: string,
    unjoinedRoomId?: string,
  ) => Promise<{ layer: MatrixDataLayer; ownUserId: string }>;
}

/**
 * Reusable server-admin contract: the gate probe's no-throw guarantee, the
 * homeserver-decides authorization shape, and the destructive-action guards.
 * Transport specifics (the Synapse Admin API endpoints) are covered by the Web
 * unit tests; real-server behavior by the integration suite.
 */
export function describeServerAdminContract(
  name: string,
  makeHarness: () => ServerAdminHarness,
): void {
  describe(`${name} — server-admin contract`, () => {
    const OTHER = "@target:agency.gov";

    it("isServerAdmin is false (not a throw) when signed out", async () => {
      const { layer } = makeHarness();
      await expect(layer.isServerAdmin()).resolves.toBe(false);
    });

    it("listUsers rejects with NotAuthenticated when signed out", async () => {
      const { layer } = makeHarness();
      await expect(layer.listUsers(null, 10)).rejects.toMatchObject({
        code: "NotAuthenticated",
      });
    });

    it("a non-admin account probes false and is Forbidden from listing", async () => {
      const { nonAdmin } = makeHarness();
      if (!nonAdmin) throw new Error("harness must provide `nonAdmin`");
      const layer = await nonAdmin();
      await expect(layer.isServerAdmin()).resolves.toBe(false);
      await expect(layer.listUsers(null, 10)).rejects.toMatchObject({ code: "Forbidden" });
      await expect(layer.deactivateUser(OTHER)).rejects.toMatchObject({ code: "Forbidden" });
      await expect(layer.resetUserPassword(OTHER, "n3w-pass")).rejects.toMatchObject({
        code: "Forbidden",
      });
      await expect(layer.updateAdminUser(OTHER, { admin: true })).rejects.toMatchObject({
        code: "Forbidden",
      });
    });

    it("an admin lists accounts and deactivation is reflected in the list", async () => {
      const { admin } = makeHarness();
      if (!admin) throw new Error("harness must provide `admin`");
      const { layer } = await admin(OTHER);
      await expect(layer.isServerAdmin()).resolves.toBe(true);

      const before = await layer.listUsers(null, 50);
      const target = before.items.find((u) => u.userId === OTHER);
      expect(target).toBeDefined();
      expect(target?.deactivated).toBe(false);

      await layer.deactivateUser(OTHER);

      const after = await layer.listUsers(null, 50);
      expect(after.items.find((u) => u.userId === OTHER)?.deactivated).toBe(true);
    });

    it("refuses to deactivate the admin's OWN account (InvalidInput)", async () => {
      const { admin } = makeHarness();
      if (!admin) throw new Error("harness must provide `admin`");
      const { layer, ownUserId } = await admin(OTHER);
      await expect(layer.deactivateUser(ownUserId)).rejects.toMatchObject({
        code: "InvalidInput",
      });
    });

    it("an admin toggles a target's server-admin flag and it reflects in the list", async () => {
      const { admin } = makeHarness();
      if (!admin) throw new Error("harness must provide `admin`");
      const { layer } = await admin(OTHER);
      const isAdmin = async () =>
        (await layer.listUsers(null, 50)).items.find((u) => u.userId === OTHER)?.isServerAdmin;
      expect(await isAdmin()).toBe(false);

      await layer.updateAdminUser(OTHER, { admin: true });
      expect(await isAdmin()).toBe(true);

      await layer.updateAdminUser(OTHER, { admin: false });
      expect(await isAdmin()).toBe(false);
    });

    it("an admin clears a target's display name (empty string clears it)", async () => {
      const { admin } = makeHarness();
      if (!admin) throw new Error("harness must provide `admin`");
      const { layer } = await admin(OTHER);
      await layer.updateAdminUser(OTHER, { displayName: "" });
      const target = (await layer.listUsers(null, 50)).items.find((u) => u.userId === OTHER);
      // Different layers surface a cleared name as null or ""; both mean "no name".
      expect(target?.displayName === null || target?.displayName === "").toBe(true);
    });

    it("refuses to change the admin's OWN server-admin flag (InvalidInput)", async () => {
      const { admin } = makeHarness();
      if (!admin) throw new Error("harness must provide `admin`");
      const { layer, ownUserId } = await admin(OTHER);
      await expect(layer.updateAdminUser(ownUserId, { admin: false })).rejects.toMatchObject({
        code: "InvalidInput",
      });
    });

    it("lists rooms the admin has NOT joined, and destroying removes them", async () => {
      const { admin } = makeHarness();
      if (!admin) throw new Error("harness must provide `admin`");
      const roomId = "!unjoined:agency.gov";
      const { layer } = await admin(OTHER, roomId);

      const before = await layer.listAllRooms(null, 50);
      expect(before.items.some((r) => r.roomId === roomId)).toBe(true);

      await layer.destroyRoom(roomId);

      const after = await layer.listAllRooms(null, 50);
      expect(after.items.some((r) => r.roomId === roomId)).toBe(false);
    });

    it("listAllRooms/destroyRoom reject for non-admins and when signed out", async () => {
      const { layer, nonAdmin } = makeHarness();
      await expect(layer.listAllRooms(null, 10)).rejects.toMatchObject({
        code: "NotAuthenticated",
      });
      if (!nonAdmin) throw new Error("harness must provide `nonAdmin`");
      const plain = await nonAdmin();
      await expect(plain.listAllRooms(null, 10)).rejects.toMatchObject({ code: "Forbidden" });
      await expect(plain.destroyRoom("!x:agency.gov")).rejects.toMatchObject({
        code: "Forbidden",
      });
    });

    it("creates an account that then appears in the list", async () => {
      const { admin } = makeHarness();
      if (!admin) throw new Error("harness must provide `admin`");
      const { layer } = await admin(OTHER);

      const created = await layer.createUser("newbie", "n3w-Pa55word", "Newbie");
      expect(created.userId.startsWith("@newbie:")).toBe(true);
      expect(created.deactivated).toBe(false);

      const page = await layer.listUsers(null, 50);
      expect(page.items.some((u) => u.userId === created.userId)).toBe(true);
    });

    it("createUser refuses an existing account, bad localparts, and empty passwords", async () => {
      const { admin, nonAdmin } = makeHarness();
      if (!admin || !nonAdmin) throw new Error("harness must provide `admin` + `nonAdmin`");
      const { layer, ownUserId } = await admin(OTHER);

      // The admin endpoint is an UPSERT — "create" must never modify silently.
      await expect(
        layer.createUser(ownUserId.slice(1).split(":")[0] ?? "", "pw-123456"),
      ).rejects.toMatchObject({ code: "InvalidInput" });
      await expect(layer.createUser("", "pw-123456")).rejects.toMatchObject({
        code: "InvalidInput",
      });
      await expect(layer.createUser("has spaces", "pw-123456")).rejects.toMatchObject({
        code: "InvalidInput",
      });
      await expect(layer.createUser("newbie", "")).rejects.toMatchObject({
        code: "InvalidInput",
      });

      const plain = await nonAdmin();
      await expect(plain.createUser("newbie", "pw-123456")).rejects.toMatchObject({
        code: "Forbidden",
      });
    });

    it("rejects an empty replacement password with InvalidInput", async () => {
      const { admin } = makeHarness();
      if (!admin) throw new Error("harness must provide `admin`");
      const { layer } = await admin(OTHER);
      await expect(layer.resetUserPassword(OTHER, "")).rejects.toMatchObject({
        code: "InvalidInput",
      });
    });
  });
}
