import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";

/**
 * Helpers for driving a real SSO sign-in: Keycloak in front of Synapse.
 *
 * These paths were built long ago and marked "not live-verifiable without an
 * IdP-backed Synapse" — which was true until the dev Keycloak landed. This is
 * what makes them verifiable.
 */

export const KEYCLOAK_URL = process.env.E2E_KEYCLOAK_URL ?? "http://localhost:8081";
export const REALM = "chat-dev";
export const SSO_PASSWORD = "e2e-sso-pass-1";

export async function keycloakReachable(): Promise<boolean> {
  try {
    const r = await fetch(`${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(2_000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function adminToken(): Promise<string> {
  const r = await fetch(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: "admin-cli",
      username: "admin",
      password: "admin",
      grant_type: "password",
    }).toString(),
  });
  if (!r.ok) throw new Error(`keycloak admin login failed: ${String(r.status)}`);
  return ((await r.json()) as { access_token: string }).access_token;
}

/** A fresh IdP account, so each test owns its own Matrix account downstream. */
export async function createIdpUser(username: string): Promise<void> {
  const token = await adminToken();
  const r = await fetch(`${KEYCLOAK_URL}/admin/realms/${REALM}/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      username,
      enabled: true,
      emailVerified: true,
      // All four profile fields, EMAIL INCLUDED. The realm's VERIFY_PROFILE
      // required-action fires on an incomplete profile and parks the popup on a
      // "complete your account" form instead of returning to the app — which
      // presents as the SSO flow silently never finishing.
      email: `${username}@e2e.invalid`,
      firstName: "E2E",
      lastName: "User",
      credentials: [{ type: "password", value: SSO_PASSWORD, temporary: false }],
    }),
  });
  if (!r.ok && r.status !== 409) {
    throw new Error(`keycloak user create failed: ${String(r.status)} ${await r.text()}`);
  }
}

/**
 * Sign in through the IdP, driving the real popup.
 *
 * The app opens the homeserver's SSO redirect in a popup and waits for the
 * callback page to postMessage `{ state, loginToken }` back to the opener — so
 * the test has to drive a second window, not just fill a form.
 */
export async function signInViaSso(page: Page, username: string): Promise<void> {
  await page.goto("/");
  const serverField = page.getByLabel(/server url/i);
  if (await serverField.isVisible().catch(() => false)) {
    await serverField.fill(process.env.E2E_SYNAPSE_URL ?? "http://localhost:8008");
  }

  // Either shape: the per-IdP "Continue with {name}" when discovery returns
  // `ssoIdentityProviders`, or the generic "Sign in with SSO" fallback when it
  // does not. The test is about the FLOW, not which of the two rendered.
  const ssoButton = page.getByRole("button", { name: /continue with|sign in with sso/i }).first();
  await expect(ssoButton).toBeVisible({ timeout: 30_000 });

  const [popup] = await Promise.all([page.waitForEvent("popup"), ssoButton.click()]);
  await popup.waitForLoadState("domcontentloaded");

  // Keycloak's own login form, in the popup — IF it asks. On a SECOND sign-in the
  // IdP still holds its own session cookie and authenticates silently, so there is
  // no form to fill. That is correct single-sign-on behaviour, not a missing page,
  // and a helper that insists on the form fails every repeat login.
  const userField = popup.getByLabel(/username|email/i).first();
  if (await userField.isVisible({ timeout: 10_000 }).catch(() => false)) {
    await userField.fill(username);
    await popup
      .getByLabel(/password/i)
      .first()
      .fill(SSO_PASSWORD);
    await popup
      .getByRole("button", { name: /sign in|log in/i })
      .first()
      .click();
  }

  // Synapse interposes its OWN confirmation between the IdP and the client
  // redirect — "Continuing will grant <origin> access to your account" — because
  // the redirect target is not in `sso.client_whitelist`. A real user clicks it,
  // so the test does too. Without this the popup parks on that page forever and
  // the failure looks like SSO silently never completing.
  const consent = popup.getByRole("button", { name: /^continue$/i }).first();
  const consentLink = popup.getByRole("link", { name: /^continue$/i }).first();
  if (await consent.isVisible({ timeout: 15_000 }).catch(() => false)) {
    await consent.click();
  } else if (await consentLink.isVisible().catch(() => false)) {
    await consentLink.click();
  }

  // The popup closes itself once the callback page has posted the token back.
  await popup.waitForEvent("close", { timeout: 60_000 }).catch(() => undefined);
}

/**
 * Dismiss the message-E2EE prompt when a test is not about encryption.
 *
 * POLLS rather than sampling once. The prompt appears asynchronously after
 * sign-in — sampling at one instant misses it, and it then lands mid-flow and
 * eats the next click, which presents as an unrelated element being "not
 * visible". `waitMs` is how long to give it before deciding it is not coming.
 */
export async function dismissRecoveryPrompt(page: Page, waitMs = 15_000): Promise<boolean> {
  const dialog = page.getByRole("dialog", { name: /recovery passphrase/i });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await dialog.isVisible().catch(() => false)) {
      await dialog
        .getByRole("button", { name: /^not now$/i })
        .click()
        .catch(() => undefined);
      await dialog.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => undefined);
      return true;
    }
    await page.waitForTimeout(500);
  }
  return false;
}

/** Devices Synapse currently holds for a user. Read with the dev admin account. */
export async function deviceCount(userId: string): Promise<number> {
  const hs = process.env.E2E_SYNAPSE_URL ?? "http://localhost:8008";
  const login = await fetch(`${hs}/_matrix/client/v3/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "m.login.password",
      identifier: { type: "m.id.user", user: "admin" },
      password: "admin",
    }),
  });
  if (!login.ok) throw new Error(`admin login failed: ${String(login.status)}`);
  const { access_token } = (await login.json()) as { access_token: string };
  const r = await fetch(`${hs}/_synapse/admin/v2/users/${encodeURIComponent(userId)}/devices`, {
    headers: { authorization: `Bearer ${access_token}` },
  });
  if (!r.ok) throw new Error(`device list failed: ${String(r.status)}`);
  return ((await r.json()) as { total: number }).total;
}
