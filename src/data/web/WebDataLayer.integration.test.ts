// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { Unsubscribe } from "@chat/contracts/data-layer";
import { createClient } from "matrix-js-sdk";
import { WebDataLayer } from "./WebDataLayer";
import { verifyAuditChain } from "./audit-recorder";
import { DataLayerError } from "../errors";

/**
 * Opt-in real-homeserver integration suite — the automated counterpart to the
 * manual checklist in `verification/README.md`. It drives the **real**
 * `WebDataLayer` (real `matrix-js-sdk`, real network) against a live Synapse, so
 * it covers behaviors the fakes can't: real room creation, sync round-trip, and
 * the homeserver as the authority.
 *
 * Skipped unless `VITE_MATRIX_TEST_HS_URL` + a test user are configured, so the
 * normal `vitest run` is unaffected. Set them in a gitignored `.env.local`
 * (Vite loads it into `import.meta.env`):
 *
 *   VITE_MATRIX_TEST_HS_URL=http://localhost:8008
 *   VITE_MATRIX_TEST_USER=admin
 *   VITE_MATRIX_TEST_PASSWORD=testpass
 *
 * then `npx vitest run WebDataLayer.integration`. See `verification/README.md`
 * for standing up the throwaway Synapse.
 *
 * Runs in the `node` environment (above), not jsdom: real `fetch`, no DOM
 * shims — the SDK is isomorphic and this exercises its HTTP paths.
 *
 * Validated end-to-end against a real Synapse (login, sync round-trip, /search,
 * spaces hierarchy, reaction/edit/redact, power levels). Two real-server quirks
 * surfaced and are handled here, not in product code: room creation is
 * burst-rate-limited (see `withRetry`, and rooms are shared rather than created
 * per test), and `m.room.power_levels` lands via sync shortly after createRoom
 * returns (so that check polls).
 */
const env = {
  hsUrl: import.meta.env.VITE_MATRIX_TEST_HS_URL ?? "",
  user: import.meta.env.VITE_MATRIX_TEST_USER ?? "",
  password: import.meta.env.VITE_MATRIX_TEST_PASSWORD ?? "",
};
const configured = Boolean(env.hsUrl && env.user && env.password);

// A second account unlocks the two-account flows (invites, denied-as-under-powered).
const env2 = {
  user: import.meta.env.VITE_MATRIX_TEST_USER2 ?? "",
  password: import.meta.env.VITE_MATRIX_TEST_PASSWORD2 ?? "",
};
const configured2 = configured && Boolean(env2.user && env2.password);

// Vitest's outer hook/test timeout must exceed the internal waits below PLUS the
// surrounding network calls (login, create/send/leave) — otherwise Vitest times
// out first and masks our own (clearer) timeout error. So the outer budget is
// larger than any internal wait, and each internal wait is strictly shorter.
// A recovery passphrase strong enough to clear the strength policy. The web
// bootstrap ignores it until Task 3 wires passphrase-derived Secret Storage; it
// is supplied here only to satisfy the now-required contract argument.
const PASSPHRASE = "correct horse battery staple vault 7";
const OUTER_TIMEOUT_MS = 60_000;
// Internal wait for login + the initial sync to report `online`. We subscribe
// before calling loginPassword (see beforeAll), so this bounds both (< OUTER).
const ONLINE_TIMEOUT_MS = 20_000;
// Internal poll for a sent message to land via sync: 40 × 500ms = 20s (< OUTER).
const POLL_ATTEMPTS = 40;
const POLL_INTERVAL_MS = 500;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry a creation through a homeserver's burst rate-limit. Synapse throttles
 * rapid room/space creation, which the data layer surfaces as a recoverable
 * `NetworkError` — back off and retry only that, so a real failure still throws.
 */
async function withRetry<T>(fn: () => Promise<T>, attempts = 8): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const transient = DataLayerError.is(err) && err.code === "NetworkError";
      if (!transient || i >= attempts - 1) throw err;
      await sleep(3000);
    }
  }
}

/** Poll `check` until it returns true, or give up after `attempts`. */
async function poll(
  check: () => Promise<boolean>,
  attempts = POLL_ATTEMPTS,
  intervalMs = POLL_INTERVAL_MS,
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  return false;
}

/** Resolve once the layer reports sync `online`, or reject after `ONLINE_TIMEOUT_MS`. */
function waitForOnline(layer: WebDataLayer): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("timed out waiting for session.state online"));
    }, ONLINE_TIMEOUT_MS);
    const off: Unsubscribe = layer.subscribe("session.state", (e) => {
      if (e.state === "online") {
        clearTimeout(timer);
        off();
        resolve();
      }
    });
  });
}

/**
 * Register a brand-new throwaway account via `m.login.dummy`, or `null` if open
 * registration isn't available on this server. Used by the E2EE tests so each
 * runs against a clean account (bootstrap is a one-time operation).
 *
 * Registration is burst-rate-limited like room creation (several tests each
 * register an account per run), so a 429 retries after the server's suggested
 * delay rather than failing the run. Genuine refusals still return null and
 * other failures still throw loudly (no false greens).
 */
