import type { IMyDevice, MatrixClient } from "matrix-js-sdk";
import { AllDevicesIsolationMode, type CryptoCallbacks } from "matrix-js-sdk/lib/crypto-api";
import type { SecretStorageKey } from "matrix-js-sdk/lib/secret-storage";
import type { EncryptionBootstrapDTO } from "@chat/contracts/dtos/auth";
import type { Logger } from "../../lib/log";
import { DataLayerError } from "../errors";
import type { CryptoLockHandle, CryptoStoreLocks } from "./crypto-store-locks";
import { looksLikeNetworkError } from "./sdk-errors";
import { uiaOffersSso, uiaSsoFallbackUrl } from "./uia-sso";

/** Initial-sync tuning for startClient (lazy members, small initial backlog). */
const SYNC_OPTS = { initialSyncLimit: 20, lazyLoadMembers: true } as const;

/** The Secret Storage algorithm every 4S key in this app uses. */
const SECRET_STORAGE_ALGORITHM = "m.secret_storage.v1.aes-hmac-sha2";

/**
 * The three cross-signing 4S secrets. When cross-signing is set up these MUST all
 * be carried to the new key — switching to a key that can't recover them would
 * strand the identity.
 */
const CROSS_SIGNING_SECRET_NAMES: readonly SecretStorageKey[] = [
  "m.cross_signing.master",
  "m.cross_signing.self_signing",
  "m.cross_signing.user_signing",
];

/** The megolm key-backup 4S secret. Required to be present when a backup exists. */
const MEGOLM_BACKUP_SECRET_NAME: SecretStorageKey = "m.megolm_backup.v1";

/**
 * The 4S secrets a passphrase rotation must carry across to the new key, in a
 * stable order. Cross-signing (master/self/user) + the megolm key-backup secret:
 * losing any one on the switch would strand recovery, so each present secret is
 * re-encrypted under the new key and verified before the default is switched.
 */
const ROTATION_SECRET_NAMES: readonly SecretStorageKey[] = [
  ...CROSS_SIGNING_SECRET_NAMES,
  MEGOLM_BACKUP_SECRET_NAME,
];

/** A rotation checkpoint an {@link RotateToPassphraseOpts.onStage} seam can fail at. */
export type RotationStage = "added" | "restored" | "switched";

/** Options for {@link WebCryptoEngine.rotateToPassphrase}. */
export interface RotateToPassphraseOpts {
  /**
   * Injectable test seam. Invoked (i) after the new key is ADDED (before any
   * secret is re-stored), (ii) after every secret is verified under the new key
   * but BEFORE the default is switched ("restored"), and (iii) after the switch
   * but BEFORE cleanup ("switched"). Throwing at a stage simulates an
   * interruption at exactly that checkpoint so tests can prove the interruption
   * safety: an abort before the switch leaves the OLD key recovering; after it
   * the NEW key recovers.
   */
  onStage?: (stage: RotationStage) => void | Promise<void>;
}

interface CryptoEngineDeps {
  /** Popup handler for UIA-SSO re-auth (device sign-out on SSO accounts); undefined = not wired. */
  ssoUiaHandler: ((fallbackUrl: string) => Promise<void>) | undefined;
  /** The layer's LIVE client — read (not captured) so session guards track the current session. */
  currentClient: () => MatrixClient | null;
  /**
   * The layer's LIVE auth generation. The secret-storage callbacks snapshot it at
   * client-creation and no-op once it moves past that snapshot — the N1-N4/S4 fail-safe that
   * stops a retired session's callbacks repopulating the 4S caches (recovery-key leak).
   */
  currentGeneration: () => number;
  /** The in-flight crypto-init promise (owned by the layer — logout awaits it), for runBootstrap. */
  awaitCryptoInit: () => Promise<void> | null;
  /** The crypto-store DB-prefix + Web-Lock lifecycle collaborator (shared with the layer's teardown). */
  cryptoStore: CryptoStoreLocks;
  /** Whether to init the Rust crypto stack at all. */
  cryptoEnabled: boolean;
  /** Whether the crypto store persists (IndexedDB) vs memory-only. */
  persistCrypto: boolean;
  logger: Logger | undefined;
}

