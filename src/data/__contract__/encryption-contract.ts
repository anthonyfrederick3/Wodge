import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/**
 * A passphrase that clears the strength policy (zxcvbn score >= 4 + length >= 12)
 * — shared by every "strong" case so the gate accepts it.
 */
const STRONG_PASSPHRASE = "correct horse battery staple vault 7";
/** A DISTINCT strong passphrase used as the rotation target. */
const ROTATED_PASSPHRASE = "trombone giraffe velvet harbor lantern 9";
/** Fails the strength policy (too short + guessable) — the gate must reject it. */
const WEAK_PASSPHRASE = "weak";

/** Harness for the encryption contract. */
export interface EncryptionHarness {
  /** A freshly built, signed-out layer (for the signed-out assertions). */
  layer: MatrixDataLayer;
  /**
   * A signed-in layer with crypto available but NOT yet bootstrapped, for
   * exercising bootstrapEncryption. Async because the Web layer must log in
   * first. Required — every adapter provides it.
   */
  bootstrappable: () => Promise<MatrixDataLayer>;
  /**
   * A signed-in layer whose account is set up server-side but THIS device isn't
   * (`needsRecovery`), plus a recovery code valid for it — for exercising
   * `restoreEncryption`. Required — every adapter provides it.
   */
  restorable: () => Promise<{ layer: MatrixDataLayer; recoveryKey: string }>;
  /**
   * Whether this adapter enforces the strength gate on passphrase-derived
   * BOOTSTRAP. In-memory and Web (Task 3) both do, so their weak-bootstrap case
   * RUNS; an adapter without it SKIPS that case (never silently omits it).
   */
  passphraseReady: boolean;
  /**
   * Whether this adapter has `changeRecoveryPassphrase` ROTATION wired. In-memory
   * models it now; the Web adapter's staged rotation lands in Task 4a, so its
   * rotation cases stay SKIPPED until then (bootstrap is already wired in Task 3).
   */
  rotationReady: boolean;
}

/**
 * Reusable encryption-state contract. The shared guarantee both layers make
 * before any crypto is initialized: a freshly constructed (signed-out) layer
 * reports E2EE as unavailable and `getEncryptionState` never throws.
 *
 * The impl-specific "available" path (real Rust-crypto init for Web) is covered
 * by `WebDataLayer.encryption.test.ts` and the real-Synapse integration suite,
 * not here — the in-memory layer has no crypto engine, so a shared "available"
 * assertion would test nothing real.
 */