async function registerFreshAccount(): Promise<{ user: string; password: string } | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await tryRegisterFreshAccount();
    } catch (err) {
      const status = (err as { httpStatus?: number }).httpStatus;
      const retryAfterMs = (err as { data?: { retry_after_ms?: number } }).data?.retry_after_ms;
      if (status !== 429 || attempt >= 7) throw err;
      await sleep(retryAfterMs ?? 3000);
    }
  }
}

async function tryRegisterFreshAccount(): Promise<{ user: string; password: string } | null> {
  const user = `boot${Date.now().toString(36)}`;
  const password = "b00tstrap-Test-pw";
  const client = createClient({ baseUrl: env.hsUrl });
  const register = (session?: string): Promise<unknown> =>
    client.registerRequest({
      username: user,
      password,
      inhibit_login: true,
      auth: { type: "m.login.dummy", ...(session !== undefined ? { session } : {}) },
    });
  try {
    await register();
    return { user, password };
  } catch (err) {
    // A 401 carries the UIA session; retry dummy with it. Only genuine
    // auth/refusal statuses skip. Transient failures (429/5xx/network/etc.) must
    // fail loudly, not become a false green.
    const data = err as { httpStatus?: number; data?: { session?: string } };
    const session = data.data?.session;
    if (data.httpStatus === 403) return null;
    if (data.httpStatus !== 401) throw err;
    if (session === undefined) return null;
    try {
      await register(session);
      return { user, password };
    } catch (err2) {
      // Only treat a genuine registration-refusal (auth failed/forbidden) as
      // "unavailable → skip". A transient error (rate-limit, 5xx, expired UIA
      // session, network) must fail loudly, not give a false green.
      const d2 = err2 as { httpStatus?: number };
      if (d2.httpStatus === 401 || d2.httpStatus === 403) return null;
      throw err2;
    }
  }
}

/** Log a fresh layer in and wait for its first sync `online` (subscribe before login). */
async function signIn(
  user: string,
  password: string,
  options?: ConstructorParameters<typeof WebDataLayer>[0],
): Promise<{ layer: WebDataLayer; session: SessionDTO }> {
  const layer = new WebDataLayer(options);
  const online = waitForOnline(layer);
  void online.catch(() => undefined);
  const session = await layer.loginPassword(env.hsUrl, user, password);
  await online;
  return { layer, session };
}