/**
 * The E2EE/crypto subsystem, extracted from the WebDataLayer god file (A5). It owns:
 *
 * - Leaf ops: CryptoApi accessor, device list/verdict, isolation default, UIA challenge.
 * - The secret-storage core: the 4S key caches (`secretStorageKeys` + `pendingSecretStorageKey`),
 *   the `bootstrappedThisSession` fast-path, the establishSession crypto callbacks, and the
 *   bootstrap/secret-storage mechanics.
 * - Crypto init: `startWithCrypto` (Rust crypto init + isolation default + mid-init retirement
 *   wipe + sync start), with the shared `cryptoStore` DB-prefix/Web-Lock lifecycle.
 *
 * `authGeneration` + `cryptoInit` + `activeCryptoPrefix` stay layer-owned (session-lifecycle glue,
 * coupled to logout's store-teardown race); the engine reads them via `currentGeneration()` /
 * `currentClient()` / `awaitCryptoInit()` thunks, so the N1-N4/S4 guards fire exactly as before.
 * Audit-coupled orchestration (bootstrapEncryption/restoreEncryption) stays in the layer and calls
 * in here for the key-material operations.
 */
export class WebCryptoEngine {
  /** In-memory 4S key cache by key id; recovery-key-grade, cleared on teardown (never persisted). */
  private readonly secretStorageKeys = new Map<string, Uint8Array<ArrayBuffer>>();
  /** The 4S private key from an in-flight bootstrap before its id is cached; the callback fallback. */
  private pendingSecretStorageKey: Uint8Array<ArrayBuffer> | null = null;
  /** True once bootstrap completed for the active session; short-circuits a re-mint. Reset on teardown. */
  private bootstrappedThisSession = false;
  private readonly ssoUiaHandler: CryptoEngineDeps["ssoUiaHandler"];
  private readonly currentClient: CryptoEngineDeps["currentClient"];
  private readonly currentGeneration: CryptoEngineDeps["currentGeneration"];
  private readonly awaitCryptoInit: CryptoEngineDeps["awaitCryptoInit"];
  private readonly cryptoStore: CryptoStoreLocks;
  private readonly cryptoEnabled: boolean;
  private readonly persistCrypto: boolean;
  private readonly logger: Logger | undefined;

  constructor(deps: CryptoEngineDeps) {
    this.ssoUiaHandler = deps.ssoUiaHandler;
    this.currentClient = deps.currentClient;
    this.currentGeneration = deps.currentGeneration;
    this.awaitCryptoInit = deps.awaitCryptoInit;
    this.cryptoStore = deps.cryptoStore;
    this.cryptoEnabled = deps.cryptoEnabled;
    this.persistCrypto = deps.persistCrypto;
    this.logger = deps.logger;
  }

  /**
   * Init the Rust crypto stack (E2EE) and THEN start the sync loop; returns the in-flight init
   * promise (the layer tracks it as cryptoInit so logout can await it before wiping the store) or
   * null when crypto is off/unavailable. Acquires the crypto-store Web Lock for this session's DB
   * prefix. If a replacement login/logout retires the client mid-init, the orphaned store is wiped
   * rather than started. `useIndexedDB` follows persistCrypto; the store is NOT app-layer encrypted
   * (FDE-mitigated ATO residual — docs/crypto-store-at-rest-decision.md).
   */
  startWithCrypto(
    client: MatrixClient,
    cryptoDatabasePrefix: string,
    reuseLock?: CryptoLockHandle | null,
  ): Promise<void> | null {
    this.cryptoStore.acquire(cryptoDatabasePrefix, reuseLock);
    // Cast to an optional-method shape: the real MatrixClient always has initRustCrypto, but the
    // structural test fakes don't — so this is a real runtime branch, not the always-true the type
    // system would assume.
    const initRustCrypto = (client as { initRustCrypto?: MatrixClient["initRustCrypto"] })
      .initRustCrypto;
    if (!this.cryptoEnabled || typeof initRustCrypto !== "function") {
      void client.startClient(SYNC_OPTS);
      return null;
    }
    return (async () => {
      try {
        await client.initRustCrypto({ useIndexedDB: this.persistCrypto, cryptoDatabasePrefix });
        this.applyDeviceIsolationDefault(client);
      } catch (err) {
        // Non-fatal: without crypto the app still works for unencrypted rooms.
        this.logger?.error(
          { event: "e2ee.crypto_init_failed", module: "data/web/web-crypto-engine", error: err },
          "Crypto init failed; continuing without encryption",
        );
      }
      // A replacement login or logout retired this client mid-init: the store we just created is
      // orphaned (signed-out), so wipe it rather than start sync. Wipe with THIS client's own
      // prefix so we don't touch the new client's DB.
      if (this.currentClient() !== client) {
        await this.cryptoStore.wipe(client, cryptoDatabasePrefix);
        return;
      }
      void client.startClient(SYNC_OPTS);
    })();
  }