export function describeEncryptionContract(
  name: string,
  makeHarness: () => EncryptionHarness,
): void {
  describe(`${name} — encryption contract`, () => {
    // Passphrase-derived bootstrap cases run where the strength gate is wired
    // (in-memory + Web now, Task 3); rotation cases run only where
    // changeRecoveryPassphrase is wired (in-memory now; Web in Task 4a).
    const { passphraseReady, rotationReady } = makeHarness();
    const passphraseIt = passphraseReady ? it : it.skip;
    const rotationIt = rotationReady ? it : it.skip;

    it("reports encryption unavailable when signed out", async () => {
      const { layer } = makeHarness();
      await expect(layer.getEncryptionState()).resolves.toEqual({
        available: false,
        crossSigningReady: false,
        keyBackupEnabled: false,
        needsRecovery: false,
      });
    });

    it("bootstrapEncryption rejects when signed out (no crypto/session)", async () => {
      const { layer } = makeHarness();
      await expect(layer.bootstrapEncryption(STRONG_PASSPHRASE)).rejects.toMatchObject({
        code: "Unsupported",
      });
    });

    it("bootstrapEncryption with a strong passphrase sets up cross-signing + key backup and returns the escrow key", async () => {
      const { bootstrappable } = makeHarness();
      const layer = await bootstrappable();

      // First run: returns the escrow key to show once, and makes E2EE ready.
      const first = await layer.bootstrapEncryption(STRONG_PASSPHRASE);
      expect(first.recoveryKey).toBeTruthy();
      const after = await layer.getEncryptionState();
      expect(after.crossSigningReady).toBe(true);
      expect(after.keyBackupEnabled).toBe(true);

      // Idempotent: a second run changes nothing and returns no key.
      const second = await layer.bootstrapEncryption(STRONG_PASSPHRASE);
      expect(second.recoveryKey).toBeNull();
    });

    passphraseIt(
      "bootstrapEncryption with a weak passphrase is rejected before any setup",
      async () => {
        const { bootstrappable } = makeHarness();
        const layer = await bootstrappable();
        await expect(layer.bootstrapEncryption(WEAK_PASSPHRASE)).rejects.toMatchObject({
          code: "InvalidInput",
        });
        // The weak attempt set nothing up.
        expect((await layer.getEncryptionState()).crossSigningReady).toBe(false);
      },
    );

    rotationIt("changeRecoveryPassphrase with a weak passphrase is rejected", async () => {
      const { bootstrappable } = makeHarness();
      const layer = await bootstrappable();
      await layer.bootstrapEncryption(STRONG_PASSPHRASE);
      await expect(layer.changeRecoveryPassphrase(WEAK_PASSPHRASE)).rejects.toMatchObject({
        code: "InvalidInput",
      });
    });

    rotationIt(
      "changeRecoveryPassphrase rotates: the old key stops restoring, the new one restores",
      async () => {
        const { bootstrappable } = makeHarness();
        const layer = await bootstrappable();

        const boot = await layer.bootstrapEncryption(STRONG_PASSPHRASE);
        const oldKey = boot.recoveryKey;
        expect(oldKey).toBeTruthy();

        const rotated = await layer.changeRecoveryPassphrase(ROTATED_PASSPHRASE);
        expect(rotated.recoveryKey).toBeTruthy();
        // A NEW escrow — distinct from the superseded one.
        expect(rotated.recoveryKey).not.toBe(oldKey);

        // The single old-key rule: the previous key no longer restores.
        await expect(layer.restoreEncryption(oldKey ?? "")).rejects.toMatchObject({
          code: "InvalidInput",
        });
        // The new escrow does.
        await expect(layer.restoreEncryption(rotated.recoveryKey ?? "")).resolves.toBeUndefined();
      },
    );

    it("restoreEncryption makes a needs-recovery device usable with the recovery code", async () => {
      const { restorable } = makeHarness();
      const { layer, recoveryKey } = await restorable();

      // Precondition: account set up server-side, but this device can't use it yet.
      expect((await layer.getEncryptionState()).needsRecovery).toBe(true);

      await layer.restoreEncryption(recoveryKey);

      const after = await layer.getEncryptionState();
      expect(after.crossSigningReady).toBe(true);
      expect(after.needsRecovery).toBe(false);
    });

    it("restoreEncryption rejects when signed out", async () => {
      const { layer } = makeHarness();
      await expect(layer.restoreEncryption("EsSomeKey")).rejects.toMatchObject({
        code: "Unsupported",
      });
    });

    it("resetEncryption is unsupported before any destructive reset flow", async () => {
      const { bootstrappable } = makeHarness();
      const layer = await bootstrappable();

      await expect(layer.resetEncryption("correct horse battery")).rejects.toMatchObject({
        code: "Unsupported",
      });
      const after = await layer.getEncryptionState();
      expect(after.crossSigningReady).toBe(false);
    });

    it("resetEncryption rejects when signed out", async () => {
      const { layer } = makeHarness();
      await expect(layer.resetEncryption("pw")).rejects.toMatchObject({ code: "Unsupported" });
    });

    it("logout resets encryption state (no leak into the next session)", async () => {
      const { bootstrappable } = makeHarness();
      const layer = await bootstrappable();
      await layer.bootstrapEncryption(STRONG_PASSPHRASE);
      expect((await layer.getEncryptionState()).crossSigningReady).toBe(true);

      await layer.logout();
      await expect(layer.getEncryptionState()).resolves.toEqual({
        available: false,
        crossSigningReady: false,
        keyBackupEnabled: false,
        needsRecovery: false,
      });
    });
  });
}
