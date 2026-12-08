import { test, expect } from "@playwright/test";
import { synapseReachable } from "./synapse";
import {
  createIdpUser,
  deviceCount,
  dismissRecoveryPrompt,
  keycloakReachable,
  signInViaSso,
} from "./sso";

/**
 * SSO, end to end: the real app, a real Synapse, and a real Keycloak in front of it.
 *
 * These paths shipped long ago and the ROADMAP carried them as "not live-verifiable
 * without an IdP-backed Synapse" — true until the dev IdP landed. This is the
 * verification, and it is deliberately the SLOW kind: a real popup, a real IdP form,
 * a real token exchange.
 *
 * Self-skips when either service is missing, like the rest of the suite, so
 * `npm run e2e` stays green on a machine running neither.
 *
 * NOT here: the Tauri loopback redirect. That one replaces the popup with a system
 * browser and an RFC 8252 loopback listener in Rust, so it needs the desktop build
 * and cannot be driven from a page context. It stays unverified and the ROADMAP
 * says so.
 */

const uniq = () =>
  `e2e-sso-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;

let ready = false;
test.beforeAll(async () => {
  ready = (await synapseReachable()) && (await keycloakReachable());
});
test.beforeEach(() => {
  test.skip(!ready, "needs a live Synapse + Keycloak (docker compose up -d synapse keycloak)");
});

test.describe.configure({ mode: "serial" });

test.describe("SSO sign-in", () => {
  test("signs in through the IdP and lands in the app", async ({ page }) => {
    const user = uniq();
    await createIdpUser(user);
    await signInViaSso(page, user);

    await expect(page.getByRole("heading", { name: "Direct messages" })).toBeVisible({
      timeout: 60_000,
    });
    // The account was provisioned BY the IdP, so the MXID follows its localpart.
    await expect(page.getByText(`@${user}:`, { exact: false })).toBeVisible({ timeout: 30_000 });
  });

  /**
   * MSC3967 lets the FIRST cross-signing upload happen with no user-interactive
   * auth, which is what makes E2EE invisible for an SSO account — there is no
   * password to re-enter. If this ever regresses the user is dead-ended: no
   * password, and a UIA challenge they cannot satisfy.
   */
  test("bootstraps E2EE over SSO without dead-ending on a password challenge", async ({ page }) => {
    const user = uniq();
    await createIdpUser(user);
    await signInViaSso(page, user);
    await expect(page.getByRole("heading", { name: "Direct messages" })).toBeVisible({
      timeout: 60_000,
    });

    const dialog = page.getByRole("dialog", { name: /recovery passphrase/i });
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await dialog
      .getByLabel("Recovery passphrase", { exact: true })
      .fill("e2e sso vault passphrase 9");
    await dialog.getByLabel("Confirm recovery passphrase").fill("e2e sso vault passphrase 9");
    await dialog.getByRole("button", { name: /^create passphrase$/i }).click();

    // Reaching the escrow view means cross-signing uploaded and secret storage was
    // written — for an account with no password at all.
    await expect(dialog.getByRole("button", { name: /^done$/i })).toBeVisible({ timeout: 120_000 });
    await expect(dialog.getByText(/password/i)).toHaveCount(0);
  });

  /**
   * Device-reuse-on-SSO: a repeat sign-in must land on the SAME device, or the
   * account accretes one device per login and E2EE has to be re-established every
   * time. The per-server `sso-hint` is what carries this.
   *
   * Asserted through Synapse's device list rather than anything in the page: the
   * web build holds its token in memory ONLY (IL-4), so a reload is a sign-out by
   * design and proves nothing about device identity. Two real sign-ins, one device.
   */
  test("reuses the same device across two SSO sign-ins", async ({ page }) => {
    const user = uniq();
    await createIdpUser(user);

    await signInViaSso(page, user);
    await expect(page.getByRole("heading", { name: "Direct messages" })).toBeVisible({
      timeout: 60_000,
    });
    await dismissRecoveryPrompt(page);
    const userId = `@${user}:localhost`;
    expect(await deviceCount(userId)).toBe(1);

    // Sign out through the UI, then sign in again through the IdP.
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("menuitem", { name: /^sign out$/i }).click();
    await expect(
      page.getByRole("button", { name: /continue with|sign in with sso/i }).first(),
    ).toBeVisible({ timeout: 60_000 });

    await signInViaSso(page, user);
    await expect(page.getByRole("heading", { name: "Direct messages" })).toBeVisible({
      timeout: 60_000,
    });

    // The point of the whole feature: still ONE device, not two.
    expect(await deviceCount(userId)).toBe(1);
  });
});
