import { expect, type Page } from "@playwright/test";

/**
 * Shared harness for the `synapse` project: specs that drive the real
 * `WebDataLayer` against a LIVE local Synapse (`verification/`'s compose).
 * Extracted verbatim from `e2ee.spec.ts` when `jam-boards.spec.ts` arrived —
 * two copies of a registration/login harness drift, and the drift shows up as
 * one spec flaking on a rate limit the other one learned to retry.
 */

export const SYNAPSE_URL = process.env.E2E_SYNAPSE_URL ?? "http://127.0.0.1:8008";
export const PASSWORD = "e2e-crypto-pass-1";

/**
 * The strong recovery passphrase every fresh e2e user chooses during first-run E2EE
 * setup, exported so specs can recover a SECOND device with it. It clears the shared
 * strength gate (zxcvbn score 4 + the length floor) so `bootstrapEncryption` accepts
 * it — a weak passphrase is rejected `InvalidInput` at the data-layer boundary. NO
 * "PIN": this is a passphrase-derived Secret Storage key, never a short numeric code.
 */
export const RECOVERY_PASSPHRASE = "correct horse battery staple vault 7";

export async function synapseReachable(): Promise<boolean> {
  try {
    const resp = await fetch(`${SYNAPSE_URL}/_matrix/client/versions`, {
      signal: AbortSignal.timeout(2_000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/**
 * POST JSON to Synapse, retrying on 429 (rate-limited) — honoring `retry_after_ms` when the
 * server sends it. Synapse rate-limits registration/login, which bursts when several test
 * accounts are created close together; this keeps the assertions from flaking on it.
 */
export async function synapsePost(path: string, body: object): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(`${SYNAPSE_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (resp.status !== 429 || attempt >= 8) return resp;
    const retryAfter = ((await resp.json().catch(() => ({}))) as { retry_after_ms?: number })
      .retry_after_ms;
    await new Promise((r) => setTimeout(r, Math.min(retryAfter ?? 500 * 2 ** attempt, 8_000)));
  }
}

/** Register a fresh account (open registration; handles the m.login.dummy UIA round-trip). */
export async function registerUser(username: string): Promise<void> {
  const post = (body: object) => synapsePost("/_matrix/client/v3/register", body);
  const first = await post({ username, password: PASSWORD });
  if (first.ok) return;
  const challenge = (await first.json()) as { session?: string };
  if (first.status !== 401 || typeof challenge.session !== "string") {
    throw new Error(`registration failed: HTTP ${String(first.status)}`);
  }
  const second = await post({
    username,
    password: PASSWORD,
    auth: { type: "m.login.dummy", session: challenge.session },
  });
  if (!second.ok)
    throw new Error(`registration (dummy auth) failed: HTTP ${String(second.status)}`);
}

/**
 * A SECOND, independent session (its own device) — its `token` drives read-only server
 * verification, and `userId` is the account's full `@user:server` mxid (for inviting).
 */
export async function loginViaApi(username: string): Promise<{ token: string; userId: string }> {
  const resp = await synapsePost("/_matrix/client/v3/login", {
    type: "m.login.password",
    identifier: { type: "m.id.user", user: username },
    password: PASSWORD,
  });
  if (!resp.ok) throw new Error(`api login failed: HTTP ${String(resp.status)}`);
  const data = (await resp.json()) as { access_token: string; user_id: string };
  return { token: data.access_token, userId: data.user_id };
}

/**
 * The account's CURRENT key-backup version (server-side identifier), or null when no
 * backup exists. Account-wide, so any authenticated session's `token` can read it.
 * The migration spec records this across a `changeRecoveryPassphrase` rotation: a
 * NON-destructive rotation (`setupNewKeyBackup: false`) re-encrypts the backup
 * decryption key to the new Secret Storage key WITHOUT resetting the backup, so the
 * version must be UNCHANGED — a fresh bootstrap would instead reset it (new version),
 * deleting every prior version. Unchanged version == the backup (and its history) survived.
 */
export async function keyBackupVersion(token: string): Promise<string | null> {
  const resp = await fetch(`${SYNAPSE_URL}/_matrix/client/v3/room_keys/version`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!resp.ok) return null;
  const data = (await resp.json()) as { version?: string };
  return data.version ?? null;
}

/**
 * True once the account's key backup holds at least one room session — i.e. the
 * megolm key for an already-sent encrypted message has been UPLOADED to the backup.
 * The recovery specs poll this before a fresh device recovers: backing up a session
 * is asynchronous, so without this gate the new device recovers cross-signing but
 * shows "can't be shown (no keys)" for history sent moments earlier. Once the session
 * is in the backup, restoring it on the new device deterministically decrypts history.
 */
export async function backupHasSessions(token: string): Promise<boolean> {
  const version = await keyBackupVersion(token);
  if (version === null) return false;
  const resp = await fetch(
    `${SYNAPSE_URL}/_matrix/client/v3/room_keys/keys?version=${encodeURIComponent(version)}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (!resp.ok) return false;
  const data = (await resp.json()) as {
    rooms?: Record<string, { sessions?: Record<string, unknown> }>;
  };
  return Object.values(data.rooms ?? {}).some(
    (room) => Object.keys(room.sessions ?? {}).length > 0,
  );
}

/** Fill the sign-in form for `username` (PASSWORD) against the live Synapse and submit. */
async function fillSignIn(page: Page, username: string): Promise<void> {
  await page.goto("/");
  await page.getByLabel(/server url/i).fill(SYNAPSE_URL);
  await page.getByLabel(/username/i).fill(username);
  await page.getByLabel(/password/i).fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
}

/**
 * Register a fresh user, sign in through the real UI, and complete first-run E2EE
 * setup by choosing the strong {@link RECOVERY_PASSPHRASE} in PassphraseSetupDialog —
 * landing on the Home shell. Returns the username; the passphrase is the shared
 * constant, so a caller can recover a second device with {@link RECOVERY_PASSPHRASE}.
 *
 * The "Create a recovery passphrase" surface IS the crypto proof: it only appears once
 * the WASM crypto stack initialized in-browser AND the passphrase-derived Secret
 * Storage bootstrap ran against the server (needsBootstrap), so every test rides
 * through it. We acknowledge without revealing the base58 escrow — the everyday path
 * just remembers the passphrase (the escrow lives behind an "Advanced" disclosure).
 */
export async function signInFreshUser(page: Page): Promise<string> {
  const username = `e2e-crypto-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  await registerUser(username);
  await fillSignIn(page, username);

  const setup = page.getByRole("dialog", { name: "Create a recovery passphrase" });
  await expect(setup).toBeVisible({ timeout: 90_000 });
  await setup.getByLabel("Recovery passphrase", { exact: true }).fill(RECOVERY_PASSPHRASE);
  await setup.getByLabel("Confirm recovery passphrase").fill(RECOVERY_PASSPHRASE);
  await setup.getByRole("button", { name: /^create passphrase$/i }).click();
  // On success the dialog swaps to the escrow/"Done" view; the passphrase-derived
  // bootstrap ran against the server, so give it a generous budget.
  const done = setup.getByRole("button", { name: /^done$/i });
  await expect(done).toBeVisible({ timeout: 90_000 });
  await done.click();

  await expect(page.getByRole("heading", { name: "Direct messages" })).toBeVisible({
    timeout: 30_000,
  });
  return username;
}

/**
 * Sign an ALREADY-registered user into a fresh browser context through the real UI —
 * no registration, no passphrase setup. On a new device the account's E2EE is already
 * set up, so the caller then drives RecoveryKeyEntryDialog to recover with the
 * recovery passphrase. Resolves once the sign-in request has been submitted.
 */
export async function signIn(page: Page, username: string): Promise<void> {
  await fillSignIn(page, username);
}
