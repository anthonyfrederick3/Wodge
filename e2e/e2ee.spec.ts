import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  RECOVERY_PASSPHRASE,
  SYNAPSE_URL,
  backupHasSessions,
  keyBackupVersion,
  loginViaApi,
  signIn,
  signInFreshUser,
  synapseReachable,
} from "./synapse";

/**
 * Browser E2EE regression net (audit follow-up): M5's crypto was once dead in
 * every real browser for a whole milestone — Vite's dep pre-bundling broke the
 * crypto WASM's `new URL(..., import.meta.url)` — while all Node-side tests
 * stayed green, because only a browser loads the WASM the way a browser does.
 * This spec is the guard: sign in as a FRESH user against a real Synapse in
 * real Chromium and assert the E2EE bootstrap completed — the first-run "Create a
 * recovery passphrase" surface only appears when the crypto stack initialized
 * in-browser AND the passphrase-derived Secret Storage bootstrap ran against the
 * server. Beyond the smoke test, this file drives the full recovery lifecycle: a
 * fresh device recovering with the passphrase, and the dangerous rotation migration
 * (`changeRecoveryPassphrase`) that must preserve the key backup + history while
 * superseding the old passphrase.
 *
 * Needs the throwaway Synapse from `verification/` (open registration) on
 * `E2E_SYNAPSE_URL` (default http://127.0.0.1:8008); skips honestly when it
 * isn't reachable (e.g. CI has no homeserver).
 */

/**
 * Authoritative check that a message body actually landed ON THE SERVER — a fresh
 * `/sync` (independent of the browser's optimistic timeline) whose joined rooms carry
 * an `m.room.message` with that body. This is the real send proof: the web layer returns
 * the optimistic DTO WITHOUT awaiting `/send`, so only the homeserver can confirm the send.
 */
async function messageOnServer(token: string, body: string): Promise<boolean> {
  const resp = await fetch(`${SYNAPSE_URL}/_matrix/client/v3/sync?timeout=0`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!resp.ok) return false;
  const data = (await resp.json()) as {
    rooms?: {
      join?: Record<
        string,
        { timeline?: { events?: { type?: string; content?: { body?: string } }[] } }
      >;
    };
  };
  return Object.values(data.rooms?.join ?? {}).some((room) =>
    (room.timeline?.events ?? []).some(
      (e) => e.type === "m.room.message" && e.content?.body === body,
    ),
  );
}

/**
 * What the SERVER holds for a message sent to an ENCRYPTED room, over a keyless session:
 *  - "leaked"    — a plaintext m.room.message with our body reached the server (encryption FAILED),
 *  - "encrypted" — the server has an m.room.encrypted event and NO plaintext (the E2EE guarantee),
 *  - "absent"    — not synced yet (keep polling).
 * "leaked" is deliberately distinct from "absent" so a broken-encryption run fails loudly (poll
 * never reaches "encrypted") instead of timing out ambiguously.
 */
async function encryptedSendOnServer(
  token: string,
  body: string,
): Promise<"leaked" | "encrypted" | "absent"> {
  const resp = await fetch(`${SYNAPSE_URL}/_matrix/client/v3/sync?timeout=0`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!resp.ok) return "absent";
  const data = (await resp.json()) as {
    rooms?: {
      join?: Record<
        string,
        { timeline?: { events?: { type?: string; content?: { body?: string } }[] } }
      >;
    };
  };
  const events = Object.values(data.rooms?.join ?? {}).flatMap(
    (room) => room.timeline?.events ?? [],
  );
  if (events.some((e) => e.type === "m.room.message" && e.content?.body === body)) return "leaked";
  if (events.some((e) => e.type === "m.room.encrypted")) return "encrypted";
  return "absent";
}

/**
 * Create an ENCRYPTED channel through the real UI and return its name. Uses the
 * current shell's "Add channel to Channels" affordance ("Add channel" dialog →
 * NewRoomForm). The "Encrypt this room" toggle is disabled until the account's E2EE
 * is fully ready, so waiting for it to enable also proves the passphrase bootstrap
 * reached "usable".
 */