  /**
   * The 4S cryptoCallbacks for a new client, snapshotting the auth `generation` at creation. Both
   * no-op once `currentGeneration()` moves past the snapshot: a bootstrap whose long SDK awaits
   * outlive a logout/re-login must NOT repopulate the (cleared) 4S caches — that would leak
   * recovery-key material into the next session's heap (N1-N4/S4). Passed to createClient by
   * establishSession.
   */
  buildSecretStorageCallbacks(generation: number): CryptoCallbacks {
    return {
      cacheSecretStorageKey: (keyId, _keyInfo, key) => {
        if (this.currentGeneration() !== generation) return;
        this.secretStorageKeys.set(keyId, key);
      },
      getSecretStorageKey: ({ keys }): Promise<[string, Uint8Array<ArrayBuffer>] | null> => {
        if (this.currentGeneration() !== generation) return Promise.resolve(null);
        const requestedIds = Object.keys(keys);
        for (const keyId of requestedIds) {
          const key = this.secretStorageKeys.get(keyId);
          if (key) return Promise.resolve([keyId, key]);
        }
        // Fallback: a key created by an in-flight bootstrap may not be in the keyed cache yet. A
        // bootstrap requests exactly one key, so return the pending key for it (the id must be one
        // the SDK asked for — its guard).
        const firstRequested = requestedIds[0];
        if (this.pendingSecretStorageKey !== null && firstRequested !== undefined) {
          return Promise.resolve([firstRequested, this.pendingSecretStorageKey]);
        }
        return Promise.resolve(null);
      },
    };
  }

  /** Cache a 4S key (restore path, driven by the layer) so getSecretStorageKey can find it. */
  cacheSecretStorageKey(keyId: string, key: Uint8Array<ArrayBuffer>): void {
    this.secretStorageKeys.set(keyId, key);
  }

  /** Drop a cached 4S key (restore-failure cleanup, guarded by the layer on the live session). */
  forgetSecretStorageKey(keyId: string): void {
    this.secretStorageKeys.delete(keyId);
  }

  /** Whether bootstrap completed this session — drives keyBackupEnabled in getEncryptionState. */
  wasBootstrappedThisSession(): boolean {
    return this.bootstrappedThisSession;
  }

  /** Teardown: drop the session-scoped 4S key material + bootstrap flag (never survive a re-login). */
  clearSessionState(): void {
    this.secretStorageKeys.clear();
    this.pendingSecretStorageKey = null;
    this.bootstrappedThisSession = false;
  }

  /**
   * The active client's {@link CryptoApi}, or `undefined` when crypto isn't
   * initialized (or the client is a fake/older one without `getCrypto`). Guards
   * `getCrypto` the same way as the init path so callers never throw on a missing
   * method. Shared by getEncryptionState and bootstrapEncryption.
   */
  cryptoApiOf(client: MatrixClient): ReturnType<MatrixClient["getCrypto"]> {
    const getCrypto = (client as { getCrypto?: MatrixClient["getCrypto"] }).getCrypto;
    return typeof getCrypto === "function" ? client.getCrypto() : undefined;
  }

  async fetchOwnDevicesRaw(client: MatrixClient): Promise<IMyDevice[]> {
    try {
      return (await client.getDevices()).devices;
    } catch (err) {
      throw looksLikeNetworkError(err)
        ? DataLayerError.of("NetworkError", "Couldn’t reach the homeserver to list devices", {
            recoverable: true,
            context: { cause: String(err) },
          })
        : DataLayerError.of("ServerError", "Couldn’t list your devices", {
            context: { cause: String(err) },
          });
    }
  }

  /**
   * A device's cross-signing verdict for {@link listOwnDevices}: true/false from
   * the crypto stack, `null` when it can't say — crypto unavailable (fakes/older
   * clients too — structural guard), the device unknown to crypto (no E2EE keys),
   * or the read failing. A `null` must degrade the UI to "unknown", never block
   * the list itself.
   */
  async deviceVerdict(
    crypto: ReturnType<MatrixClient["getCrypto"]>,
    userId: string,
    deviceId: string,
  ): Promise<boolean | null> {
    const getStatus = (
      crypto as
        | { getDeviceVerificationStatus?: (u: string, d: string) => Promise<unknown> }
        | undefined
    )?.getDeviceVerificationStatus;
    if (!crypto || typeof getStatus !== "function") return null;
    try {
      const status = await crypto.getDeviceVerificationStatus(userId, deviceId);
      return status ? status.crossSigningVerified : null;
    } catch {
      return null;
    }
  }

