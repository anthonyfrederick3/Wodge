import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/** Harness for the own-devices contract (E2EE, M5 slice 6). */
export interface DevicesHarness {
  /** A freshly built, signed-out layer (for the signed-out assertions). */
  layer: MatrixDataLayer;
  /**
   * A signed-in layer whose account has OTHER sessions besides the current one,
   * seeded per `otherDevices`. `verified` seeds each device's cross-signing
   * verdict as reported by the underlying stack. Async because the Web layer
   * must log in first.
   */
  listable?: (otherDevices: SeededDevice[]) => Promise<MatrixDataLayer>;
}

/** One non-current session to seed into the account's device list. */
export interface SeededDevice {
  deviceId: string;
  displayName?: string;
  lastSeenTs?: number;
  lastSeenIp?: string;
  verified?: boolean | null;
}

/**
 * Reusable own-devices contract: `listOwnDevices` shape + ordering and the
 * `signOutDevice` guards both layers must share. The Web layer's transport
 * specifics (verification-status merge, the delete-device UIA dance) are
 * covered in `WebDataLayer.encryption.test.ts`; real-server behavior in the
 * integration suite.
 */
export function describeDevicesContract(name: string, makeHarness: () => DevicesHarness): void {
  describe(`${name} — own-devices contract`, () => {
    it("listOwnDevices rejects with NotAuthenticated when signed out", async () => {
      const { layer } = makeHarness();
      await expect(layer.listOwnDevices()).rejects.toMatchObject({ code: "NotAuthenticated" });
    });

    it("lists the current session exactly once, marked and first", async () => {
      const { listable } = makeHarness();
      if (!listable) throw new Error("harness must provide `listable`");
      const layer = await listable([]);
      const session = await layer.currentSession();

      const devices = await layer.listOwnDevices();
      const current = devices.filter((d) => d.isCurrent);
      expect(current).toHaveLength(1);
      expect(current[0]?.deviceId).toBe(session?.deviceId);
      expect(devices[0]?.isCurrent).toBe(true);
    });

    it("lists other sessions with their fields, most recently seen first", async () => {
      const { listable } = makeHarness();
      if (!listable) throw new Error("harness must provide `listable`");
      const layer = await listable([
        { deviceId: "OLD_PHONE", displayName: "Old phone", lastSeenTs: 1_000, verified: false },
        { deviceId: "LAPTOP", displayName: "Laptop", lastSeenTs: 2_000, verified: true },
      ]);

      const devices = await layer.listOwnDevices();
      const others = devices.filter((d) => !d.isCurrent);
      expect(others.map((d) => d.deviceId)).toEqual(["LAPTOP", "OLD_PHONE"]);
      expect(others[0]).toMatchObject({
        displayName: "Laptop",
        verified: true,
        lastSeenTs: 2_000,
      });
      expect(others[1]).toMatchObject({ displayName: "Old phone", verified: false });
    });

    it("reports the current device verified after bootstrapEncryption", async () => {
      const { listable } = makeHarness();
      if (!listable) throw new Error("harness must provide `listable`");
      const layer = await listable([]);

      await layer.bootstrapEncryption("correct horse battery staple vault 7");

      const devices = await layer.listOwnDevices();
      expect(devices.find((d) => d.isCurrent)?.verified).toBe(true);
    });

    it("signOutDevice rejects with NotAuthenticated when signed out", async () => {
      const { layer } = makeHarness();
      await expect(layer.signOutDevice("LAPTOP", "pw")).rejects.toMatchObject({
        code: "NotAuthenticated",
      });
    });

    it("signOutDevice removes another session from the list", async () => {
      const { listable } = makeHarness();
      if (!listable) throw new Error("harness must provide `listable`");
      const layer = await listable([{ deviceId: "OLD_PHONE", displayName: "Old phone" }]);

      await layer.signOutDevice("OLD_PHONE", "correct horse battery");

      const devices = await layer.listOwnDevices();
      expect(devices.some((d) => d.deviceId === "OLD_PHONE")).toBe(false);
    });

    it("signOutDevice rejects the CURRENT device with InvalidInput (use logout)", async () => {
      const { listable } = makeHarness();
      if (!listable) throw new Error("harness must provide `listable`");
      const layer = await listable([]);
      const session = await layer.currentSession();
      if (!session) throw new Error("expected a signed-in session");

      await expect(layer.signOutDevice(session.deviceId, "pw")).rejects.toMatchObject({
        code: "InvalidInput",
      });
    });

    it("signOutDevice rejects an empty password with InvalidInput", async () => {
      const { listable } = makeHarness();
      if (!listable) throw new Error("harness must provide `listable`");
      const layer = await listable([{ deviceId: "OLD_PHONE" }]);

      await expect(layer.signOutDevice("OLD_PHONE", "")).rejects.toMatchObject({
        code: "InvalidInput",
      });
    });

    it("signOutOtherDevices rejects with NotAuthenticated when signed out", async () => {
      const { layer } = makeHarness();
      await expect(layer.signOutOtherDevices("pw")).rejects.toMatchObject({
        code: "NotAuthenticated",
      });
    });

    it("signOutOtherDevices removes ALL other sessions, keeping only the current one", async () => {
      const { listable } = makeHarness();
      if (!listable) throw new Error("harness must provide `listable`");
      const layer = await listable([
        { deviceId: "OLD_PHONE" },
        { deviceId: "OLD_LAPTOP" },
        { deviceId: "OLD_TABLET" },
      ]);
      const session = await layer.currentSession();
      if (!session) throw new Error("expected a signed-in session");

      await layer.signOutOtherDevices("correct horse battery");

      const devices = await layer.listOwnDevices();
      expect(devices.map((d) => d.deviceId)).toEqual([session.deviceId]);
    });

    it("signOutOtherDevices rejects an empty password with InvalidInput", async () => {
      const { listable } = makeHarness();
      if (!listable) throw new Error("harness must provide `listable`");
      const layer = await listable([{ deviceId: "OLD_PHONE" }]);

      await expect(layer.signOutOtherDevices("")).rejects.toMatchObject({
        code: "InvalidInput",
      });
    });
  });
}