async function createEncryptedRoom(page: Page): Promise<string> {
  const roomName = `e2e-enc-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  await page.getByRole("button", { name: "Add channel to Channels" }).click();
  const dialog = page.getByRole("dialog", { name: "Add channel" });
  await dialog.getByRole("textbox", { name: "Channel name" }).fill(roomName);
  const encrypt = dialog.getByRole("checkbox", { name: /encrypt this room/i });
  await expect(encrypt).toBeEnabled({ timeout: 30_000 });
  await encrypt.check();
  await dialog.getByRole("button", { name: "Create channel" }).click();
  await expect(page.getByRole("heading", { name: roomName })).toBeVisible({ timeout: 30_000 });
  return roomName;
}

/** Send a message in the currently-open room and wait for its optimistic echo. */
async function sendMessage(page: Page, body: string): Promise<void> {
  const composer = page.getByPlaceholder(/type a message/i);
  await composer.fill(body);
  await composer.press("Enter");
  await expect(page.getByText(body)).toBeVisible({ timeout: 15_000 });
}

/**
 * Open a room from the sidebar list by name and confirm its RoomView header — then
 * assert `body` is decrypted and visible (the real "read encrypted history" proof on
 * a device whose keys came only from key-backup restore).
 */
async function readHistory(page: Page, roomName: string, body: string): Promise<void> {
  const roomButton = page.getByRole("button", { name: roomName });
  await expect(roomButton).toBeVisible({ timeout: 60_000 });
  await roomButton.click();
  await expect(page.getByRole("heading", { name: roomName })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(body)).toBeVisible({ timeout: 60_000 });
}

/**
 * Type `passphrase` into RecoveryKeyEntryDialog and submit. Returns the dialog
 * locator so the caller can assert success (it becomes hidden) or rejection (it
 * stays open with the "didn't work" error) — the data layer accepts a passphrase OR
 * the base58 escrow through this one field.
 */
async function submitRecoveryPassphrase(page: Page, passphrase: string): Promise<Locator> {
  const dialog = page.getByRole("dialog", { name: "Restore your encrypted messages" });
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  await dialog.getByLabel("Recovery passphrase", { exact: true }).fill(passphrase);
  await dialog.getByRole("button", { name: /^restore$/i }).click();
  return dialog;
}

test.describe("browser E2EE against a real Synapse", () => {
  let synapseUp = false;
  test.beforeAll(async () => {
    synapseUp = await synapseReachable();
  });

  test.beforeEach(() => {
    test.skip(
      !synapseUp,
      `no Synapse at ${SYNAPSE_URL} — start verification/'s compose to run this`,
    );
    // Crypto WASM load + initial sync + invisible bootstrap over a dev server: generous budget.
    test.setTimeout(180_000);
  });

  test("first login bootstraps crypto in-browser and surfaces the recovery-passphrase setup once", async ({
    page,
  }) => {
    // The whole assertion lives in signInFreshUser: the "Create a recovery passphrase"
    // surface only appears when the browser crypto stack came up and the
    // passphrase-derived bootstrap ran against the live server, and completing it
    // (choose + confirm the passphrase, acknowledge) lands us on the signed-in shell.
    await signInFreshUser(page);
  });

  test("creates a room and a sent message round-trips through the real homeserver", async ({
    page,
  }) => {
    const username = await signInFreshUser(page);

    // Create a room through the real UI. `createRoom` is a real /createRoom call, and the
    // room header only renders once the SDK has the room from the server sync — so this
    // reaching the RoomView proves the create round-tripped, not an optimistic stub.
    const roomName = `e2e-room-${Date.now().toString(36)}`;
    await page.getByRole("button", { name: /add channel to channels/i }).click();
    await page.getByRole("dialog").getByRole("textbox", { name: "Channel name" }).fill(roomName);
    await page.getByRole("button", { name: "Create channel" }).click();
    await expect(page.getByRole("heading", { name: roomName })).toBeVisible({ timeout: 30_000 });

    // Send a message → the optimistic echo renders.
    const body = `hello from e2e ${Date.now().toString(36)}`;
    const composer = page.getByPlaceholder(/type a message/i);
    await composer.fill(body);
    await composer.press("Enter");
    await expect(page.getByText(body)).toBeVisible({ timeout: 15_000 });

    // AUTHORITATIVE send proof: the web layer returns the optimistic DTO WITHOUT awaiting /send,
    // and the "Sending…" indicator is hidden for the first 2s — so the browser echo alone proves
    // nothing about the server. Poll Synapse itself (a second, independent session) until the
    // event appears in its sync. (A reload can't prove this either: the web session is memory-only
    // by IL-4 design, so reloading signs out — that's the native stay-signed-in path, Tauri spike.)
    const { token: verifyToken } = await loginViaApi(username);
    await expect
      .poll(() => messageOnServer(verifyToken, body), { timeout: 30_000, intervals: [500, 1_000] })
      .toBe(true);
  });

  test("encrypted-room message is stored as ciphertext — the server can't read it", async ({
    page,
  }) => {
    // The mission-critical guarantee: E2EE hides CUI content from the homeserver. This proves it
    // end-to-end in a real browser — the sender reads its own message (local decrypt works), while
    // an independent server session sees only m.room.encrypted, never the plaintext.
    const username = await signInFreshUser(page);

    // Create a room WITH the encrypt toggle. It's disabled until the account's E2EE is fully ready
    // (just bootstrapped above), so wait for it to enable before checking — proves the invisible
    // setup reached "usable", not merely "crypto loaded".
    const roomName = `e2e-enc-${Date.now().toString(36)}`;
    await page.getByRole("button", { name: /add channel to channels/i }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Channel name" }).fill(roomName);
    const encryptToggle = dialog.getByRole("checkbox", { name: /encrypt this room/i });
    await expect(encryptToggle).toBeEnabled({ timeout: 30_000 });
    await encryptToggle.check();
    await page.getByRole("button", { name: "Create channel" }).click();
    await expect(page.getByRole("heading", { name: roomName })).toBeVisible({ timeout: 30_000 });

    // Send an encrypted message → the SENDER decrypts + renders its own plaintext (local round-trip).
    const body = `secret from e2e ${Date.now().toString(36)}`;
    const composer = page.getByPlaceholder(/type a message/i);
    await composer.fill(body);
    await composer.press("Enter");
    await expect(page.getByText(body)).toBeVisible({ timeout: 15_000 });

    // AUTHORITATIVE encryption proof: an independent, keyless server session must see
    // m.room.encrypted and NEVER the plaintext. "leaked" (plaintext on the server) can't reach
    // "encrypted", so a broken-encryption regression fails loudly rather than passing.
    const { token: verifyToken } = await loginViaApi(username);
    await expect
      .poll(() => encryptedSendOnServer(verifyToken, body), {
        timeout: 30_000,
        intervals: [500, 1_000],
      })
      .toBe("encrypted");
  });

  test("a second user in the room decrypts the sender's encrypted message", async ({
    browser,
  }, testInfo) => {
    // The full E2EE round-trip that matters most: not just "the server can't read it", but that the
    // INTENDED recipient CAN. Two independent browser sessions — Alice invites Bob to an encrypted
    // room, and Bob's browser decrypts + renders Alice's plaintext (Megolm key sharing across
    // devices, all in real Chromium against the live server). ~4 min budget: two bootstraps + a join
    // + key sharing over a dev server.
    test.skip(!synapseUp, `no Synapse at ${SYNAPSE_URL}`);
    test.setTimeout(240_000);
    // Manually-created contexts DON'T inherit the project's `use.baseURL` (that's applied to the
    // auto-created page/context fixtures), so `page.goto("/")` in signInFreshUser needs it passed
    // explicitly — else it fails wherever the config's REAL_URL isn't the ambient default.
    const baseURL = testInfo.project.use.baseURL;
    const ctxA = await browser.newContext({ baseURL });
    const ctxB = await browser.newContext({ baseURL });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    try {
      // Bob signs in FIRST so his device keys are on the server before Alice invites + sends.
      const bob = await signInFreshUser(pageB);
      const { userId: bobMxid } = await loginViaApi(bob);
      const alice = await signInFreshUser(pageA);
      expect(alice).not.toBe(bob);

      // Alice creates an ENCRYPTED room inviting Bob.
      const roomName = `e2e-2user-${Date.now().toString(36)}`;
      await pageA.getByRole("button", { name: /add channel to channels/i }).click();
      const dialog = pageA.getByRole("dialog");
      await dialog.getByRole("textbox", { name: "Channel name" }).fill(roomName);
      await dialog.getByRole("combobox", { name: "Invite people" }).fill(bobMxid);
      const encrypt = dialog.getByRole("checkbox", { name: /encrypt this room/i });
      await expect(encrypt).toBeEnabled({ timeout: 30_000 });
      await encrypt.check();
      await pageA.getByRole("button", { name: "Create channel" }).click();
      await expect(pageA.getByRole("heading", { name: roomName })).toBeVisible({ timeout: 30_000 });

      // Bob accepts the invite → lands in the room.
      const accept = pageB.getByRole("button", { name: /^accept$/i });
      await expect(accept).toBeVisible({ timeout: 60_000 });
      await accept.click();

      // Wait until Alice's client has SYNCED Bob's join (the room HEADER shows 2 members) — so her
      // send shares the Megolm session to Bob's device rather than firing before she knows he's
      // there. The header's "End-to-end encrypted" suffix also confirms the room is encrypted.
      await expect(pageA.getByText(/2 members.*End-to-end encrypted/i)).toBeVisible({
        timeout: 60_000,
      });

      // Alice sends; Bob's browser must DECRYPT it (not a 🔒 "can't be shown" placeholder).
      const body = `shared secret ${Date.now().toString(36)}`;
      const composer = pageA.getByPlaceholder(/type a message/i);
      await composer.fill(body);
      await composer.press("Enter");
      await expect(pageA.getByText(body)).toBeVisible({ timeout: 15_000 });
      await expect(pageB.getByText(body)).toBeVisible({ timeout: 60_000 });
      // Belt-and-braces: Bob is NOT seeing an undecryptable placeholder.
      await expect(pageB.getByText(/can’t be shown|can't be shown/i)).toHaveCount(0);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  // ─── Spec A — fresh setup + recover ────────────────────────────────────────
  test("fresh setup: a new device recovers with the recovery passphrase and reads encrypted history", async ({
    browser,
  }, testInfo) => {
    // Two bootstraps? No — one setup + one key-backup restore, over a dev server.
    test.skip(!synapseUp, `no Synapse at ${SYNAPSE_URL}`);
    test.setTimeout(300_000);
    // Manually-created contexts DON'T inherit the project's `use.baseURL`, so pass it.
    const baseURL = testInfo.project.use.baseURL;
    const ctx1 = await browser.newContext({ baseURL });
    const ctx2 = await browser.newContext({ baseURL });
    const page1 = await ctx1.newPage();
    const page2 = await ctx2.newPage();
    try {
      // Device 1: fresh setup chooses RECOVERY_PASSPHRASE, then an encrypted room + a
      // message — establishing a key backup that holds encrypted history.
      const username = await signInFreshUser(page1);
      const roomName = await createEncryptedRoom(page1);
      const body = `history before recovery ${Date.now().toString(36)}`;
      await sendMessage(page1, body);

      // Gate on the megolm session reaching the key backup BEFORE the fresh device
      // recovers — backing up a session is asynchronous, so without this the new
      // device recovers cross-signing yet shows "can't be shown (no keys)" for this
      // message. Once it's backed up, the restore below deterministically decrypts it.
      const { token } = await loginViaApi(username);
      await expect
        .poll(() => backupHasSessions(token), { timeout: 90_000, intervals: [1_000, 2_000, 3_000] })
        .toBe(true);

      // Device 2: a brand-new context signs in as the SAME user. The account is set up
      // but this device isn't → the restore dialog appears. Recover with the passphrase
      // (NOT the base58 escrow — the everyday path the whole migration is built around).
      await signIn(page2, username);
      const restore = await submitRecoveryPassphrase(page2, RECOVERY_PASSPHRASE);
      await expect(restore).toBeHidden({ timeout: 90_000 });

      // The recovered device decrypts the history sent before it ever held the keys.
      await readHistory(page2, roomName, body);
    } finally {
      await ctx1.close();
      await ctx2.close();
    }
  });

  // ─── Spec B — the migration (the risky path): changeRecoveryPassphrase ─────
  test("migration: changeRecoveryPassphrase keeps the key backup + history and supersedes the old passphrase", async ({
    browser,
  }, testInfo) => {
    test.skip(!synapseUp, `no Synapse at ${SYNAPSE_URL}`);
    test.setTimeout(360_000);
    const baseURL = testInfo.project.use.baseURL;
    const ctx1 = await browser.newContext({ baseURL });
    const ctx2 = await browser.newContext({ baseURL });
    const page1 = await ctx1.newPage();
    const page2 = await ctx2.newPage();
    // A second strong passphrase that also clears the strength gate.
    const newPassphrase = "trombone dachshund lantern quartz meadow 3";
    try {
      // Device 1: an established account — passphrase-derived 4S + a key backup with
      // encrypted history (the risky migration's starting state).
      const username = await signInFreshUser(page1);
      const roomName = await createEncryptedRoom(page1);
      const body = `history before rotation ${Date.now().toString(36)}`;
      await sendMessage(page1, body);

      // Record the key-backup version from an INDEPENDENT server session — the real
      // backup-survival proof. A non-destructive rotation re-encrypts the backup key to
      // the new Secret Storage key WITHOUT resetting the backup, so the version must be
      // unchanged; a fresh bootstrap would reset it (new version), deleting history.
      const { token } = await loginViaApi(username);
      const versionBefore = await keyBackupVersion(token);
      expect(versionBefore).not.toBeNull();

      // Ensure the megolm session is in the backup BEFORE we rotate — the rotation
      // preserves the backup's sessions, so the fresh device recovering with the NEW
      // passphrase can then decrypt this history (not just cross-sign).
      await expect
        .poll(() => backupHasSessions(token), { timeout: 90_000, intervals: [1_000, 2_000, 3_000] })
        .toBe(true);

      // Settings → "Change recovery passphrase" → rotate to the NEW passphrase.
      await page1.getByRole("button", { name: "Account menu" }).click();
      await page1.getByRole("menuitem", { name: "Settings" }).click();
      const settings = page1.getByRole("dialog", { name: "Settings" });
      await settings.getByRole("button", { name: "Change recovery passphrase" }).click();
      await settings.getByLabel("Recovery passphrase", { exact: true }).fill(newPassphrase);
      await settings.getByLabel("Confirm recovery passphrase").fill(newPassphrase);
      await settings.getByRole("button", { name: /^change passphrase$/i }).click();
      await expect(settings.getByText("Your recovery passphrase was changed.")).toBeVisible({
        timeout: 120_000,
      });

      // Assertion 1 — the backup SURVIVED: the version is unchanged (rotation preserved
      // the backup, only re-encrypting its key), proving setupNewKeyBackup:false.
      const versionAfter = await keyBackupVersion(token);
      expect(versionAfter).toBe(versionBefore);

      // Assertion 2 — history still readable in the SAME session after rotation. Close
      // Settings and confirm the message the device already had is still decrypted.
      await settings.getByRole("button", { name: /^done$/i }).click();
      await settings.getByRole("button", { name: "Close" }).click();
      await expect(settings).toBeHidden({ timeout: 15_000 });
      await expect(page1.getByText(body)).toBeVisible({ timeout: 30_000 });

      // Device 2: a fresh context signs in as the same user → the restore dialog appears.
      await signIn(page2, username);

      // Assertion 4 — the OLD passphrase is REJECTED (superseded by the rotation): the
      // default 4S key now derives from the new passphrase, so the old one fails checkKey.
      const restore = await submitRecoveryPassphrase(page2, RECOVERY_PASSPHRASE);
      await expect(restore.getByText(/that passphrase didn.t work/i)).toBeVisible({
        timeout: 60_000,
      });
      await expect(restore).toBeVisible(); // still open — restore did NOT succeed

      // Assertion 3 — the NEW passphrase recovers and reads history.
      await restore.getByLabel("Recovery passphrase", { exact: true }).fill(newPassphrase);
      await restore.getByRole("button", { name: /^restore$/i }).click();
      await expect(restore).toBeHidden({ timeout: 90_000 });
      await readHistory(page2, roomName, body);
    } finally {
      await ctx1.close();
      await ctx2.close();
    }
  });

  // ─── Spec C — failure injection around each rotation stage ─────────────────
  // The engine's staged `rotateToPassphrase` exposes an injectable
  // `onStage("added"|"restored"|"switched")` seam. A REAL browser cannot reach that
  // internal seam, so we deliberately do NOT fake it here. It is exercised
  // deterministically — and each case is mutation-verified — by the UNIT tests in
  // `src/data/web/WebDataLayer.encryption.test.ts` ("aborts at the 'added' stage …",
  // "aborts at the 'restored' stage …", "aborts at the 'switched' stage …"): an abort
  // BEFORE the default switch leaves the OLD passphrase recovering everything with no
  // data loss and the default unchanged, while an abort AFTER the switch leaves the NEW
  // passphrase recovering. A mid-rotation reload can't be asserted cleanly in-browser
  // either — the web session is memory-only by IL-4 design, so a reload signs out — so
  // that variant is intentionally left to the unit suite rather than faked here.
  test.skip("rotation failure injection is covered by WebDataLayer.encryption.test.ts (onStage seam)", () => {
    // Intentionally empty: see the comment above. The browser can't reach the engine's
    // internal onStage seam, so the abort/mutation-verified cases live in the unit suite.
  });
});