  /**
   * The device-isolation default (E2EE, M5 slice 6), applied right after crypto
   * init so it's in force before the sync loop starts encrypting/decrypting.
   *
   * DECISION (recorded in the M5 design doc): `AllDevicesIsolationMode(false)` —
   * share room keys with ALL of a recipient's devices, and never hard-fail a send
   * on verified-user problems.
   *
   * - Why not `OnlySignedDevicesIsolationMode` (MSC4153): it excludes every
   *   non-cross-signed session (legacy Element logins, bots, bridges) from key
   *   shares AND fails decryption of their messages — exactly the
   *   "unable to decrypt" churn this design's headline goal forbids. Our own
   *   devices are always cross-signed (bootstrap/restore do it invisibly), so
   *   flipping to MSC4153 later is this one line once the room ecosystem is too.
   * - Why not `errorOnVerifiedUserProblems: true`: we have no user-verification
   *   UI yet, so a pin-violation would hard-fail sends with no in-app recovery.
   *
   * Honesty comes from the own-device list surface (unverified sessions are
   * visible + actionable there), not from silent send failures.
   */
  applyDeviceIsolationDefault(client: MatrixClient): void {
    const crypto = this.cryptoApiOf(client);
    // Structural guard: contract/unit fakes may implement only part of CryptoApi.
    const setMode = (
      crypto as { setDeviceIsolationMode?: (mode: AllDevicesIsolationMode) => void } | undefined
    )?.setDeviceIsolationMode;
    if (typeof setMode === "function") {
      crypto?.setDeviceIsolationMode(new AllDevicesIsolationMode(false));
    }
  }

  /**
   * Build the UIA auth dict that satisfies a 401 challenge from device sign-out
   * (M6; the only sensitive op that uses this — reset is refused upstream). An
   * SSO account has no password, so it opens Synapse's UIA-SSO fallback in a popup
   * (via the injected handler) and completes with the session id alone (the SSO
   * stage is marked done server-side). A password account echoes the password.
   * Throws a clear error when SSO is required but no popup handler is wired, or
   * when a password is needed but wasn't supplied (`passwordRequired` phrases it).
   */
  async satisfyUia(
    err: unknown,
    client: MatrixClient,
    userId: string,
    uiaSession: string,
    password: string,
    passwordRequired: string,
  ): Promise<Record<string, unknown>> {
    if (uiaOffersSso(err)) {
      if (this.ssoUiaHandler === undefined) throw ssoUiaUnavailable();
      await this.ssoUiaHandler(uiaSsoFallbackUrl(client.baseUrl, uiaSession));
      return { session: uiaSession };
    }
    if (password === "") {
      throw DataLayerError.of("InvalidInput", passwordRequired);
    }
    return {
      type: "m.login.password",
      identifier: { type: "m.id.user", user: userId },
      password,
      session: uiaSession,
    };
  }