describe.skipIf(!configured)("WebDataLayer integration (real homeserver)", () => {
  let layer: WebDataLayer;
  let session: SessionDTO;
  // A single room created once (in beforeAll — which proves createRoom works) and
  // reused across checks. Homeservers rate-limit room creation hard, so making
  // one per test exhausts the burst. The space test creates its own space lazily.
  let sharedRoomId: string;

  // Create through the burst rate-limit. `layer` is captured by reference, so
  // these resolve it at call time (after beforeAll assigns it).
  const makeRoom = (name: string) =>
    withRetry(() => layer.createRoom({ name, visibility: "private", invite: [] }));
  const makeSpace = (name: string) =>
    withRetry(() => layer.createSpace({ name, visibility: "private", invite: [] }));

  /** Send a text message into the shared room and return its canonical id. */
  async function sendAndResolve(body: string): Promise<string> {
    await layer.sendMessage(sharedRoomId, { kind: "text", plain: body }, crypto.randomUUID());
    let id = "";
    const landed = await poll(async () => {
      const tl = await layer.getTimeline(sharedRoomId, null, 50);
      const hit = tl.events.find((e) => e.content.kind === "text" && e.content.plain === body);
      if (hit?.id.startsWith("$") === true) id = hit.id;
      return id !== "";
    });
    if (!landed) throw new Error(`message "${body}" never landed in the timeline`);
    return id;
  }

  beforeAll(async () => {
    layer = new WebDataLayer();
    // Subscribe for the sync `online` transition BEFORE login: loginPassword
    // starts the sync loop, which on a fast server can emit `online` before a
    // post-login subscription would exist — and the bridge dedupes later online
    // states, so a missed first event would hang until timeout.
    const online = waitForOnline(layer);
    // If login itself rejects we never await `online`; swallow its eventual
    // timeout so it isn't an unhandled rejection (the login error still surfaces).
    void online.catch(() => undefined);
    session = await layer.loginPassword(env.hsUrl, env.user, env.password);
    await online;
    sharedRoomId = (await makeRoom(`it-shared-${session.deviceId}`)).id;
  }, OUTER_TIMEOUT_MS);

  afterAll(async () => {
    // beforeAll can fail mid-login, leaving `layer` unassigned despite its
    // non-null type — guarded cleanup keeps the real setup error visible
    // instead of adding a masking TypeError.
    const l = layer as WebDataLayer | undefined;
    if (l === undefined) return;
    await l.leaveRoom(sharedRoomId).catch(() => undefined);
    await l.logout().catch(() => undefined);
  });

  it("logs in and reports the current session", async () => {
    expect(session.userId).toMatch(/^@/);
    const current = await layer.currentSession();
    expect(current?.userId).toBe(session.userId);
  });

  it(
    "bootstraps E2EE against the real server on a FRESH account: cross-signing + key backup + a recovery key",
    async () => {
      // Bootstrap is a one-time, state-mutating operation: re-running it on an
      // already-set-up account needs the recovery-key restore flow (M5 slice 3),
      // not another bootstrap. So register a brand-new throwaway account each run
      // to keep this deterministic + re-runnable. (Skips if open registration is
      // off on this server — bootstrap is still covered by the unit/contract suite.)
      const account = await registerFreshAccount();
      if (!account) {
        console.warn(
          "[integration] open registration unavailable; skipping fresh-account bootstrap",
        );
        return;
      }
      const { layer: fresh } = await signIn(account.user, account.password);
      try {
        // Crypto init is deferred after login (WASM load + store open); wait for it.
        const cryptoUp = await poll(async () => (await fresh.getEncryptionState()).available);
        expect(cryptoUp).toBe(true);

        // Fresh account → first bootstrap returns the one-time recovery key.
        const result = await fresh.bootstrapEncryption(PASSPHRASE);
        expect(result.recoveryKey).toBeTruthy();

        // Back-to-back second call, WITHOUT polling for readiness first: this is
        // the re-mint hazard window (backup trust propagates asynchronously). It
        // must return null and NOT mint a new key — otherwise the recovery code
        // the user just saved would be silently invalidated.
        expect((await fresh.bootstrapEncryption(PASSPHRASE)).recoveryKey).toBeNull();

        // Cross-signing is ready synchronously; the key backup becomes the active
        // session backup asynchronously (resetKeyBackup enables it after a sync
        // round-trip), so poll for the full-ready state.
        const ready = await poll(async () => {
          const s = await fresh.getEncryptionState();
          return s.crossSigningReady && s.keyBackupEnabled;
        });
        expect(ready).toBe(true);

        // Still idempotent after readiness settles.
        expect((await fresh.bootstrapEncryption(PASSPHRASE)).recoveryKey).toBeNull();
      } finally {
        await fresh.logout();
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "restores E2EE on a NEW device from the recovery code (cross-signs the device)",
    async () => {
      // The M5 slice-3 flow: a genuinely new device (or, under IL-4, any fresh
      // login) can't bootstrap — the account is already set up — so it restores
      // from the saved recovery code. Register a throwaway account, set it up on
      // one layer, then restore on a second, freshly-logged-in layer (new device_id).
      const account = await registerFreshAccount();
      if (!account) {
        console.warn("[integration] open registration unavailable; skipping restore round-trip");
        return;
      }

      // Device 1: set up E2EE, capture the recovery code, then sign out.
      let recoveryKey = "";
      const { layer: device1 } = await signIn(account.user, account.password);
      try {
        await poll(async () => (await device1.getEncryptionState()).available);
        const boot = await device1.bootstrapEncryption(PASSPHRASE);
        expect(boot.recoveryKey).toBeTruthy();
        recoveryKey = boot.recoveryKey ?? "";
        await poll(async () => {
          const s = await device1.getEncryptionState();
          return s.crossSigningReady && s.keyBackupEnabled;
        });
      } finally {
        await device1.logout();
      }

      // Device 2: a fresh login mints a new device_id → the account is set up but
      // this device isn't (needsRecovery) → restore with the code → cross-signed.
      const { layer: device2 } = await signIn(account.user, account.password);
      try {
        await poll(async () => (await device2.getEncryptionState()).available);
        const needs = await poll(async () => (await device2.getEncryptionState()).needsRecovery);
        expect(needs).toBe(true);

        await device2.restoreEncryption(recoveryKey);

        const after = await device2.getEncryptionState();
        expect(after.crossSigningReady).toBe(true);
        expect(after.needsRecovery).toBe(false);
      } finally {
        await device2.logout();
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "own-device list: verdicts track a second device's restore, and sign-out deletes it (M5 slice 6)",
    async () => {
      // The verify-surface flow end-to-end: device 1 bootstraps and sees itself
      // verified; a second sign-in appears in device 1's list as NOT verified
      // until it proves itself with the recovery code (restore = cross-sign);
      // then password-UIA sign-out deletes it server-side.
      const account = await registerFreshAccount();
      if (!account) {
        console.warn("[integration] open registration unavailable; skipping own-device flow");
        return;
      }

      const { layer: device1, session: session1 } = await signIn(account.user, account.password);
      try {
        await poll(async () => (await device1.getEncryptionState()).available);
        const boot = await device1.bootstrapEncryption(PASSPHRASE);
        expect(boot.recoveryKey).toBeTruthy();
        await poll(async () => {
          const s = await device1.getEncryptionState();
          return s.crossSigningReady && s.keyBackupEnabled;
        });

        // Own listing: the current session is first, marked, and verified
        // (bootstrap cross-signed this device).
        const own = await device1.listOwnDevices();
        expect(own[0]).toMatchObject({
          deviceId: session1.deviceId,
          isCurrent: true,
          verified: true,
        });

        // A second device signs in — a fresh device_id that has NOT restored yet.
        const { layer: device2, session: session2 } = await signIn(account.user, account.password);
        let device2Deleted = false;
        try {
          await poll(async () => (await device2.getEncryptionState()).available);
          // Device 1 learns about the new session via sync; until the restore it
          // must read as NOT verified (false — E2EE-capable but not cross-signed).
          const seenUnverified = await poll(async () => {
            const list = await device1.listOwnDevices();
            return list.some((d) => d.deviceId === session2.deviceId && d.verified === false);
          });
          expect(seenUnverified).toBe(true);

          // Device 2 restores with the recovery code (slice 3) → cross-signed →
          // device 1's verdict for it flips to verified.
          await poll(async () => (await device2.getEncryptionState()).needsRecovery);
          await device2.restoreEncryption(boot.recoveryKey ?? "");
          const seenVerified = await poll(async () => {
            const list = await device1.listOwnDevices();
            return list.some((d) => d.deviceId === session2.deviceId && d.verified === true);
          });
          expect(seenVerified).toBe(true);

          // Wrong password → the real UIA rejection classifies as InvalidInput
          // and the session survives.
          await expect(
            device1.signOutDevice(session2.deviceId, "not-the-password"),
          ).rejects.toMatchObject({ code: "InvalidInput" });
          expect(
            (await device1.listOwnDevices()).some((d) => d.deviceId === session2.deviceId),
          ).toBe(true);

          // Right password → deleted server-side and gone from the list.
          await device1.signOutDevice(session2.deviceId, account.password);
          device2Deleted = true;
          const gone = await poll(async () => {
            const list = await device1.listOwnDevices();
            return !list.some((d) => d.deviceId === session2.deviceId);
          });
          expect(gone).toBe(true);
        } finally {
          // A deleted device's token is already invalid — logout would 401.
          if (!device2Deleted) await device2.logout().catch(() => undefined);
        }
      } finally {
        await device1.logout().catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "shields a message from an UNSIGNED device in the verified device's timeline",
    async () => {
      // The honest-UI proof for the send-to-all default: device 1 (bootstrapped,
      // cross-signed) must see device 2's message — a same-account session that
      // never restored, so its device is unsigned — flagged with an authenticity
      // shield, while device 1's own message stays clean.
      const account = await registerFreshAccount();
      if (!account) {
        console.warn("[integration] open registration unavailable; skipping shield flow");
        return;
      }

      const { layer: device1 } = await signIn(account.user, account.password);
      try {
        await poll(async () => (await device1.getEncryptionState()).available);
        await device1.bootstrapEncryption(PASSPHRASE);
        await poll(async () => {
          const s = await device1.getEncryptionState();
          return s.crossSigningReady && s.keyBackupEnabled;
        });
        const room = await withRetry(() =>
          device1.createRoom({
            name: `it-shield-${crypto.randomUUID().slice(0, 8)}`,
            visibility: "private",
            invite: [],
            encrypted: true,
          }),
        );

        const cleanBody = `clean-${crypto.randomUUID().slice(0, 8)}`;
        await device1.sendMessage(room.id, { kind: "text", plain: cleanBody }, crypto.randomUUID());

        // Device 2: same account, fresh device, deliberately NOT restored.
        const { layer: device2 } = await signIn(account.user, account.password);
        try {
          await poll(async () => (await device2.getEncryptionState()).available);
          await poll(
            async () =>
              await device2.getTimeline(room.id, null, 10).then(
                () => true,
                () => false,
              ),
          );
          const taintedBody = `tainted-${crypto.randomUUID().slice(0, 8)}`;
          await device2.sendMessage(
            room.id,
            { kind: "text", plain: taintedBody },
            crypto.randomUUID(),
          );

          // Device 1 decrypts it and must flag the unsigned sender device.
          let tainted: import("@chat/contracts/dtos/timeline").EventDTO | undefined;
          const flagged = await poll(async () => {
            const tl = await device1.getTimeline(room.id, null, 20);
            tainted = tl.events.find(
              (e) => e.content.kind === "text" && e.content.plain === taintedBody,
            );
            return tainted?.shield !== undefined;
          });
          expect(flagged).toBe(true);
          expect(tainted?.shield?.code).toBe("unsigned_device");

          // Control: device 1's own (cross-signed) message carries no shield.
          const tl = await device1.getTimeline(room.id, null, 20);
          const clean = tl.events.find(
            (e) => e.content.kind === "text" && e.content.plain === cleanBody,
          );
          expect(clean).toBeDefined();
          expect(clean?.shield).toBeUndefined();
        } finally {
          await device2.logout().catch(() => undefined);
        }
      } finally {
        await device1.logout().catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "refuses lost-code reset on the real server before entering the SDK reset path",
    async () => {
      // The SDK deletes key backup/4S before UIA, so reset is refused even after
      // a successful bootstrap.
      const account = await registerFreshAccount();
      if (!account) {
        console.warn("[integration] open registration unavailable; skipping reset");
        return;
      }
      const { layer: fresh } = await signIn(account.user, account.password);
      try {
        await poll(async () => (await fresh.getEncryptionState()).available);
        const first = await fresh.bootstrapEncryption(PASSPHRASE);
        expect(first.recoveryKey).toBeTruthy();
        await poll(async () => {
          const s = await fresh.getEncryptionState();
          return s.crossSigningReady && s.keyBackupEnabled;
        });

        await expect(fresh.resetEncryption(account.password)).rejects.toMatchObject({
          code: "Unsupported",
        });

        const ready = await poll(async () => {
          const s = await fresh.getEncryptionState();
          return s.crossSigningReady && s.keyBackupEnabled && !s.needsRecovery;
        });
        expect(ready).toBe(true);
      } finally {
        await fresh.logout();
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "round-trips an ENCRYPTED message between two accounts (encrypt → join → decrypt → search)",
    async () => {
      // The real E2EE payoff. Two FRESH accounts so both bootstrap cleanly this
      // session (a fixed account may be a stale device that can't bootstrap). Alice
      // fully sets up E2EE (required to create an encrypted room), creates one +
      // invites Bob; Bob joins and must DECRYPT Alice's message.
      const a = await registerFreshAccount();
      const b = await registerFreshAccount();
      if (!a || !b) {
        console.warn("[integration] open registration unavailable; skipping encrypted round-trip");
        return;
      }
      const { layer: alice } = await signIn(a.user, a.password);
      const { layer: bob, session: bobSession } = await signIn(b.user, b.password);
      try {
        // Alice: full E2EE setup (the create-encrypted-room bar).
        await poll(async () => (await alice.getEncryptionState()).available);
        await alice.bootstrapEncryption(PASSPHRASE);
        const aliceReady = await poll(async () => {
          const s = await alice.getEncryptionState();
          return s.crossSigningReady && s.keyBackupEnabled;
        });
        expect(aliceReady).toBe(true);
        // Bob only needs crypto up to receive + decrypt.
        await poll(async () => (await bob.getEncryptionState()).available);

        const room = await withRetry(() =>
          alice.createRoom({
            name: `it-e2ee-${crypto.randomUUID().slice(0, 8)}`,
            visibility: "private",
            invite: [bobSession.userId],
            encrypted: true,
          }),
        );
        expect((await alice.getRoom(room.id)).encryption.kind).toBe("e2ee");

        // Bob joins; Alice must see the join before sending, or the megolm key won't
        // be shared to Bob's device (keys share at session creation).
        await poll(() => bob.listInvites().then((i) => i.some((x) => x.roomId === room.id)));
        await bob.joinRoom(room.id);
        const aliceSeesBob = await poll(
          async () => (await alice.getRoom(room.id)).memberCount >= 2,
        );
        expect(aliceSeesBob).toBe(true);

        const body = `secret-${crypto.randomUUID().slice(0, 8)}`;
        await alice.sendMessage(room.id, { kind: "text", plain: body }, crypto.randomUUID());

        // Bob DECRYPTS it — the plaintext (not a "can't decrypt" placeholder) lands.
        const decrypted = await poll(async () => {
          const tl = await bob.getTimeline(room.id, null, 50);
          return tl.events.some((e) => e.content.kind === "text" && e.content.plain === body);
        });
        expect(decrypted).toBe(true);

        // SLICE 7: content search in the encrypted room. The server's /search
        // only sees ciphertext (a term match is impossible), so these hits can
        // only come from the client-side index — which also crawls the room's
        // history via /messages and decrypts it with the real crypto stack.
        for (const [who, viewer] of [
          ["alice", alice],
          ["bob", bob],
        ] as const) {
          const found = await viewer.search(
            { raw: body, scope: { kind: "room", id: room.id }, sort: "recent" },
            null,
            20,
          );
          expect(
            found.items.some((h) => h.snippet === body),
            `${who} should find the encrypted message via the client-side index`,
          ).toBe(true);
        }
      } finally {
        await alice.logout();
        await bob.logout();
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "server admin (model A): gate probe, account list, password reset, deactivation",
    async () => {
      // env.user is a real Synapse server admin (-a in the runbook); env2 is
      // not. The whole surface rides each account's OWN token — the homeserver
      // is the authority for every call.
      const target = await registerFreshAccount();
      if (!target) {
        console.warn("[integration] open registration unavailable; skipping server-admin flow");
        return;
      }
      const { layer: admin } = await signIn(env.user, env.password);
      const { layer: nonAdmin } = await signIn(env2.user, env2.password);
      try {
        await expect(admin.isServerAdmin()).resolves.toBe(true);
        await expect(nonAdmin.isServerAdmin()).resolves.toBe(false);
        await expect(nonAdmin.listUsers(null, 10)).rejects.toMatchObject({ code: "Forbidden" });

        const page = await admin.listUsers(null, 500);
        const targetId = `@${target.user}:localhost`;
        expect(page.items.some((u) => u.userId === targetId)).toBe(true);

        // Reset the throwaway's password: the old one stops working, the new
        // one signs in (and that new session gets logged out by deactivation).
        await admin.resetUserPassword(targetId, "r3set-Pa55word");
        await expect(
          new WebDataLayer().loginPassword(env.hsUrl, target.user, target.password),
        ).rejects.toMatchObject({ code: "NotAuthenticated" });
        const reborn = await signIn(target.user, "r3set-Pa55word");
        await reborn.layer.logout().catch(() => undefined);

        await admin.deactivateUser(targetId);
        const after = await admin.listUsers(null, 500);
        expect(after.items.find((u) => u.userId === targetId)?.deactivated).toBe(true);
        // A deactivated account can no longer log in at all.
        await expect(
          new WebDataLayer().loginPassword(env.hsUrl, target.user, "r3set-Pa55word"),
        ).rejects.toMatchObject({ code: "NotAuthenticated" });

        // Self-deactivation is refused client-side before any request.
        await expect(admin.deactivateUser(`@${env.user}:localhost`)).rejects.toMatchObject({
          code: "InvalidInput",
        });

        // Account creation: a brand-new localpart signs in with the password;
        // re-creating the same account is refused (the endpoint is an upsert —
        // "create" must never silently modify).
        const localpart = `made${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
        const created = await admin.createUser(localpart, "m4de-Pa55word", "Made By Admin");
        expect(created.userId).toBe(`@${localpart}:localhost`);
        const born = await signIn(localpart, "m4de-Pa55word");
        await born.layer.logout().catch(() => undefined);
        await expect(admin.createUser(localpart, "other-pass")).rejects.toMatchObject({
          code: "InvalidInput",
        });
        await expect(nonAdmin.createUser(`x${localpart}`, "pw-123456")).rejects.toMatchObject({
          code: "Forbidden",
        });
      } finally {
        await admin.logout().catch(() => undefined);
        await nonAdmin.logout().catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "shows the encrypted placeholder to a member whose client has no crypto",
    async () => {
      // The runbook's manual "E2EE placeholder" check, automated: a recipient
      // that CANNOT decrypt (crypto disabled — an older or limited client) must
      // see the 🔒 placeholder for an encrypted message — never plaintext, and
      // never a silently missing row.
      const a = await registerFreshAccount();
      const b = await registerFreshAccount();
      if (!a || !b) {
        console.warn("[integration] open registration unavailable; skipping placeholder check");
        return;
      }
      const { layer: alice } = await signIn(a.user, a.password);
      const { layer: bob, session: bobSession } = await signIn(b.user, b.password, {
        crypto: { enabled: false },
      });
      try {
        await poll(async () => (await alice.getEncryptionState()).available);
        await alice.bootstrapEncryption(PASSPHRASE);
        await poll(async () => {
          const s = await alice.getEncryptionState();
          return s.crossSigningReady && s.keyBackupEnabled;
        });
        expect((await bob.getEncryptionState()).available).toBe(false);

        const room = await withRetry(() =>
          alice.createRoom({
            name: `it-lock-${crypto.randomUUID().slice(0, 8)}`,
            visibility: "private",
            invite: [bobSession.userId],
            encrypted: true,
          }),
        );
        await poll(() => bob.listInvites().then((i) => i.some((x) => x.roomId === room.id)));
        await bob.joinRoom(room.id);
        await poll(async () => (await alice.getRoom(room.id)).memberCount >= 2);

        const body = `sealed-${crypto.randomUUID().slice(0, 8)}`;
        await alice.sendMessage(room.id, { kind: "text", plain: body }, crypto.randomUUID());

        // Bob receives the event but can only render the placeholder.
        const sawPlaceholder = await poll(async () => {
          const tl = await bob.getTimeline(room.id, null, 50);
          return tl.events.some((e) => e.content.kind === "encrypted");
        });
        expect(sawPlaceholder).toBe(true);
        const tl = await bob.getTimeline(room.id, null, 50);
        expect(tl.events.some((e) => e.content.kind === "text" && e.content.plain === body)).toBe(
          false,
        );
      } finally {
        await alice.logout().catch(() => undefined);
        await bob.logout().catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "created a room (in setup) and round-trips a message through sync",
    async () => {
      // sharedRoomId came from createRoom in beforeAll — its real id proves
      // creation; sending + reading it back exercises the sync round-trip.
      expect(sharedRoomId).toMatch(/^!/);
      const body = `integration hello ${crypto.randomUUID()}`;
      const eventId = await sendAndResolve(body);
      expect(eventId).toMatch(/^\$/);
      const timeline = await layer.getTimeline(sharedRoomId, null, 50);
      expect(
        timeline.events.some((e) => e.content.kind === "text" && e.content.plain === body),
      ).toBe(true);
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "finds a sent message via the homeserver /search",
    async () => {
      // A unique single-word token so the only possible hit is this message.
      const token = `zq${crypto.randomUUID().replace(/-/g, "")}`;
      await sendAndResolve(`searchable ${token}`);

      // The server indexes asynchronously — poll the real /search.
      const found = await poll(async () => {
        const page = await layer.search(
          { raw: token, scope: { kind: "global" }, sort: "recent" },
          null,
          20,
        );
        return page.items.some((h) => h.roomId === sharedRoomId && h.snippet.includes(token));
      });
      expect(found).toBe(true);
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "uploads and resolves authenticated media fully in-memory (resolveMedia)",
    async () => {
      // The IL-4 media path: upload → mxc → authed fetch back as an in-memory
      // Blob (never the browser HTTP cache). PNG magic bytes keep servers that
      // sniff content happy; Synapse stores whatever it's given.
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const png = new Blob([pngBytes], { type: "image/png" });
      await layer.setRoomAvatar(sharedRoomId, png);

      // The m.room.avatar state lands via sync — poll the room detail for it.
      let mxc = "";
      const landed = await poll(async () => {
        const detail = await layer.getRoom(sharedRoomId);
        if (detail.avatarMxc !== undefined) mxc = detail.avatarMxc;
        return mxc !== "";
      });
      expect(landed).toBe(true);
      expect(mxc).toMatch(/^mxc:\/\//);

      // Byte fidelity is the point of this test — compare content, not length.
      const blob = await layer.resolveMedia(mxc);
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(pngBytes);
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "creates a space, adds the room, and lists it via the room hierarchy + tree",
    async () => {
      const space = await makeSpace(`it-space-${session.deviceId}`);
      try {
        await withRetry(() => layer.addRoomToSpace(space.id, sharedRoomId, false));
        // getSpaceRooms reads the room hierarchy — poll until the child shows up.
        const inRooms = await poll(async () => {
          const rooms = await layer.getSpaceRooms(space.id);
          return rooms.some((r) => r.id === sharedRoomId);
        });
        expect(inRooms).toBe(true);

        const tree = await layer.getSpaceTree(space.id);
        expect(tree.children.some((c) => c.id === sharedRoomId)).toBe(true);
      } finally {
        await layer.leaveRoom(space.id).catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "round-trips a reaction, an edit, and a redaction through the real server",
    async () => {
      const eventId = await sendAndResolve(`editme ${crypto.randomUUID()}`);

      await layer.addReaction(sharedRoomId, eventId, "👍");
      const reacted = await poll(async () => {
        const tl = await layer.getTimeline(sharedRoomId, null, 50);
        const e = tl.events.find((x) => x.id === eventId);
        return e?.reactions.some((r) => r.emoji === "👍" && r.count >= 1) ?? false;
      });
      expect(reacted).toBe(true);

      const newBody = `edited ${crypto.randomUUID()}`;
      await layer.editMessage(sharedRoomId, eventId, {
        kind: "text",
        plain: newBody,
      });
      const edited = await poll(async () => {
        const tl = await layer.getTimeline(sharedRoomId, null, 50);
        const e = tl.events.find((x) => x.id === eventId);
        return e?.content.kind === "text" && e.content.plain === newBody;
      });
      expect(edited).toBe(true);

      await layer.redactMessage(sharedRoomId, eventId, null);
      const redacted = await poll(async () => {
        const tl = await layer.getTimeline(sharedRoomId, null, 50);
        const e = tl.events.find((x) => x.id === eventId);
        return e?.content.kind === "redacted";
      });
      expect(redacted).toBe(true);
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "reports the creator's power level for the room it made",
    async () => {
      // The m.room.power_levels state lands via sync after createRoom returns,
      // so poll until the creator's level (100) is visible.
      let ownLevel = 0;
      const gotPower = await poll(async () => {
        ownLevel = (await layer.getPowerLevels(sharedRoomId)).ownLevel;
        return ownLevel >= 100;
      });
      expect(gotPower).toBe(true);
    },
    OUTER_TIMEOUT_MS,
  );
});

describe.skipIf(!configured2)("WebDataLayer integration (real homeserver, two accounts)", () => {
  let host: WebDataLayer; // room creator + inviter
  let guest: WebDataLayer; // the invited / under-powered second account
  let guestId: string;

  // A private room with the guest invited at creation (through the burst limit).
  const inviteRoom = (label: string) =>
    withRetry(() =>
      host.createRoom({
        name: `it-${label}-${crypto.randomUUID().slice(0, 8)}`,
        visibility: "private",
        invite: [guestId],
      }),
    );

  beforeAll(async () => {
    const h = await signIn(env.user, env.password);
    host = h.layer;
    const g = await signIn(env2.user, env2.password);
    guest = g.layer;
    guestId = g.session.userId;
  }, OUTER_TIMEOUT_MS);

  afterAll(async () => {
    // Same guard as the single-account block: a failed beforeAll login leaves
    // these unassigned, and one logout's failure must not skip the other's.
    await (host as WebDataLayer | undefined)?.logout().catch(() => undefined);
    await (guest as WebDataLayer | undefined)?.logout().catch(() => undefined);
  });

  it(
    "lists a public room and space in the REAL directory, seen by another account",
    async () => {
      // The guest never created or joined these, so its results can only come
      // from the homeserver's /publicRooms directory — this is the directory-
      // reading verification the ROADMAP's spaces item still listed as manual.
      const token = crypto.randomUUID().slice(0, 8);
      const room = await withRetry(() =>
        host.createRoom({ name: `it-dir-room-${token}`, visibility: "public", invite: [] }),
      );
      const space = await withRetry(() =>
        host.createSpace({ name: `it-dir-space-${token}`, visibility: "public", invite: [] }),
      );
      try {
        // Synapse ≥1.126 DENIES directory publication by default, silently
        // no-opping createRoom's listing (the product treats it as best-effort
        // by design). Probe the room's directory visibility (public, unauthed
        // endpoint): if this server refused, skip rather than false-fail — the
        // verification README's dev config enables publication for strict runs.
        const probe = (await (
          await fetch(
            `${env.hsUrl}/_matrix/client/v3/directory/list/room/${encodeURIComponent(room.id)}`,
          )
        ).json()) as { visibility?: string };
        if (probe.visibility !== "public") {
          console.warn(
            "[integration] this homeserver denies room-directory publication " +
              "(room_list_publication_rules); skipping directory-reading checks",
          );
          return;
        }
        // Directory publication propagates asynchronously — poll the real API.
        const roomListed = await poll(async () => {
          const page = await guest.searchPublicRooms(`it-dir-room-${token}`, null, 20);
          return page.items.some((r) => r.id === room.id);
        });
        expect(roomListed).toBe(true);

        const spaceListed = await poll(async () => {
          const page = await guest.searchPublicSpaces(`it-dir-space-${token}`, null, 20);
          return page.items.some((s) => s.id === space.id);
        });
        expect(spaceListed).toBe(true);

        // Kind separation holds against the real server: the space is not a
        // "room" result and the room is not a "space" result.
        const roomsForSpaceTerm = await guest.searchPublicRooms(`it-dir-space-${token}`, null, 20);
        expect(roomsForSpaceTerm.items.some((r) => r.id === space.id)).toBe(false);
        const spacesForRoomTerm = await guest.searchPublicSpaces(`it-dir-room-${token}`, null, 20);
        expect(spacesForRoomTerm.items.some((s) => s.id === room.id)).toBe(false);
      } finally {
        await host.leaveRoom(space.id).catch(() => undefined);
        await host.leaveRoom(room.id).catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "server admin: org-wide room oversight — lists and destroys an UNJOINED room",
    async () => {
      // host (env.user) is the Synapse server admin; guest creates a room the
      // admin never joins. Oversight must still see it, and destroying it must
      // remove the GUEST's membership (server-side teardown, not a client op).
      const marker = crypto.randomUUID().slice(0, 8);
      const room = await withRetry(() =>
        guest.createRoom({ name: `it-oversight-${marker}`, visibility: "private", invite: [] }),
      );
      try {
        const listed = await poll(async () => {
          const page = await host.listAllRooms(null, 500);
          return page.items.some((r) => r.roomId === room.id);
        });
        expect(listed).toBe(true);

        await host.destroyRoom(room.id);

        const gone = await poll(async () => {
          const page = await host.listAllRooms(null, 500);
          return !page.items.some((r) => r.roomId === room.id);
        });
        expect(gone).toBe(true);
        // A LIVE guest sync may never see the kick — the purge deletes the very
        // leave events sync would deliver (real Synapse behavior). The
        // deterministic membership check is a FRESH initial sync: a purged room
        // cannot appear in it.
        const freshGuest = await signIn(env2.user, env2.password);
        try {
          const rooms = await freshGuest.layer.listRooms({});
          expect(rooms.some((r) => r.id === room.id)).toBe(false);
        } finally {
          await freshGuest.layer.logout().catch(() => undefined);
        }
      } finally {
        // If destruction failed midway, don't leak the room into later runs.
        await guest.leaveRoom(room.id).catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "invite → accept: the invitee sees the invite and joining clears it",
    async () => {
      const room = await inviteRoom("accept");
      try {
        const saw = await poll(() =>
          guest.listInvites().then((invites) => invites.some((i) => i.roomId === room.id)),
        );
        expect(saw).toBe(true);

        await guest.joinRoom(room.id);
        const cleared = await poll(() =>
          guest.listInvites().then((invites) => !invites.some((i) => i.roomId === room.id)),
        );
        expect(cleared).toBe(true);
      } finally {
        await guest.leaveRoom(room.id).catch(() => undefined);
        await host.leaveRoom(room.id).catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "invite → decline: leaving the invite removes it without joining",
    async () => {
      const room = await inviteRoom("decline");
      try {
        const saw = await poll(() =>
          guest.listInvites().then((invites) => invites.some((i) => i.roomId === room.id)),
        );
        expect(saw).toBe(true);

        await guest.leaveRoom(room.id); // decline === leave the invite
        const gone = await poll(() =>
          guest.listInvites().then((invites) => !invites.some((i) => i.roomId === room.id)),
        );
        expect(gone).toBe(true);
      } finally {
        await host.leaveRoom(room.id).catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );

  it(
    "records a denied audit entry when an under-powered action is rejected",
    async () => {
      const room = await inviteRoom("denied");
      try {
        await poll(() =>
          guest.listInvites().then((invites) => invites.some((i) => i.roomId === room.id)),
        );
        await guest.joinRoom(room.id);
        // Wait until the guest has synced the room state it's about to act on.
        await poll(() =>
          guest
            .getPowerLevels(room.id)
            .then(() => true)
            .catch(() => false),
        );

        // A plain member (PL 0) promoting themselves is Forbidden server-side.
        await expect(guest.setPowerLevel(room.id, guestId, 100)).rejects.toMatchObject({
          code: "Forbidden",
        });
        // The Forbidden was recorded as a `denied` entry in the guest's audit log.
        const log = await guest.getAuditLog(null, null, 50);
        expect(
          log.items.some((e) => e.action === "power_level_changed" && e.result === "denied"),
        ).toBe(true);
        // Verify the SHA-256 hash chain for real — recompute each entry's hash and
        // check the next entry's prevHash links to it — against entries the real
        // server's responses produced. The oldest entry is the genesis.
        expect(log.items.length).toBeGreaterThan(0);
        expect(await verifyAuditChain(log.items)).toBe(true);
        expect(log.items.at(-1)?.prevHash).toBe("sha256:0");
      } finally {
        await guest.leaveRoom(room.id).catch(() => undefined);
        await host.leaveRoom(room.id).catch(() => undefined);
      }
    },
    OUTER_TIMEOUT_MS,
  );
});