  /**
   * The bootstrap mechanics: idempotent when cross-signing + 4S + key backup are all set up,
   * else derive a fresh recovery key FROM the supplied `passphrase` (via setUpSecretStorage —
   * always passphrase-derived, no random branch). The DATA-LOSS guard fails CLOSED (aborts
   * rather than resetting a set-up account — N1/N4). The strength gate + audit + single-flight
   * wrapper stays in the layer's bootstrapEncryption; this returns the DTO it audits on.
   */
  async runBootstrap(passphrase: string): Promise<EncryptionBootstrapDTO> {
    // Capture the client this bootstrap is FOR, before any await. Crypto init runs
    // in the background after login (see startClientWithCrypto), so a caller right
    // after sign-in would otherwise see a not-yet-ready client and get a false
    // Unsupported. Wait for init to settle (never rejects — the IIFE catches).
    const client = this.currentClient();
    const init = this.awaitCryptoInit();
    if (init) await init;
    // Abort if logout / re-login swapped the session during the wait — never
    // bootstrap a session other than the one that initiated this call.
    if (this.currentClient() !== client) {
      throw DataLayerError.of("Unsupported", "Encryption is not available on this session");
    }
    const crypto = client ? this.cryptoApiOf(client) : undefined;
    if (!client || !crypto) {
      throw DataLayerError.of("Unsupported", "Encryption is not available on this session");
    }
    // Same-session fast path: if bootstrap already completed/confirmed for this
    // session, return null WITHOUT re-reading backup trust. The SDK resolves
    // backup trust asynchronously, so a re-read here could transiently report
    // "not ready" and re-mint a new 4S key — invalidating the recovery code the
    // user already saved. The flag is reset on teardown, so it's session-scoped.
    if (this.bootstrappedThisSession) return { recoveryKey: null };
    // Re-check the session after every long await below: the SDK bootstrap steps
    // can outlive a logout/re-login, and we must never keep operating on (or
    // return a key for) a session that's no longer active.
    const stillActive = (): boolean => this.currentClient() === client;
    const unsupported = (): DataLayerError =>
      DataLayerError.of("Unsupported", "Encryption is not available on this session");
    // Idempotent only when ALL THREE are set up (cross-signing, secret storage,
    // AND a usable key backup). If any is missing we fall through and create it,
    // or the method would return without honoring its contract. NB: don't use only
    // getActiveSessionBackupVersion (enabled asynchronously after resetKeyBackup),
    // and don't use only getKeyBackupInfo (server existence doesn't prove the
    // backup is trusted/usable by this session).
    const crossSigningReady = await crypto.isCrossSigningReady();
    const secretStorageReady = await crypto.isSecretStorageReady();
    const backupInfo = await crypto.getKeyBackupInfo();
    const backupTrust = backupInfo !== null ? await crypto.isKeyBackupTrusted(backupInfo) : null;
    const backupReady = backupTrust?.trusted === true && backupTrust.matchesDecryptionKey;
    // Check the session BEFORE the idempotent return too — the reads above have
    // awaits, so a stale call must abort here rather than report success.
    if (!stillActive()) throw unsupported();
    if (crossSigningReady && secretStorageReady && backupReady) {
      this.bootstrappedThisSession = true;
      return { recoveryKey: null };
    }
    // DATA-LOSS GUARD. Past this point we RESET 4S + the key backup (setUpSecretStorage →
    // setupNewSecretStorage), which invalidates the user's saved recovery key. That's only
    // ever correct for a genuinely FRESH account. If the SERVER already holds this user's
    // cross-signing keys, the account is set up and an un-cross-signed device must RESTORE,
    // not reset — refuse authoritatively. Defends against a stale/pre-sync local read
    // routing a set-up account here (the needsRecovery gate should also prevent it).
    // FAIL CLOSED: this check gates a DESTRUCTIVE reset, so if we can't CONFIRM the account
    // is fresh — no user id, or the server check errors — ABORT rather than assume fresh.
    // Defaulting to "fresh" on error would let a transient failure reset a set-up account
    // and invalidate the user's recovery key (the very data loss this guard exists to stop).
    // The error is transient/retryable — nothing has been reset at this point.
    const setupUserId = client.getUserId();
    let alreadySetUp: boolean;
    try {
      if (setupUserId === null) throw new Error("no user id to verify encryption state");
      alreadySetUp = await crypto.userHasCrossSigningKeys(setupUserId, true);
    } catch (err) {
      throw DataLayerError.of(
        "NetworkError",
        "Couldn’t verify the account’s encryption state before setting up — try again",
        { recoverable: true, context: { cause: String(err) } },
      );
    }
    if (!stillActive()) throw unsupported();
    if (alreadySetUp) {
      throw DataLayerError.of(
        "InvalidInput",
        "This account already has encryption set up — restore with your recovery code instead of setting it up again",
      );
    }
    // Upload cross-signing keys. Modern Synapse (MSC3967) permits the FIRST
    // upload with no user-interactive auth, so this stays invisible; older
    // servers reject the null-auth attempt (a later slice adds password/SSO UIA).
    await crypto.bootstrapCrossSigning({
      authUploadDeviceSigningKeys: async (makeRequest) => {
        await makeRequest(null);
      },
    });
    if (!stillActive()) throw unsupported();
    // Derive the recovery key FROM the passphrase, set up secret storage (4S), and
    // create a fresh server-side key backup — surfacing the base58 escrow ONCE.
    // (Also recovers a broken/interrupted 4S; the idempotency check above returns
    // early when 4S is genuinely complete.)
    const recoveryKey = await this.setUpSecretStorage(crypto, client, passphrase);
    if (!stillActive()) throw unsupported();
    // Bootstrap done for this session — a repeat call now fast-paths (above)
    // rather than re-reading (async-propagating) backup trust and re-minting.
    this.bootstrappedThisSession = true;
    return { recoveryKey };
  }

  /**
   * Create secret storage (4S) for the current cross-signing + key-backup state,
   * deriving the default SS key FROM the supplied `passphrase` and returning its
   * base58 escrow ONCE. `setupNewSecretStorage` forces a fresh 4S key so
   * `createSecretStorageKey` runs (giving us the key to cache + surface);
   * `setupNewKeyBackup` (re)creates the server-side backup. The key is ALWAYS
   * passphrase-derived — there is no random-key path. Session-guarded on the
   * caller's `client` — aborts rather than minting key material for a dead session.
   */
  private async setUpSecretStorage(
    crypto: NonNullable<ReturnType<MatrixClient["getCrypto"]>>,
    client: MatrixClient,
    passphrase: string,
  ): Promise<string | null> {
    const stillActive = (): boolean => this.currentClient() === client;
    const unsupported = (): DataLayerError =>
      DataLayerError.of("Unsupported", "Encryption is not available on this session");
    let recoveryKey: string | null = null;
    try {
      await crypto.bootstrapSecretStorage({
        setupNewKeyBackup: true,
        setupNewSecretStorage: true,
        createSecretStorageKey: async () => {
          // Abort before AND after generating: if the session was retired while
          // we were inside bootstrapSecretStorage, don't mint recovery-key material
          // or create server-side 4S/backup state for a dead session.
          if (!stillActive()) throw unsupported();
          const generated = await crypto.createRecoveryKeyFromPassphrase(passphrase);
          if (!stillActive()) throw unsupported();
          recoveryKey = generated.encodedPrivateKey ?? null;
          // Make the just-created key retrievable by getSecretStorageKey while
          // bootstrapSecretStorage stores secrets under it.
          this.pendingSecretStorageKey = generated.privateKey;
          return generated;
        },
      });
    } finally {
      // Only clear our own pending key: if the session changed, teardown already
      // cleared it and a newer session may have set its own — don't clobber that.
      if (stillActive()) this.pendingSecretStorageKey = null;
    }
    return recoveryKey;
  }

  /**
   * Staged, interruption-safe rotation of the default Secret Storage key to a new
   * passphrase-derived one, WITHOUT resetting key backup. NEVER routed through
   * `bootstrapSecretStorage` (that passes `setupNewKeyBackup` and would delete
   * every backup version). Orchestrated from the verified `client.secretStorage`
   * primitives, the ONLY commit point being the default switch (step 7): abort
   * anywhere before it and the OLD key still recovers everything; abort after it
   * and the NEW key recovers. The strength gate + single-flight lock live in the
   * layer's `changeRecoveryPassphrase`; this returns the new key's base58 escrow.
   *
   * Session-fenced: the active session id is re-checked after every await and the
   * rotation aborts (`Unsupported`) if it changed, so a logout/re-login mid-flight
   * never writes key material or switches the default on a retired session.
   */
  async rotateToPassphrase(
    passphrase: string,
    opts?: RotateToPassphraseOpts,
  ): Promise<EncryptionBootstrapDTO> {
    // Capture the session this rotation is FOR before any await, and let crypto
    // init settle (deferred after login) so a call right after sign-in doesn't see
    // a not-yet-ready client.
    const client = this.currentClient();
    const init = this.awaitCryptoInit();
    if (init) await init;
    if (this.currentClient() !== client) throw rotationUnsupported();
    const crypto = client ? this.cryptoApiOf(client) : undefined;
    if (!client || !crypto) throw rotationUnsupported();

    const ss = client.secretStorage;
    // Snapshot the session identity ONCE; `fence()` re-checks it after every await.
    const generation = this.currentGeneration();
    const stillActive = (): boolean =>
      this.currentClient() === client && this.currentGeneration() === generation;
    const fence = (): void => {
      if (!stillActive()) throw rotationUnsupported();
    };

    // 1. The current default key. No default → this is fresh setup, not rotation.
    const oldKeyId = await ss.getDefaultKeyId();
    fence();
    if (oldKeyId === null) {
      throw DataLayerError.of(
        "Unsupported",
        "No recovery is set up to change — set up a recovery passphrase first",
      );
    }

    // 2. Record the key-backup version; it MUST be unchanged at the commit point
    //    (guards against an accidental resetKeyBackup deleting every version).
    const backupBefore = (await crypto.getKeyBackupInfo())?.version;
    fence();

    // 3. Derive the new passphrase key and ADD it (added, NOT default yet).
    const gen = await crypto.createRecoveryKeyFromPassphrase(passphrase);
    fence();
    const newPassphraseInfo = gen.keyInfo?.passphrase;
    const added = await ss.addKey(SECRET_STORAGE_ALGORITHM, {
      ...(newPassphraseInfo ? { passphrase: newPassphraseInfo } : {}),
      key: gen.privateKey,
      name: "Recovery passphrase",
    });
    fence();
    const newKeyId = added.keyId;
    // Cache the new private key NOW — BEFORE the store loop — because
    // ss.store(name, secret, [oldKeyId, newKeyId]) encrypts the secret for
    // newKeyId by requesting that key back through the getSecretStorageKey
    // callback. Cached later (at verification), the store simply fails to encrypt
    // for the new key and the secret never lands under it (P0).
    this.cacheSecretStorageKey(newKeyId, gen.privateKey);
    if (opts?.onStage) await opts.onStage("added");
    fence();

    // 4a. Read every PRESENT secret via the old default key (already cached — this
    //     session can recover). An absent secret returns undefined and is skipped
    //     here, then re-checked as required below.
    const oldPrivateKey = this.secretStorageKeys.get(oldKeyId) ?? null;
    const preserved: { name: SecretStorageKey; plaintext: string }[] = [];
    for (const name of ROTATION_SECRET_NAMES) {
      const secret = await ss.get(name);
      fence();
      if (secret != null) {
        preserved.push({ name, plaintext: secret });
      }
    }

    // 4b. REQUIRED-presence: never switch to a key that can't recover a secret the
    //     account actually has. A key backup that EXISTS must carry its megolm
    //     secret; a SET-UP cross-signing identity must carry all three. Only a
    //     genuinely-not-set-up secret may be absent (skipping it silently could
    //     otherwise switch the default to a key that strands recovery — P1).
    const present = new Set(preserved.map((entry) => entry.name));
    if (backupBefore !== undefined && !present.has(MEGOLM_BACKUP_SECRET_NAME)) {
      throw DataLayerError.of(
        "ServerError",
        "Key backup exists but its recovery secret is missing — cannot change recovery safely",
      );
    }
    const crossSigningReady = await crypto.isCrossSigningReady();
    fence();
    if (crossSigningReady) {
      for (const name of CROSS_SIGNING_SECRET_NAMES) {
        if (!present.has(name)) {
          throw DataLayerError.of(
            "ServerError",
            "A cross-signing secret is missing — cannot change recovery safely",
          );
        }
      }
    }

    // 4c. Re-encrypt each present secret under BOTH the old and new key ids so the
    //     old ciphertext is preserved (interruption-safe) while the new one lands.
    //     The new key was cached above, so store can encrypt for it.
    for (const { name, plaintext } of preserved) {
      await ss.store(name, plaintext, [oldKeyId, newKeyId]);
      fence();
    }

    // 5. VERIFY under the NEW key SPECIFICALLY. A plain ss.get through the still-old
    //    default would just decrypt the old copy and prove nothing, so scope the key
    //    cache to newKeyId (forget old) — that forces the getSecretStorageKey
    //    callback to hand the SDK newKeyId, decrypting `encrypted[newKeyId]`. Any
    //    missing/mismatched required secret aborts BEFORE the switch: the default is
    //    still oldKeyId and the old key fully recovers.
    this.forgetSecretStorageKey(oldKeyId);
    try {
      for (const { name, plaintext } of preserved) {
        const underNew = await readSecretQuietly(ss, name);
        fence();
        const stored = await ss.isStored(name);
        fence();
        if (underNew !== plaintext || !Object.keys(stored ?? {}).includes(newKeyId)) {
          throw DataLayerError.of(
            "ServerError",
            "Recovery change could not be verified under the new passphrase — no changes were made",
          );
        }
      }
    } finally {
      // Restore the old key to the cache: an abort here must leave the old key —
      // still the default — able to recover. On the success path it is dropped
      // again right after the commit below.
      if (oldPrivateKey !== null && stillActive()) {
        this.cacheSecretStorageKey(oldKeyId, oldPrivateKey);
      }
    }

    // Seam BEFORE the guarded switch — "verified, not yet switched".
    if (opts?.onStage) await opts.onStage("restored");
    fence();

    // 6 + 7. Guards IMMEDIATELY before the switch, with NO await/onStage between the
    //    last guard read and setDefaultKeyId — this narrows the cross-device TOCTOU
    //    window to the single sync-write itself. The backup version must be
    //    unchanged (no accidental resetKeyBackup) and no other device may have
    //    moved the default. Matrix has no compare-and-swap, so a truly simultaneous
    //    cross-device rotation can still race past this window; the post-switch
    //    self-heal (7b) repairs the common case, and admin-mediated escrow is the
    //    ultimate backstop.
    const backupAfter = (await crypto.getKeyBackupInfo())?.version;
    fence();
    if (backupAfter !== backupBefore) {
      throw DataLayerError.of(
        "ServerError",
        "Key backup changed during the recovery change — no changes were made",
      );
    }
    const defaultBeforeSwitch = await ss.getDefaultKeyId();
    fence();
    if (defaultBeforeSwitch !== oldKeyId) {
      throw DataLayerError.of("Conflict", "Recovery was changed on another device — try again");
    }
    // COMMIT — nothing awaits between the cross-device guard above and this switch.
    await ss.setDefaultKeyId(newKeyId);
    fence();
    // Post-commit the old key is superseded; drop it from the cache so any stray
    // decrypt resolves through the new default.
    this.forgetSecretStorageKey(oldKeyId);
    if (opts?.onStage) await opts.onStage("switched");
    fence();

    // 7b. Post-switch clean-recovery check under the new key alone. If a raced
    //     device clobbered `encrypted[newKeyId]` between our verify and switch
    //     (store REPLACES the per-secret map), SELF-HEAL: the default is now
    //     newKeyId and the new key is cached, so re-store the plaintext we already
    //     read. If the repair still can't be read back, surface it — but never roll
    //     back (the account is recoverable via the material verified in step 5).
    for (const { name, plaintext } of preserved) {
      let underNew = await readSecretQuietly(ss, name);
      fence();
      if (underNew !== plaintext) {
        await ss.store(name, plaintext, [newKeyId]);
        fence();
        underNew = await readSecretQuietly(ss, name);
        fence();
        if (underNew !== plaintext) {
          throw DataLayerError.of(
            "ServerError",
            "Recovery was changed but the new passphrase could not be confirmed — keep your new recovery key safe",
          );
        }
      }
    }

    // 8. Cleanup (post-commit, best-effort, NON-fatal): re-store each secret under
    //    the new key only + delete the old key descriptor — but ONLY while we are
    //    still the authoritative default (a raced device may have moved it).
    await this.cleanupAfterRotation(client, ss, oldKeyId, newKeyId, preserved, stillActive);

    return { recoveryKey: gen.encodedPrivateKey ?? null };
  }

  /**
   * Post-commit rotation cleanup: re-store each secret under the new key ALONE
   * (dropping the old ciphertext) and delete the superseded key descriptor.
   * Best-effort and non-fatal — the new key is already the working default, so a
   * failure here only leaves inert stale ciphertext the (default-only) restore
   * path can never open.
   */
  private async cleanupAfterRotation(
    client: MatrixClient,
    ss: MatrixClient["secretStorage"],
    oldKeyId: string,
    newKeyId: string,
    preserved: { name: SecretStorageKey; plaintext: string }[],
    stillActive: () => boolean,
  ): Promise<void> {
    try {
      // Re-check the default before ANY destructive cleanup: a raced device may
      // have made a DIFFERENT key authoritative since our switch. If we are no
      // longer the default, skip cleanup entirely — dropping the old ciphertext or
      // deleting the old descriptor could strand the key that is now authoritative.
      const currentDefault = await ss.getDefaultKeyId();
      if (!stillActive()) return;
      if (currentDefault !== newKeyId) return;
      for (const { name, plaintext } of preserved) {
        await ss.store(name, plaintext, [newKeyId]);
        if (!stillActive()) return;
      }
      // Delete the superseded key's descriptor account-data event. Structurally
      // guarded (fakes/older clients may lack it) and the key id is dynamic, so
      // this reaches for the method off a narrow shape rather than the typed union.
      const deleteAccountData = (
        client as { deleteAccountData?: (eventType: string) => Promise<void> }
      ).deleteAccountData;
      if (typeof deleteAccountData === "function") {
        await deleteAccountData.call(client, `m.secret_storage.key.${oldKeyId}`);
      }
    } catch (err) {
      this.logger?.warn(
        {
          event: "e2ee.rotation_cleanup_failed",
          module: "data/web/web-crypto-engine",
          error: err,
        },
        "Recovery-passphrase rotation committed; post-switch cleanup failed (non-fatal)",
      );
    }
  }
}

/**
 * Read a Secret Storage secret, mapping a "no key available" failure (the SDK
 * throws when the getSecretStorageKey callback returns null) to `undefined` so
 * the verification comparison treats it as a mismatch rather than escaping as a
 * raw error. Used only inside the rotation's under-the-new-key verification.
 */
async function readSecretQuietly(
  ss: MatrixClient["secretStorage"],
  name: SecretStorageKey,
): Promise<string | undefined> {
  try {
    return await ss.get(name);
  } catch {
    return undefined;
  }
}

/** The rotation's "this session can't rotate recovery" abort. */
function rotationUnsupported(): DataLayerError {
  return DataLayerError.of("Unsupported", "Encryption is not available on this session");
}

/** The error for "this action needs SSO re-auth but no popup handler is wired" (M6). */
function ssoUiaUnavailable(): DataLayerError {
  return DataLayerError.of(
    "Unsupported",
    "This session signed in with SSO; re-authenticating for this action isn’t available yet",
  );
}
