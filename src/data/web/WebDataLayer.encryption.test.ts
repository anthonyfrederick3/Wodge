/* eslint-disable @typescript-eslint/require-await
   -- The stubbed SDK methods are deliberately async without awaits, matching
   -- the real matrix-js-sdk shape. */

import { afterEach, describe, it, expect, vi, type Mock } from "vitest";
import { type MatrixClient } from "matrix-js-sdk";
import {
  AllDevicesIsolationMode,
  deriveRecoveryKeyFromPassphrase,
  encodeRecoveryKey,
} from "matrix-js-sdk/lib/crypto-api";
import { encodeBase64 } from "matrix-js-sdk/lib/base64";
import { type CreateClientFn, WebDataLayer } from "./WebDataLayer";
import { validateSecretStorageDescriptor } from "./secret-storage-descriptor";
import { isEncryptionReadyForRoom } from "../../lib/encryption";
import { writePersistedDeviceId } from "../../lib/device-id";
import { createCaptureSink, createLogger, type Logger } from "../../lib/log";

// Replace ONLY the PBKDF2 key-derivation helper with a spy so passphrase-restore
// tests can assert it was invoked and inject a known derived key; the rest of the
// crypto-api module (decodeRecoveryKey/encodeRecoveryKey/isolation modes) stays real.
vi.mock("matrix-js-sdk/lib/crypto-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("matrix-js-sdk/lib/crypto-api")>();
  return { ...actual, deriveRecoveryKeyFromPassphrase: vi.fn(async () => new Uint8Array(32)) };
});

// A valid AES-HMAC-SHA2 descriptor: 16-byte IV + 32-byte MAC, both valid base64.
// The default `getKey` stub returns this so the fail-closed descriptor validation
// (WebDataLayer.restoreEncryption) accepts the base58 restore path.
const VALID_IV = encodeBase64(new Uint8Array(16));
const VALID_MAC = encodeBase64(new Uint8Array(32));
// A well-formed PBKDF2 passphrase block (32-byte-string salt, in-range iterations).
const VALID_PASSPHRASE_INFO = {
  algorithm: "m.pbkdf2",
  salt: "0123456789abcdef0123456789abcdef",
  iterations: 500_000,
} as const;

/**
 * A crypto-aware SDK stub. Tracks the order of `initRustCrypto` vs `startClient`
 * so tests can assert crypto is set up before the sync loop starts, and toggles
 * `getCrypto` from `undefined` → an object once crypto has "initialized" (what
 * the real client does). `omitCrypto` drops the crypto methods entirely to model
 * a fake/older client; `failInit` makes crypto init reject.
 */
function cryptoStub(
  opts: {
    failInit?: boolean;
    omitCrypto?: boolean;
    deferInit?: boolean;
    crossSigningReady?: boolean;
    secretStorageReady?: boolean;
    keyBackup?: boolean;
    /** Server-side secret storage exists (defaultKeyId non-null) → drives needsRecovery. */
    hasSecretStorage?: boolean;
    /**
     * Server has this user's cross-signing keys (the authoritative "account is set up"
     * signal). Defaults to `hasSecretStorage`. Set true WITH `hasSecretStorage:false` to
     * model the pre-sync race: defaultKeyId reads null but the account IS set up.
     */
    hasServerCrossSigning?: boolean;
    /** Make the server-authoritative userHasCrossSigningKeys REJECT (fail-closed test). */
    userHasCrossSigningKeysFailure?: Error;
    /** secretStorage.checkKey result — false simulates a WRONG recovery code. */
    recoveryKeyMatches?: boolean;
    /**
     * Predicate form of secretStorage.checkKey — return true only for the key
     * bytes it recognizes. Lets a test distinguish the passphrase-derived key from
     * the base58-decoded key (proves passphrase-first vs base58-fallback). Wins
     * over `recoveryKeyMatches` when set.
     */
    checkKeyMatches?: (key: Uint8Array) => boolean;
    /** Full override of the descriptor `secretStorage.getKey` returns (malformed-descriptor tests). */
    keyDescriptor?: Record<string, unknown>;
    /** A PBKDF2 passphrase block merged into the default valid descriptor (passphrase-restore tests). */
    descriptorPassphrase?: Record<string, unknown>;
    /** Error thrown by restoreKeyBackup (a verified-key restore failure) for classification. */
    restoreFailure?: Error;
    /** Error thrown by secretStorage.getDefaultKeyId (pre-validation SDK failure). */
    getDefaultKeyIdFailure?: Error;
    /** Error thrown by secretStorage.getKey (pre-validation SDK failure). */
    getKeyFailure?: Error;
    /** getActiveSessionBackupVersion stays null (models the post-bootstrap lag). */
    backupVersionLags?: boolean;
    /** Hold secretStorage.getKey open so a logout can race a restore. */
    deferRestore?: boolean;
    /** Hold crypto.restoreKeyBackup open so a logout can race restore's LAST await. */
    deferRestoreKeyBackup?: boolean;
    /** Make the readiness reads reject, to exercise getEncryptionState's safety. */
    readThrows?: boolean;
    /** Hold bootstrapSecretStorage open so a logout can race it. */
    deferSecretStorage?: boolean;
    /** Hold getKeyBackupInfo open so a logout can race the idempotency reads. */
    deferReads?: boolean;
    /** Own-device list served by client.getDevices (defaults to just DEV1). */
    devices?: { device_id: string; display_name?: string; last_seen_ts?: number }[];
    /** deviceId → crossSigningVerified for getDeviceVerificationStatus; absent = unknown (null). */
    verificationMap?: Record<string, boolean>;
    /** Resolve the BARE deleteDevice attempt (server grace window) — no UIA challenge. */
    deleteDeviceNoChallenge?: boolean;
    /** Make the delete 401 advertise an m.login.sso stage (an SSO account). */
    deleteDeviceSsoChallenge?: boolean;
    /** Error thrown by the AUTHED deleteDevice retry (e.g. M_FORBIDDEN wrong password). */
    deleteDeviceFailure?: Error;
    /** Error thrown by client.getDevices. */
    getDevicesFailure?: Error;
  } = {},
) {
  const order: string[] = [];
  let cryptoReady = false;
  const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
  // A gate to hold initRustCrypto open (models init still in flight) so tests can
  // interleave a logout with an unfinished init. resolveInit() lets it complete.
  let resolveInit: () => void = () => undefined;
  const initGate = new Promise<void>((res) => {
    resolveInit = res;
  });
  // A gate to hold bootstrapSecretStorage open, so a logout can race a bootstrap
  // that's already past crypto init. resolveSecretStorage() lets it complete.
  let resolveSecretStorage: () => void = () => undefined;
  const secretStorageGate = new Promise<void>((res) => {
    resolveSecretStorage = res;
  });
  // A gate to hold getKeyBackupInfo open, so a logout can race the
  // idempotency readiness reads. resolveReads() lets it complete.
  let resolveReads: () => void = () => undefined;
  const readsGate = new Promise<void>((res) => {
    resolveReads = res;
  });
  // A gate to hold secretStorage.getKey open, so a logout can race a restore that's
  // already past crypto init. resolveRestore() lets it complete.
  let resolveRestore: () => void = () => undefined;
  const restoreGate = new Promise<void>((res) => {
    resolveRestore = res;
  });
  // A gate to hold crypto.restoreKeyBackup open — restore's LAST await — so a
  // logout can race it. resolveRestoreKeyBackup() lets it complete.
  let resolveRestoreKeyBackup: () => void = () => undefined;
  const restoreKeyBackupGate = new Promise<void>((res) => {
    resolveRestoreKeyBackup = res;
  });
  const initRustCrypto = vi.fn(async () => {
    if (opts.deferInit) await initGate;
    if (opts.failInit) {
      order.push("init-fail");
      throw new Error("wasm boom");
    }
    cryptoReady = true;
    order.push("init");
  });
  const startClient = vi.fn(async () => {
    order.push("start");
  });
  const clearStores = vi.fn(async () => undefined);
  // CryptoApi surface getEncryptionState + bootstrapEncryption use. Readiness is
  // mutable so bootstrap flips it (like the real stack); seeded from opts.
  let crossSigning = opts.crossSigningReady ?? false;
  let secretStorage = opts.secretStorageReady ?? false;
  let backup = opts.keyBackup ?? false;
  // Set once crypto.resetEncryption has done its destructive deletions (backups
  // + 4S), which the real SDK performs BEFORE the UIA callback — so a wrong
  // password fails AFTER state is already gone. Lets tests assert that ordering.
  let resetDidDelete = false;
  const cryptoApi = {
    isCrossSigningReady: vi.fn(async () => {
      if (opts.readThrows) throw new Error("read boom");
      return crossSigning;
    }),
    // Authoritative server check: does the account already have cross-signing keys
    // published? Independent of the sync-delivered defaultKeyId (which lags), so it's
    // what distinguishes a set-up account from a genuinely fresh one.
    userHasCrossSigningKeys: vi.fn(async () => {
      if (opts.userHasCrossSigningKeysFailure) throw opts.userHasCrossSigningKeysFailure;
      return opts.hasServerCrossSigning ?? opts.hasSecretStorage ?? false;
    }),
    isSecretStorageReady: vi.fn(async () => secretStorage),
    getActiveSessionBackupVersion: vi.fn(async () => {
      if (opts.readThrows) throw new Error("read boom");
      // Simulate the real SDK's lag: the active session backup version isn't set
      // until a sync round-trip after bootstrap, so it can still be null even once
      // the backup was created this session.
      if (opts.backupVersionLags) return null;
      return backup ? "1" : null;
    }),
    // Server-side backup existence (what the idempotency check reads). Synchronous
    // with resetKeyBackup in the real SDK; here it tracks the same `backup` flag.
    // deferReads gates THIS (the last idempotency read) so a logout can race it.
    getKeyBackupInfo: vi.fn(async () => {
      if (opts.deferReads) await readsGate;
      return backup ? { version: "1" } : null;
    }),
    isKeyBackupTrusted: vi.fn(async () => ({
      trusted: backup,
      matchesDecryptionKey: backup,
    })),
    bootstrapCrossSigning: vi.fn(
      async (o: {
        authUploadDeviceSigningKeys?: (mk: (a: unknown) => Promise<void>) => Promise<void>;
      }) => {
        await o.authUploadDeviceSigningKeys?.(() => Promise.resolve());
        crossSigning = true;
      },
    ),
    resetEncryption: vi.fn(async () => {
      // Real SDK ordering (rust-crypto resetEncryption): the destructive
      // deletions run before UIA. No app path should call this while reset is
      // unsupported; if it does, tests can detect that state was destroyed.
      crossSigning = false;
      backup = false;
      secretStorage = false;
      resetDidDelete = true;
    }),
    bootstrapSecretStorage: vi.fn(
      async (o: {
        setupNewKeyBackup?: boolean;
        setupNewSecretStorage?: boolean;
        createSecretStorageKey?: () => Promise<{ encodedPrivateKey?: string }>;
      }) => {
        if (opts.deferSecretStorage) await secretStorageGate;
        // Match the real SDK: it mints a new 4S key (→ recovery key) when 4S is
        // absent OR setupNewSecretStorage is set (rust-crypto.ts isNewSecretStorageKeyNeeded).
        if (o.setupNewSecretStorage === true || !secretStorage) await o.createSecretStorageKey?.();
        secretStorage = true;
        if (o.setupNewKeyBackup === true) backup = true;
      },
    ),
    createRecoveryKeyFromPassphrase: vi.fn(async () => ({
      privateKey: new Uint8Array(),
      encodedPrivateKey: "EsUnitRecoveryKey",
    })),
    // Server-side secret-storage status: defaultKeyId non-null means the account
    // was set up (drives needsRecovery). `hasSecretStorage` seeds it independently
    // of `secretStorageReady` (a new device: key exists server-side, not local).
    getSecretStorageStatus: vi.fn(async () => ({
      ready: secretStorage,
      defaultKeyId: (opts.hasSecretStorage ?? false) || secretStorage ? "ss-key" : null,
      secretStorageKeyValidityMap: {},
    })),
    loadSessionBackupPrivateKeyFromSecretStorage: vi.fn(async () => undefined),
    restoreKeyBackup: vi.fn(async () => {
      if (opts.deferRestoreKeyBackup) await restoreKeyBackupGate;
      if (opts.restoreFailure) throw opts.restoreFailure;
      return { total: 0, imported: 0 };
    }),
    setDeviceIsolationMode: vi.fn(),
    // deviceId → verdict from the seeded map; absent = unknown to crypto (null).
    getDeviceVerificationStatus: vi.fn(async (_userId: string, deviceId: string) => {
      const verdict = opts.verificationMap?.[deviceId];
      return verdict === undefined ? null : { crossSigningVerified: verdict };
    }),
  };
  const getCrypto = vi.fn(() => (cryptoReady ? cryptoApi : undefined));
  // secretStorage drives restoreEncryption's local key check (checkKey) + keyId.
  const secretStorageApi = {
    getDefaultKeyId: vi.fn(async () => {
      if (opts.getDefaultKeyIdFailure) throw opts.getDefaultKeyIdFailure;
      return (opts.hasSecretStorage ?? false) || secretStorage ? "ss-key" : null;
    }),
    getKey: vi.fn(async () => {
      if (opts.deferRestore) await restoreGate;
      if (opts.getKeyFailure) throw opts.getKeyFailure;
      if (opts.keyDescriptor !== undefined) return ["ss-key", opts.keyDescriptor];
      const descriptor: Record<string, unknown> = {
        algorithm: "m.secret_storage.v1.aes-hmac-sha2",
        iv: VALID_IV,
        mac: VALID_MAC,
      };
      if (opts.descriptorPassphrase !== undefined) {
        descriptor.passphrase = opts.descriptorPassphrase;
      }
      return ["ss-key", descriptor];
    }),
    checkKey: vi.fn(async (key: Uint8Array) => {
      if (opts.checkKeyMatches) return opts.checkKeyMatches(key);
      return opts.recoveryKeyMatches ?? true;
    }),
  };
  // Own-device REST surface (listOwnDevices / signOutDevice). The bare delete
  // attempt 401s with a UIA session (real-server shape) unless the grace-window
  // behavior is requested; the authed retry succeeds or throws the seeded error.
  const getDevices = vi.fn(async () => {
    if (opts.getDevicesFailure) throw opts.getDevicesFailure;
    return { devices: opts.devices ?? [{ device_id: "DEV1" }] };
  });
  const deleteDevice = vi.fn(async (_deviceId: string, auth?: unknown) => {
    if (auth === undefined && !opts.deleteDeviceNoChallenge) {
      const challenge = new Error("UIA required") as Error & {
        httpStatus: number;
        data: { session: string; flows?: { stages: string[] }[] };
      };
      challenge.httpStatus = 401;
      // An SSO account's challenge advertises the m.login.sso stage; a password
      // account's carries no flows (the layer defaults to the password stage).
      challenge.data = opts.deleteDeviceSsoChallenge
        ? { session: "uia-session-1", flows: [{ stages: ["m.login.sso"] }] }
        : { session: "uia-session-1" };
      throw challenge;
    }
    if (auth !== undefined && opts.deleteDeviceFailure) throw opts.deleteDeviceFailure;
    return {};
  });
  const base: Record<string, unknown> = {
    secretStorage: secretStorageApi,
    getDevices,
    deleteDevice,
    loginRequest: vi.fn(async () => ({
      access_token: "tok_abc",
      user_id: "@alice:matrix.org",
      device_id: "DEV1",
    })),
    logout: vi.fn(async () => ({})),
    stopClient: vi.fn(),
    getRooms: vi.fn(() => []),
    // Enough for createRoom({ encrypted }) to exercise the readiness guard: mint an
    // id; getRoom returns null so createRoom takes the minimal-DTO path (+ override).
    createRoom: vi.fn(async () => ({ room_id: "!enc:matrix.org" })),
    getRoom: vi.fn(() => null),
    getUserId: vi.fn(() => "@alice:matrix.org"),
    getUser: vi.fn(() => null),
    baseUrl: "https://matrix.org",
    startClient,
    clearStores,
    on(this: unknown, event: string, handler: (...a: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set<(...a: unknown[]) => void>();
      set.add(handler);
      listeners.set(event, set);
      return this;
    },
    off(this: unknown, event: string, handler: (...a: unknown[]) => void) {
      listeners.get(event)?.delete(handler);
      return this;
    },
  };
  if (!opts.omitCrypto) {
    base.initRustCrypto = initRustCrypto;
    base.getCrypto = getCrypto;
  }
  // Fire an SDK client event at the registered listeners (shield-refresh tests).
  const emit = (event: string, ...args: unknown[]): void => {
    for (const handler of listeners.get(event) ?? []) handler(...args);
  };
  return {
    client: base as unknown as MatrixClient,
    order,
    initRustCrypto,
    startClient,
    clearStores,
    getDevices,
    deleteDevice,
    resolveInit,
    resolveSecretStorage,
    resolveReads,
    resolveRestore,
    resolveRestoreKeyBackup,
    cryptoApi,
    emit,
    /** Did crypto.resetEncryption reach its destructive deletion phase? */
    didDeleteReset: () => resetDidDelete,
  };
}

/** Minimal shape of the cryptoCallbacks WebDataLayer installs on its client. */
interface CapturedCryptoCallbacks {
  cacheSecretStorageKey: (keyId: string, keyInfo: object, key: Uint8Array) => void;
  getSecretStorageKey: (
    opts: { keys: Record<string, object> },
    name: string,
  ) => Promise<[string, Uint8Array] | null>;
}

function makeLayer(
  crypto?: { enabled?: boolean; persist?: boolean },
  stubOpts: {
    failInit?: boolean;
    omitCrypto?: boolean;
    deferInit?: boolean;
    crossSigningReady?: boolean;
    secretStorageReady?: boolean;
    keyBackup?: boolean;
    hasSecretStorage?: boolean;
    hasServerCrossSigning?: boolean;
    /** Make the server-authoritative userHasCrossSigningKeys REJECT (fail-closed test). */
    userHasCrossSigningKeysFailure?: Error;
    recoveryKeyMatches?: boolean;
    checkKeyMatches?: (key: Uint8Array) => boolean;
    keyDescriptor?: Record<string, unknown>;
    descriptorPassphrase?: Record<string, unknown>;
    restoreFailure?: Error;
    getDefaultKeyIdFailure?: Error;
    getKeyFailure?: Error;
    backupVersionLags?: boolean;
    deferRestore?: boolean;
    deferRestoreKeyBackup?: boolean;
    readThrows?: boolean;
    deferSecretStorage?: boolean;
    deferReads?: boolean;
    devices?: { device_id: string; display_name?: string; last_seen_ts?: number }[];
    verificationMap?: Record<string, boolean>;
    deleteDeviceNoChallenge?: boolean;
    deleteDeviceSsoChallenge?: boolean;
    deleteDeviceFailure?: Error;
    getDevicesFailure?: Error;
  } = {},
  logger?: Logger,
  ssoUiaHandler?: (url: string) => Promise<void>,
) {
  const stub = cryptoStub(stubOpts);
  // createClient is called twice per login (temp login client + authed client);
  // returning the one stub for both is fine — it has both surfaces. Capture the
  // cryptoCallbacks the authed client is built with (the temp one has none) so
  // tests can drive them directly.
  let captured: CapturedCryptoCallbacks | undefined;
  const createClient: CreateClientFn = (opts) => {
    if (opts.cryptoCallbacks) {
      captured = opts.cryptoCallbacks as unknown as CapturedCryptoCallbacks;
    }
    return stub.client;
  };
  const base = crypto ? { createClient, crypto } : { createClient };
  const withLogger = logger ? { ...base, logger } : base;
  const options = ssoUiaHandler ? { ...withLogger, ssoUiaHandler } : withLogger;
  const layer = new WebDataLayer(options);
  return { layer, ...stub, cryptoCallbacks: (): CapturedCryptoCallbacks | undefined => captured };
}

const SERVER = "https://matrix.org";
// A recovery passphrase strong enough to clear the strength policy. The web
// bootstrap ignores it until Task 3 wires passphrase-derived Secret Storage;
// it is supplied here only to satisfy the now-required contract argument.
const PASSPHRASE = "correct horse battery staple vault 7";

// loginPassword now persists the device_id (localStorage) — clear it between tests
// so a remembered device from one test doesn't trigger reuse logic in the next.
afterEach(() => {
  localStorage.clear();
});

describe("WebDataLayer — E2EE crypto lifecycle (M5 slice 1)", () => {
  it("initializes crypto BEFORE starting the sync loop", async () => {
    const { layer, order, initRustCrypto, startClient } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(initRustCrypto).toHaveBeenCalledWith(expect.objectContaining({ useIndexedDB: false }));
    expect(order).toEqual(["init", "start"]);
  });

  it("uses the persisted (IndexedDB) crypto store when persist is on", async () => {
    const { layer, initRustCrypto, startClient } = makeLayer({ persist: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(initRustCrypto).toHaveBeenCalledWith(expect.objectContaining({ useIndexedDB: true }));
  });

  it("scopes the crypto store to a per-session prefix used by both init and wipe", async () => {
    const { layer, initRustCrypto, clearStores, startClient } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // The prefix is per device so concurrent/replacement sessions never share
    // one DB, without leaking the plaintext MXID in the IndexedDB name. init and
    // the logout wipe MUST use the same prefix, else the wipe deletes the wrong
    // (or a concurrent session's) store.
    const prefix = "chat-crypto:DEV1";
    expect(initRustCrypto).toHaveBeenCalledWith({
      useIndexedDB: false,
      cryptoDatabasePrefix: prefix,
    });
    await layer.logout();
    expect(clearStores).toHaveBeenCalledWith({ cryptoDatabasePrefix: prefix });
  });

  it("reports encryption available (but not yet bootstrapped) once crypto has initialized", async () => {
    const { layer, startClient } = makeLayer({ persist: false });
    // Signed out: unavailable.
    expect(await layer.getEncryptionState()).toEqual({
      available: false,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // Crypto is up, but nothing bootstrapped yet.
    expect(await layer.getEncryptionState()).toEqual({
      available: true,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    });
  });

  it("reflects cross-signing + key-backup readiness from the crypto API", async () => {
    const { layer, startClient } = makeLayer(
      { persist: false },
      { crossSigningReady: true, keyBackup: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(await layer.getEncryptionState()).toEqual({
      available: true,
      crossSigningReady: true,
      keyBackupEnabled: true,
      needsRecovery: false,
    });
  });

  it("skips crypto init when disabled but still starts the client", async () => {
    const { layer, initRustCrypto, startClient } = makeLayer({ enabled: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(initRustCrypto).not.toHaveBeenCalled();
    expect(await layer.getEncryptionState()).toEqual({
      available: false,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    });
  });

  it("still logs in and starts the client when the SDK lacks crypto (older/fake client)", async () => {
    const { layer, initRustCrypto, startClient } = makeLayer(undefined, { omitCrypto: true });
    await expect(layer.loginPassword(SERVER, "alice", "pw")).resolves.toMatchObject({
      userId: "@alice:matrix.org",
    });
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(initRustCrypto).not.toHaveBeenCalled();
    // getEncryptionState must not throw for a signed-in client lacking getCrypto.
    expect(await layer.getEncryptionState()).toEqual({
      available: false,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    });
  });

  it("wipes the crypto store even when logout races an in-flight init", async () => {
    const { layer, initRustCrypto, startClient, clearStores, resolveInit } = makeLayer(
      { persist: false },
      { deferInit: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    // Init has been called but is blocked — the store isn't written yet.
    await vi.waitFor(() => {
      expect(initRustCrypto).toHaveBeenCalled();
    });
    expect(startClient).not.toHaveBeenCalled();
    // Log out mid-init, THEN let init finish. The store the in-flight init
    // creates belongs to a signed-out session and must be wiped, not synced.
    const logoutDone = layer.logout();
    resolveInit();
    await logoutDone;
    expect(clearStores).toHaveBeenCalled();
    expect(startClient).not.toHaveBeenCalled();
  });

  it("is non-fatal when crypto init fails: the client still starts unencrypted", async () => {
    const capture = createCaptureSink();
    const logger = createLogger({ sinks: [capture] });
    const { layer, order, startClient } = makeLayer({ persist: false }, { failInit: true }, logger);
    await expect(layer.loginPassword(SERVER, "alice", "pw")).resolves.toBeTruthy();
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(order).toEqual(["init-fail", "start"]);
    const failEntry = capture.entries.find(
      (e) => e.message === "Crypto init failed; continuing without encryption",
    );
    expect(failEntry?.level).toBe("error");
    expect(failEntry?.payload).toMatchObject({ event: "e2ee.crypto_init_failed" });
    expect(await layer.getEncryptionState()).toEqual({
      available: false,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    });
  });

  it("wipes the crypto store on logout (IL-4: no keys left at rest for the next user)", async () => {
    const { layer, startClient, clearStores } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    await layer.logout();
    expect(clearStores).toHaveBeenCalled();
  });

  it("bootstrapEncryption rejects Unsupported when signed out (no crypto)", async () => {
    const { layer } = makeLayer({ persist: false });
    await expect(layer.bootstrapEncryption(PASSPHRASE)).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  it("bootstrapEncryption rejects Unsupported when the client has no crypto", async () => {
    const { layer, startClient } = makeLayer(undefined, { omitCrypto: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    await expect(layer.bootstrapEncryption(PASSPHRASE)).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  // ── Behavioral invariant (the highest-leverage guard per the audit): a bootstrap must NEVER
  //    auto-reset a set-up account, and must FAIL CLOSED when it can't confirm the account is
  //    fresh. The destructive step is bootstrapCrossSigning (uploads a new master key); these
  //    assert it is NOT reached in either danger case. Mirrors the native fail-closed design
  //    (bootstrap_cross_signing_if_needed). ──
  it("bootstrapEncryption FAILS CLOSED when the authoritative check errors — never bootstraps (N1)", async () => {
    const { layer, startClient, cryptoApi } = makeLayer(
      { persist: false },
      { userHasCrossSigningKeysFailure: new Error("keys/query blip") },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // Can't CONFIRM the account is fresh → abort (retryable), never upload a new master key that
    // would reset a set-up account's cross-signing.
    await expect(layer.bootstrapEncryption(PASSPHRASE)).rejects.toMatchObject({
      code: "NetworkError",
    });
    expect(cryptoApi.bootstrapCrossSigning).not.toHaveBeenCalled();
  });

  it("bootstrapEncryption refuses (does not re-bootstrap) an already-set-up account (N1/N4)", async () => {
    const { layer, startClient, cryptoApi } = makeLayer(
      { persist: false },
      { hasServerCrossSigning: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    await expect(layer.bootstrapEncryption(PASSPHRASE)).rejects.toMatchObject({
      code: "InvalidInput",
    });
    expect(cryptoApi.bootstrapCrossSigning).not.toHaveBeenCalled();
  });

  it("getEncryptionState returns a safe default (never throws) when a readiness read fails", async () => {
    const { layer, startClient } = makeLayer({ persist: false }, { readThrows: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // Crypto is up but the reads reject — report the safe `off` default (never a
    // concrete state that would misroute a needs-recovery device into bootstrap).
    expect(await layer.getEncryptionState()).toEqual({
      available: false,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: false,
    });
  });

  it("reports needsRecovery when the account is set up but this device isn't", async () => {
    // Server has secret storage (defaultKeyId non-null); this device not cross-signed.
    const { layer, startClient } = makeLayer(
      { persist: false },
      { hasSecretStorage: true, crossSigningReady: false },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(await layer.getEncryptionState()).toEqual({
      available: true,
      crossSigningReady: false,
      keyBackupEnabled: false,
      needsRecovery: true,
    });
  });

  it("restoreEncryption rejects Unsupported when signed out", async () => {
    const { layer } = makeLayer({ persist: false });
    await expect(layer.restoreEncryption("EsSomeKey")).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  it("restoreEncryption rejects InvalidInput for a malformed recovery code", async () => {
    const { layer, startClient } = makeLayer({ persist: false }, { hasSecretStorage: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    await expect(layer.restoreEncryption("not a valid key")).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("restoreEncryption rejects InvalidInput when no recovery key is set up server-side", async () => {
    // No secret storage (defaultKeyId null) → nothing to restore against.
    const { layer, startClient } = makeLayer({ persist: false }, { hasSecretStorage: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const validKey = encodeRecoveryKey(new Uint8Array(32)) ?? "";
    await expect(layer.restoreEncryption(validKey)).rejects.toMatchObject({ code: "InvalidInput" });
  });

  it("restoreEncryption cross-signs this device with a valid recovery code", async () => {
    const { layer, startClient } = makeLayer(
      { persist: false },
      { hasSecretStorage: true, crossSigningReady: false },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect((await layer.getEncryptionState()).needsRecovery).toBe(true);

    const validKey = encodeRecoveryKey(new Uint8Array(32)) ?? "";
    await layer.restoreEncryption(validKey);

    const after = await layer.getEncryptionState();
    expect(after.crossSigningReady).toBe(true);
    expect(after.needsRecovery).toBe(false);
  });

  it("restoreEncryption rejects InvalidInput for a wrong code (local key mismatch)", async () => {
    const { layer, startClient } = makeLayer(
      { persist: false },
      { hasSecretStorage: true, recoveryKeyMatches: false },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const validKey = encodeRecoveryKey(new Uint8Array(32)) ?? "";
    await expect(layer.restoreEncryption(validKey)).rejects.toMatchObject({ code: "InvalidInput" });
  });

  it("restoreEncryption succeeds with the correct recovery passphrase (PBKDF2 descriptor)", async () => {
    // The default-key descriptor advertises an m.pbkdf2 block, so the entered
    // secret is derived via PBKDF2 and checked locally. The passphrase is NOT a
    // valid base58 key (decode would throw), so a successful restore can ONLY
    // have come from the passphrase path.
    const derived = new Uint8Array(32).fill(7);
    vi.mocked(deriveRecoveryKeyFromPassphrase).mockReset();
    vi.mocked(deriveRecoveryKeyFromPassphrase).mockResolvedValue(derived);
    const { layer, startClient } = makeLayer(
      { persist: false },
      {
        hasSecretStorage: true,
        crossSigningReady: false,
        descriptorPassphrase: { ...VALID_PASSPHRASE_INFO },
        checkKeyMatches: (key) => key.length === 32 && key.every((b) => b === 7),
      },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });

    await layer.restoreEncryption(PASSPHRASE);

    expect(deriveRecoveryKeyFromPassphrase).toHaveBeenCalledWith(
      PASSPHRASE,
      VALID_PASSPHRASE_INFO.salt,
      VALID_PASSPHRASE_INFO.iterations,
      undefined,
    );
    const after = await layer.getEncryptionState();
    expect(after.crossSigningReady).toBe(true);
    expect(after.needsRecovery).toBe(false);
  });

  it("restoreEncryption still accepts the base58 escrow key when a passphrase descriptor is present", async () => {
    // Same passphrase descriptor, but the user enters the base58 escrow key. The
    // passphrase derivation yields a NON-matching key, so restore falls back to
    // decoding the base58 escrow — which matches — and still succeeds.
    const derivedButWrong = new Uint8Array(32).fill(7);
    vi.mocked(deriveRecoveryKeyFromPassphrase).mockReset();
    vi.mocked(deriveRecoveryKeyFromPassphrase).mockResolvedValue(derivedButWrong);
    const escrowKey = encodeRecoveryKey(new Uint8Array(32)) ?? ""; // decodes to all-zero bytes
    const { layer, startClient } = makeLayer(
      { persist: false },
      {
        hasSecretStorage: true,
        crossSigningReady: false,
        descriptorPassphrase: { ...VALID_PASSPHRASE_INFO },
        // Only the base58-decoded (all-zero) key matches — the fill(7) derived key doesn't.
        checkKeyMatches: (key) => key.length === 32 && key.every((b) => b === 0),
      },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });

    await layer.restoreEncryption(escrowKey);

    const after = await layer.getEncryptionState();
    expect(after.crossSigningReady).toBe(true);
    expect(after.needsRecovery).toBe(false);
  });

  it("restoreEncryption rejects a WRONG passphrase as InvalidInput (no key cached, no cross-sign)", async () => {
    const derivedButWrong = new Uint8Array(32).fill(3);
    vi.mocked(deriveRecoveryKeyFromPassphrase).mockReset();
    vi.mocked(deriveRecoveryKeyFromPassphrase).mockResolvedValue(derivedButWrong);
    const { layer, startClient, cryptoApi, cryptoCallbacks } = makeLayer(
      { persist: false },
      {
        hasSecretStorage: true,
        descriptorPassphrase: { ...VALID_PASSPHRASE_INFO },
        checkKeyMatches: () => false, // neither the derived key nor any fallback matches
      },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });

    await expect(layer.restoreEncryption("definitely not the passphrase")).rejects.toMatchObject({
      code: "InvalidInput",
    });
    // Never advanced past validation: not cross-signed, and nothing cached.
    expect(cryptoApi.bootstrapCrossSigning).not.toHaveBeenCalled();
    const cb = cryptoCallbacks();
    if (!cb) throw new Error("expected crypto callbacks");
    await expect(
      cb.getSecretStorageKey({ keys: { "ss-key": {} } }, "m.cross_signing.master"),
    ).resolves.toBeNull();
  });

  describe.each([
    {
      label: "missing mac",
      descriptor: { algorithm: "m.secret_storage.v1.aes-hmac-sha2", iv: VALID_IV },
    },
    {
      label: "mac not 32 bytes",
      descriptor: {
        algorithm: "m.secret_storage.v1.aes-hmac-sha2",
        iv: VALID_IV,
        mac: encodeBase64(new Uint8Array(16)),
      },
    },
    {
      label: "wrong algorithm",
      descriptor: { algorithm: "m.secret_storage.v1.plain", iv: VALID_IV, mac: VALID_MAC },
    },
    {
      label: "iterations 1",
      descriptor: {
        algorithm: "m.secret_storage.v1.aes-hmac-sha2",
        iv: VALID_IV,
        mac: VALID_MAC,
        passphrase: { algorithm: "m.pbkdf2", salt: VALID_PASSPHRASE_INFO.salt, iterations: 1 },
      },
    },
    {
      label: "salt < 16 bytes",
      descriptor: {
        algorithm: "m.secret_storage.v1.aes-hmac-sha2",
        iv: VALID_IV,
        mac: VALID_MAC,
        passphrase: { algorithm: "m.pbkdf2", salt: "short", iterations: 500_000 },
      },
    },
  ])(
    "restoreEncryption fails CLOSED on a malformed 4S descriptor ($label)",
    ({ descriptor }: { descriptor: Record<string, unknown> }) => {
      it("rejects InvalidInput and caches NO key", async () => {
        const { layer, startClient, cryptoApi, cryptoCallbacks } = makeLayer(
          { persist: false },
          { hasSecretStorage: true, keyDescriptor: descriptor },
        );
        await layer.loginPassword(SERVER, "alice", "pw");
        await vi.waitFor(() => {
          expect(startClient).toHaveBeenCalled();
        });
        const escrowKey = encodeRecoveryKey(new Uint8Array(32)) ?? "";
        await expect(layer.restoreEncryption(escrowKey)).rejects.toMatchObject({
          code: "InvalidInput",
        });
        // Fail-closed: never derived/cached a key, never cross-signed.
        expect(cryptoApi.bootstrapCrossSigning).not.toHaveBeenCalled();
        const cb = cryptoCallbacks();
        if (!cb) throw new Error("expected crypto callbacks");
        await expect(
          cb.getSecretStorageKey({ keys: { "ss-key": {} } }, "m.cross_signing.master"),
        ).resolves.toBeNull();
      });
    },
  );

  it("restoreEncryption reports a verified-key restore failure as NetworkError, not a bad code", async () => {
    // checkKey passes (right code) but the backup restore fails transiently.
    const { layer, startClient } = makeLayer(
      { persist: false },
      { hasSecretStorage: true, restoreFailure: new TypeError("failed to fetch") },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const validKey = encodeRecoveryKey(new Uint8Array(32)) ?? "";
    await expect(layer.restoreEncryption(validKey)).rejects.toMatchObject({ code: "NetworkError" });
  });

  it("translates a getDefaultKeyId network failure to NetworkError (not a raw SDK error)", async () => {
    const { layer, startClient } = makeLayer(
      { persist: false },
      { hasSecretStorage: true, getDefaultKeyIdFailure: new TypeError("failed to fetch") },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const validKey = encodeRecoveryKey(new Uint8Array(32)) ?? "";
    await expect(layer.restoreEncryption(validKey)).rejects.toMatchObject({ code: "NetworkError" });
  });

  it("translates a getKey failure to a typed DataLayerError (ServerError), never raw", async () => {
    const { layer, startClient } = makeLayer(
      { persist: false },
      { hasSecretStorage: true, getKeyFailure: new Error("account data unavailable") },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const validKey = encodeRecoveryKey(new Uint8Array(32)) ?? "";
    await expect(layer.restoreEncryption(validKey)).rejects.toMatchObject({ code: "ServerError" });
  });

  it("aborts restore (no key write) when the session changes mid-flight", async () => {
    const { layer, startClient, resolveRestore } = makeLayer(
      { persist: false },
      { hasSecretStorage: true, deferRestore: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const validKey = encodeRecoveryKey(new Uint8Array(32)) ?? "";
    const pending = layer.restoreEncryption(validKey);
    const assertion = expect(pending).rejects.toMatchObject({ code: "Unsupported" });
    // Sign out while restore is parked on secretStorage.getKey — the guard must
    // abort before writing the entered key into the (now-different) session.
    await layer.logout();
    resolveRestore();
    await assertion;
  });

  it("resetEncryption is unsupported before any destructive SDK work", async () => {
    const { layer, startClient, cryptoApi } = makeLayer(
      { persist: false },
      { hasSecretStorage: true, crossSigningReady: false },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect((await layer.getEncryptionState()).needsRecovery).toBe(true);

    await expect(layer.resetEncryption("pw")).rejects.toMatchObject({ code: "Unsupported" });
    expect(cryptoApi.resetEncryption).not.toHaveBeenCalled();

    const after = await layer.getEncryptionState();
    expect(after.needsRecovery).toBe(true);
  });

  it("resetEncryption rejects Unsupported when signed out", async () => {
    const { layer } = makeLayer({ persist: false });
    await expect(layer.resetEncryption("pw")).rejects.toMatchObject({ code: "Unsupported" });
  });

  it("rejects empty and wrong passwords before any destructive SDK work", async () => {
    const { layer, startClient, cryptoApi } = makeLayer(
      { persist: false },
      { hasSecretStorage: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw"); // authType: password
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    await expect(layer.resetEncryption("")).rejects.toMatchObject({ code: "Unsupported" });
    await expect(layer.resetEncryption("wrong-pw")).rejects.toMatchObject({ code: "Unsupported" });
    expect(cryptoApi.resetEncryption).not.toHaveBeenCalled();
  });

  it("does NOT clear the LOCAL cached 4S key when reset is refused", async () => {
    const { layer, startClient, cryptoCallbacks, didDeleteReset } = makeLayer(
      { persist: false },
      { hasSecretStorage: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const cb = cryptoCallbacks();
    if (!cb) throw new Error("expected crypto callbacks");
    const key = new Uint8Array([9, 8, 7]);
    cb.cacheSecretStorageKey("k1", {}, key);

    await expect(layer.resetEncryption("wrong-pw")).rejects.toMatchObject({ code: "Unsupported" });

    expect(didDeleteReset()).toBe(false);
    await expect(
      cb.getSecretStorageKey({ keys: { k1: {} } }, "m.cross_signing.master"),
    ).resolves.toEqual(["k1", key]);
  });

  it("reports keyBackupEnabled + ready right after bootstrap even while the backup version lags", async () => {
    // Fresh account; getActiveSessionBackupVersion stays null (the real post-bootstrap
    // lag). bootstrappedThisSession must still make the state read as fully ready.
    const { layer, startClient } = makeLayer({ persist: false }, { backupVersionLags: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const result = await layer.bootstrapEncryption(PASSPHRASE);
    expect(result.recoveryKey).toBeTruthy();

    const state = await layer.getEncryptionState();
    expect(state.keyBackupEnabled).toBe(true);
    expect(state.crossSigningReady).toBe(true);
    expect(isEncryptionReadyForRoom(state)).toBe(true);
  });

  it("derives the 4S key FROM the passphrase (never a random key)", async () => {
    // The passphrase MUST reach createRecoveryKeyFromPassphrase — that's what makes
    // the escrow base58 recoverable from the memorized passphrase (no random branch).
    const { layer, startClient, cryptoApi } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const result = await layer.bootstrapEncryption(PASSPHRASE);
    expect(result.recoveryKey).toBeTruthy();
    expect(cryptoApi.createRecoveryKeyFromPassphrase).toHaveBeenCalledWith(PASSPHRASE);
  });

  it("rejects a weak OR empty passphrase as InvalidInput BEFORE touching the SDK", async () => {
    // The strength gate is the security control: it fires at the data-layer boundary
    // before any crypto call, so a weak/empty passphrase never mints 4S/backup state.
    const { layer, startClient, cryptoApi } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    await expect(layer.bootstrapEncryption("weak")).rejects.toMatchObject({ code: "InvalidInput" });
    await expect(layer.bootstrapEncryption("")).rejects.toMatchObject({ code: "InvalidInput" });
    // Nothing was set up: the gate rejected before the SDK bootstrap ran.
    expect(cryptoApi.bootstrapCrossSigning).not.toHaveBeenCalled();
    expect(cryptoApi.bootstrapSecretStorage).not.toHaveBeenCalled();
    expect(cryptoApi.createRecoveryKeyFromPassphrase).not.toHaveBeenCalled();
  });

  it("allows creating an encrypted room right after bootstrap (backup version still lagging)", async () => {
    const { layer, startClient } = makeLayer({ persist: false }, { backupVersionLags: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    await layer.bootstrapEncryption(PASSPHRASE);

    // The finding's scenario: setup done, active backup version still null → creating
    // an encrypted room must succeed (not throw Unsupported).
    const room = await layer.createRoom({
      name: "Secret",
      visibility: "private",
      invite: [],
      encrypted: true,
    });
    expect(room.encryption).toEqual({ kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" });
  });

  it("bootstrapEncryption still creates key backup when cross-signing + 4S exist but backup is missing", async () => {
    const { layer, startClient, cryptoApi } = makeLayer(
      { persist: false },
      { crossSigningReady: true, secretStorageReady: true, keyBackup: false },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // Not idempotent here: backup is missing, so it must fall through and create it.
    // Because bootstrap passes setupNewSecretStorage, the SDK mints a fresh 4S key
    // → a new recovery key is returned (production behavior, matching the fake).
    const result = await layer.bootstrapEncryption(PASSPHRASE);
    expect(result.recoveryKey).toBeTruthy();
    expect(cryptoApi.bootstrapSecretStorage).toHaveBeenCalledWith(
      expect.objectContaining({ setupNewKeyBackup: true, setupNewSecretStorage: true }),
    );
    expect((await layer.getEncryptionState()).keyBackupEnabled).toBe(true);
  });

  it("never resets an already-set-up account read pre-sync (the recovery-key lockout)", async () => {
    // The lockout race: this device isn't cross-signed and the SSSS default key hasn't
    // synced (defaultKeyId reads null), but the account IS set up server-side. Treating
    // that as "fresh" auto-bootstraps → force-resets 4S + the backup → the user's saved
    // recovery key silently stops working. Both layers of the fix must hold here.
    const { layer, startClient, cryptoApi } = makeLayer(
      { persist: false },
      { crossSigningReady: false, hasSecretStorage: false, hasServerCrossSigning: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // Fix 1 — the server-authoritative check flips needsRecovery on despite the null
    // defaultKeyId, so the UI routes to RESTORE (never the auto-bootstrap path).
    expect((await layer.getEncryptionState()).needsRecovery).toBe(true);
    // Fix 2 — even if bootstrap is called, it refuses to reset a set-up account…
    await expect(layer.bootstrapEncryption(PASSPHRASE)).rejects.toMatchObject({
      code: "InvalidInput",
    });
    // …the destructive 4S reset is never issued.
    expect(cryptoApi.bootstrapSecretStorage).not.toHaveBeenCalled();
  });

  it("fails CLOSED when the setup check can't complete — aborts bootstrap, never resets", async () => {
    // Fresh-LOOKING device (not cross-signed, defaultKeyId null) whose server-authoritative
    // check ERRORS. The guard must NOT assume 'fresh' and reset — an unverifiable state
    // could be a set-up account, and resetting it would invalidate the saved recovery key.
    const { layer, startClient, cryptoApi } = makeLayer(
      { persist: false },
      {
        crossSigningReady: false,
        hasSecretStorage: false,
        userHasCrossSigningKeysFailure: new TypeError("failed to fetch"),
      },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // Aborts with a retryable error — nothing destructive was attempted.
    await expect(layer.bootstrapEncryption(PASSPHRASE)).rejects.toMatchObject({
      code: "NetworkError",
      recoverable: true,
    });
    expect(cryptoApi.bootstrapCrossSigning).not.toHaveBeenCalled();
    expect(cryptoApi.bootstrapSecretStorage).not.toHaveBeenCalled();
  });

  it("bootstrapEncryption waits for in-flight crypto init instead of failing Unsupported", async () => {
    const { layer, startClient, resolveInit } = makeLayer({ persist: false }, { deferInit: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    // Crypto init is still in flight (deferred). Kick off bootstrap right away —
    // it must wait for init, not throw Unsupported on a not-yet-ready client.
    const pending = layer.bootstrapEncryption(PASSPHRASE);
    resolveInit();
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const result = await pending;
    expect(result.recoveryKey).toBeTruthy();
  });

  it("bootstrapEncryption is single-flight: concurrent calls run ONE SDK bootstrap and share the key", async () => {
    const { layer, startClient, cryptoApi } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const [a, b] = await Promise.all([
      layer.bootstrapEncryption(PASSPHRASE),
      layer.bootstrapEncryption(PASSPHRASE),
    ]);
    // One bootstrap, one recovery key — not two.
    expect(cryptoApi.bootstrapCrossSigning).toHaveBeenCalledTimes(1);
    expect(cryptoApi.bootstrapSecretStorage).toHaveBeenCalledTimes(1);
    expect(a.recoveryKey).toBeTruthy();
    expect(b.recoveryKey).toBe(a.recoveryKey);
  });

  it("bootstrapEncryption aborts if the session changes (logout) during deferred crypto init", async () => {
    const { layer, resolveInit } = makeLayer({ persist: false }, { deferInit: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    // Bootstrap starts and blocks on the deferred init.
    const pending = layer.bootstrapEncryption(PASSPHRASE);
    const rejects = expect(pending).rejects.toMatchObject({ code: "Unsupported" });
    // Session goes away underneath before init completes.
    const loggedOut = layer.logout();
    resolveInit();
    await loggedOut;
    await rejects;
  });

  it("aborts if the session changes DURING bootstrapSecretStorage (past crypto init)", async () => {
    const { layer, startClient, cryptoApi, resolveSecretStorage } = makeLayer(
      { persist: false },
      { deferSecretStorage: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const pending = layer.bootstrapEncryption(PASSPHRASE);
    const rejects = expect(pending).rejects.toMatchObject({ code: "Unsupported" });
    // Wait until bootstrap is inside bootstrapSecretStorage (blocked on the gate),
    // i.e. it's already past crypto init and the session-changed guard.
    await vi.waitFor(() => {
      expect(cryptoApi.bootstrapSecretStorage).toHaveBeenCalled();
    });
    const loggedOut = layer.logout();
    resolveSecretStorage();
    await loggedOut;
    await rejects;
    // The retired bootstrap must NOT mint recovery-key material for a dead session.
    expect(cryptoApi.createRecoveryKeyFromPassphrase).not.toHaveBeenCalled();
  });

  it("aborts (never returns null) if the session changes during the idempotency readiness reads", async () => {
    const { layer, startClient, cryptoApi, resolveReads } = makeLayer(
      { persist: false },
      { crossSigningReady: true, secretStorageReady: true, keyBackup: true, deferReads: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // All-ready account → the idempotent path. Block it mid-readiness-read
    // (getKeyBackupInfo is the last idempotency read, gated by deferReads).
    const pending = layer.bootstrapEncryption(PASSPHRASE);
    const rejects = expect(pending).rejects.toMatchObject({ code: "Unsupported" });
    await vi.waitFor(() => {
      expect(cryptoApi.getKeyBackupInfo).toHaveBeenCalled();
    });
    const loggedOut = layer.logout();
    resolveReads();
    await loggedOut;
    // Must abort, NOT return { recoveryKey: null } for the retired session.
    await rejects;
  });

  it("session-scopes the crypto callbacks: they no-op once the session is retired (no key leak)", async () => {
    const { layer, startClient, cryptoCallbacks } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    const cb = cryptoCallbacks();
    if (!cb) throw new Error("expected crypto callbacks to be installed");

    // While signed in, the callbacks cache + return the 4S key.
    const key = new Uint8Array([1, 2, 3]);
    cb.cacheSecretStorageKey("k1", {}, key);
    await expect(
      cb.getSecretStorageKey({ keys: { k1: {} } }, "m.cross_signing.master"),
    ).resolves.toEqual(["k1", key]);

    // After logout the (retired) session's callbacks must NOT touch the shared
    // cache — a bootstrap outliving logout can't reseed key material.
    await layer.logout();
    cb.cacheSecretStorageKey("k2", {}, new Uint8Array([9]));
    await expect(cb.getSecretStorageKey({ keys: { k2: {} } }, "name")).resolves.toBeNull();
  });

  it("bootstrapEncryption is idempotent when cross-signing, 4S, AND key backup all exist", async () => {
    const { layer, startClient, cryptoApi } = makeLayer(
      { persist: false },
      { crossSigningReady: true, secretStorageReady: true, keyBackup: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(await layer.bootstrapEncryption(PASSPHRASE)).toEqual({ recoveryKey: null });
    expect(cryptoApi.bootstrapSecretStorage).not.toHaveBeenCalled();
    expect(cryptoApi.bootstrapCrossSigning).not.toHaveBeenCalled();
  });

  it("a repeat bootstrap does NOT re-mint even if backup trust momentarily reports not-ready", async () => {
    // The re-mint hazard: bootstrap idempotency reads backup TRUST, which the SDK
    // enables/propagates asynchronously. A second bootstrap in that window must
    // not fall through and mint a NEW 4S key (which would invalidate the recovery
    // code the user just saved). The per-session flag closes this deterministically.
    const { layer, startClient, cryptoApi } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });

    const first = await layer.bootstrapEncryption(PASSPHRASE);
    expect(first.recoveryKey).toBeTruthy();
    expect(cryptoApi.bootstrapSecretStorage).toHaveBeenCalledTimes(1);

    // Simulate the transient window where backup trust reads as NOT ready.
    cryptoApi.isKeyBackupTrusted.mockResolvedValue({ trusted: false, matchesDecryptionKey: false });
    cryptoApi.getKeyBackupInfo.mockClear();

    const second = await layer.bootstrapEncryption(PASSPHRASE);
    expect(second.recoveryKey).toBeNull(); // idempotent — no new key
    // Proven via the fast path: no re-mint, and the readiness reads were skipped
    // entirely (so a transiently-untrusted read can't cause a re-bootstrap).
    expect(cryptoApi.bootstrapSecretStorage).toHaveBeenCalledTimes(1);
    expect(cryptoApi.getKeyBackupInfo).not.toHaveBeenCalled();
  });

  it("stale-store sweep skips the active + other live tabs' prefixes and deletes only orphans", async () => {
    // IndexedDB is browser-global but sessions are per-tab: the sweep must not
    // delete a store another open tab is using. Each live tab holds a Web Lock
    // for its prefix; the sweep queries held locks and skips them. Simulate a
    // second tab holding chat-crypto:OTHERTAB while this tab sweeps.
    const deleted: string[] = [];
    const idbMock = {
      databases: () =>
        Promise.resolve([
          { name: "chat-crypto:OTHERTAB::matrix-sdk-crypto" }, // another live tab — keep
          { name: "chat-crypto:ORPHAN::matrix-sdk-crypto" }, // orphan — delete
          { name: "chat-crypto:ORPHAN::matrix-sdk-crypto-meta" }, // orphan — delete
          { name: "some-unrelated-db" }, // not ours — never touch
        ]),
      deleteDatabase: (name: string) => {
        deleted.push(name);
        const req: { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    const locksMock = {
      request: (_name: string, cb: () => Promise<unknown>) => {
        void cb(); // runs the executor that stores releaseCryptoLock
        return Promise.resolve();
      },
      query: () =>
        Promise.resolve({ held: [{ name: "chat-crypto-lock:chat-crypto:OTHERTAB" }], pending: [] }),
    };
    vi.stubGlobal("indexedDB", idbMock);
    Object.defineProperty(navigator, "locks", { value: locksMock, configurable: true });
    try {
      const { layer, startClient } = makeLayer({ persist: true });
      await layer.loginPassword(SERVER, "alice", "pw");
      await vi.waitFor(() => {
        expect(startClient).toHaveBeenCalled();
      });
      await layer.logout(); // awaits the sweep
      expect(deleted).toContain("chat-crypto:ORPHAN::matrix-sdk-crypto");
      expect(deleted).toContain("chat-crypto:ORPHAN::matrix-sdk-crypto-meta");
      expect(deleted).not.toContain("chat-crypto:OTHERTAB::matrix-sdk-crypto");
      expect(deleted).not.toContain("some-unrelated-db");
    } finally {
      vi.unstubAllGlobals();
      delete (navigator as { locks?: unknown }).locks;
    }
  });

  it("defaults to a memory-only crypto store when the cleanup primitives are unavailable", async () => {
    // jsdom has no indexedDB.databases() and no navigator.locks → persisting would
    // leave un-sweepable orphans, so the default must be a memory-only store.
    const { layer, initRustCrypto, startClient } = makeLayer(); // no crypto option → default
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(initRustCrypto).toHaveBeenCalledWith(expect.objectContaining({ useIndexedDB: false }));
  });

  it("defaults to a persisted crypto store when databases() + Web Locks ARE available", async () => {
    const idbMock = { databases: () => Promise.resolve([]) };
    const locksMock = {
      request: (_name: string, cb: () => Promise<unknown>) => {
        void cb();
        return Promise.resolve();
      },
      query: () => Promise.resolve({ held: [], pending: [] }),
    };
    vi.stubGlobal("indexedDB", idbMock);
    Object.defineProperty(navigator, "locks", { value: locksMock, configurable: true });
    try {
      // Constructed AFTER the primitives exist, so the default resolves to persisted.
      const { layer, initRustCrypto, startClient } = makeLayer();
      await layer.loginPassword(SERVER, "alice", "pw");
      await vi.waitFor(() => {
        expect(startClient).toHaveBeenCalled();
      });
      expect(initRustCrypto).toHaveBeenCalledWith(expect.objectContaining({ useIndexedDB: true }));
    } finally {
      vi.unstubAllGlobals();
      delete (navigator as { locks?: unknown }).locks;
    }
  });
});

/** The `device_id` passed to the (mocked) loginRequest, or undefined if none. */
const passedDeviceId = (h: { client: MatrixClient }): unknown => {
  const mock = (h.client as unknown as { loginRequest: ReturnType<typeof vi.fn> }).loginRequest;
  return (mock.mock.calls[0]?.[0] as { device_id?: unknown } | undefined)?.device_id;
};

/**
 * Install a fake `navigator.locks` backed by an in-memory held-set, supporting both
 * the plain `request(name, cb)` (queues-then-holds) and the atomic
 * `request(name, { ifAvailable }, cb)` (grants only if free) forms. Returns the
 * held-set so tests can pre-seed "another tab holds it", plus an uninstall fn.
 */
function installFakeLocks(preHeld: string[] = []): { held: Set<string>; uninstall: () => void } {
  const held = new Set(preHeld);
  const request = (name: string, optsOrCb: unknown, maybeCb?: unknown): Promise<unknown> => {
    const ifAvailable =
      typeof optsOrCb === "object" &&
      optsOrCb !== null &&
      (optsOrCb as { ifAvailable?: boolean }).ifAvailable === true;
    const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (lock: unknown) => unknown;
    if (ifAvailable && held.has(name)) return Promise.resolve(cb(null));
    held.add(name);
    // The callback returns a promise held while the lock is; release drops it.
    return Promise.resolve(cb({ name })).finally(() => held.delete(name));
  };
  (navigator as { locks?: unknown }).locks = { request };
  return {
    held,
    uninstall: () => {
      delete (navigator as { locks?: unknown }).locks;
    },
  };
}

describe("WebDataLayer — device_id persistence (invisible reload)", () => {
  afterEach(() => {
    localStorage.clear();
    delete (navigator as { locks?: unknown }).locks;
  });

  it("persists the device id after login and reuses it on the next login", async () => {
    // First login (persisted crypto store) mints + remembers DEV1.
    installFakeLocks();
    const first = makeLayer({ persist: true });
    await first.layer.loginPassword(SERVER, "alice", "pw");
    // Reload = a fresh tab (its Web Locks are gone) sharing localStorage. The next
    // login finds DEV1's lock free → reuses it (persisted crypto store reused).
    installFakeLocks();
    const second = makeLayer({ persist: true });
    await second.layer.loginPassword(SERVER, "alice", "pw");
    expect(passedDeviceId(second)).toBe("DEV1");
  });

  it("mints a fresh device (no reuse) when the crypto store isn't persisted", async () => {
    installFakeLocks();
    const first = makeLayer({ persist: true });
    await first.layer.loginPassword(SERVER, "alice", "pw"); // remembers DEV1
    // Memory-only crypto → a reused device would have no local keys, so don't.
    const second = makeLayer({ persist: false });
    await second.layer.loginPassword(SERVER, "alice", "pw");
    expect(passedDeviceId(second)).toBeUndefined();
  });

  it("does NOT reuse a device whose crypto-store lock another tab holds", async () => {
    installFakeLocks();
    const first = makeLayer({ persist: true });
    await first.layer.loginPassword(SERVER, "alice", "pw"); // remembers DEV1 + holds its lock
    // Concurrent tab: SAME locks, so DEV1's lock is still held by `first`.
    const second = makeLayer({ persist: true });
    await second.layer.loginPassword(SERVER, "alice", "pw");
    expect(passedDeviceId(second)).toBeUndefined();
  });

  it("overlapping logins for different devices don't clobber each other's reuse lock", async () => {
    // The concurrency bug: with a shared pending-lock slot, a second login would
    // overwrite the first's, so the superseded login could free the WRONG lock (and
    // leak its own). With per-attempt local handles, each releases exactly its own.
    const { held } = installFakeLocks();
    // loginPassword keys the remembered device by the NORMALIZED server URL, so seed
    // with the same normalization (URL.toString adds the trailing slash).
    const normServer = new URL(SERVER).toString();
    writePersistedDeviceId(normServer, "alice", "DEVA");
    writePersistedDeviceId(normServer, "bob", "DEVB");
    const h = makeLayer({ persist: true });

    // Hold both loginRequests open so BOTH reuse blocks acquire their locks (A + B)
    // before either resolves; alice resolves first (wins), bob is then superseded.
    let resolveAlice = (): void => undefined;
    let resolveBob = (): void => undefined;
    const client = h.client as unknown as { loginRequest: Mock<() => Promise<unknown>> };
    client.loginRequest
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveAlice = () => {
              r({ access_token: "a", user_id: "@alice:matrix.org", device_id: "DEVA" });
            };
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveBob = () => {
              r({ access_token: "b", user_id: "@bob:matrix.org", device_id: "DEVB" });
            };
          }),
      );

    const aliceOut = h.layer.loginPassword(SERVER, "alice", "pw");
    const bobOut = h.layer.loginPassword(SERVER, "bob", "pw");
    await vi.waitFor(() => {
      expect(client.loginRequest).toHaveBeenCalledTimes(2); // both reuse locks acquired
    });
    expect(held.has("chat-crypto-lock:chat-crypto:DEVA")).toBe(true);
    expect(held.has("chat-crypto-lock:chat-crypto:DEVB")).toBe(true);

    resolveAlice(); // establishes first → wins, adopts lock A
    resolveBob(); // superseded → releases ITS OWN lock (B), not A
    await Promise.allSettled([aliceOut, bobOut]);

    expect(held.has("chat-crypto-lock:chat-crypto:DEVA")).toBe(true); // winner still holds A
    expect(held.has("chat-crypto-lock:chat-crypto:DEVB")).toBe(false); // loser freed exactly B
  });

  it("forgets the device id on logout so a later login mints fresh", async () => {
    installFakeLocks();
    const first = makeLayer({ persist: true });
    await first.layer.loginPassword(SERVER, "alice", "pw"); // remembers DEV1
    await first.layer.logout(); // deactivates the device → forget it
    installFakeLocks();
    const second = makeLayer({ persist: true });
    await second.layer.loginPassword(SERVER, "alice", "pw");
    expect(passedDeviceId(second)).toBeUndefined();
  });
});

describe("WebDataLayer — device isolation mode (M5 slice 6)", () => {
  it("explicitly sets the send-to-all (AllDevices) isolation mode once crypto is up", async () => {
    const { layer, cryptoApi, startClient } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    // The decided default (see the M5 design doc, slice 6): share room keys to
    // ALL of a recipient's devices and never hard-fail a send on verification
    // problems. Honesty comes from the device-list surface, not send failures.
    expect(cryptoApi.setDeviceIsolationMode).toHaveBeenCalledTimes(1);
    expect(cryptoApi.setDeviceIsolationMode).toHaveBeenCalledWith(
      new AllDevicesIsolationMode(false),
    );
    // Ordering: the mode must be in force before the sync loop starts decrypting.
    expect(cryptoApi.setDeviceIsolationMode.mock.invocationCallOrder[0]).toBeLessThan(
      startClient.mock.invocationCallOrder[0] ?? Infinity,
    );
  });

  it("skips the isolation-mode call when crypto init failed (no CryptoApi)", async () => {
    const { layer, cryptoApi, startClient } = makeLayer({ persist: false }, { failInit: true });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    expect(cryptoApi.setDeviceIsolationMode).not.toHaveBeenCalled();
  });
});

describe("WebDataLayer — own devices (M5 slice 6)", () => {
  const login = async (stubOpts: Parameters<typeof makeLayer>[1]) => {
    const made = makeLayer({ persist: false }, stubOpts);
    await made.layer.loginPassword(SERVER, "alice", "pw");
    // Let deferred crypto init settle so getCrypto serves the verification reads.
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });
    return made;
  };

  it("merges the REST device list with per-device cross-signing verdicts", async () => {
    const { layer } = await login({
      devices: [
        { device_id: "DEV1", last_seen_ts: 3_000 },
        { device_id: "LAPTOP", display_name: "Laptop", last_seen_ts: 1_000 },
        { device_id: "TABLET", display_name: "Tablet", last_seen_ts: 2_000 },
      ],
      verificationMap: { DEV1: true, TABLET: false },
    });

    const devices = await layer.listOwnDevices();
    // Current (DEV1) first, then others most-recently-seen first.
    expect(devices.map((d) => d.deviceId)).toEqual(["DEV1", "TABLET", "LAPTOP"]);
    expect(devices[0]).toMatchObject({ isCurrent: true, verified: true, lastSeenTs: 3_000 });
    // TABLET is E2EE-capable but not cross-signed; LAPTOP is unknown to crypto.
    expect(devices[1]).toMatchObject({ verified: false, displayName: "Tablet" });
    expect(devices[2]).toMatchObject({ verified: null, displayName: "Laptop" });
  });

  it("reports verdicts as unknown (null) when crypto never initialized", async () => {
    const { layer } = await login({ omitCrypto: true, devices: [{ device_id: "DEV1" }] });
    const devices = await layer.listOwnDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.verified).toBeNull();
  });

  it("classifies a getDevices network failure as recoverable", async () => {
    const { layer } = await login({ getDevicesFailure: new TypeError("failed to fetch") });
    await expect(layer.listOwnDevices()).rejects.toMatchObject({
      code: "NetworkError",
      recoverable: true,
    });
  });

  it("classifies a getDevices failure in signOutOtherDevices too (no raw escape)", async () => {
    // The bulk sign-out fetches the device list first; that failure must be a
    // DataLayerError (not the raw SDK error) so the hook/inline-error path classifies it.
    const { layer } = await login({ getDevicesFailure: new TypeError("failed to fetch") });
    await expect(layer.signOutOtherDevices("hunter2")).rejects.toMatchObject({
      code: "NetworkError",
      recoverable: true,
    });
  });

  it("signs out another device via the UIA dance (challenge → password retry)", async () => {
    const { layer, deleteDevice } = await login({});
    await layer.signOutDevice("LAPTOP", "hunter2");

    expect(deleteDevice).toHaveBeenCalledTimes(2);
    // Bare attempt first (no auth)…
    expect(deleteDevice.mock.calls[0]).toEqual(["LAPTOP"]);
    // …then the retry echoing the challenge's UIA session with the password.
    expect(deleteDevice.mock.calls[1]?.[1]).toEqual({
      type: "m.login.password",
      identifier: { type: "m.id.user", user: "@alice:matrix.org" },
      password: "hunter2",
      session: "uia-session-1",
    });
  });

  it("skips the retry when the bare attempt succeeds (server grace window)", async () => {
    const { layer, deleteDevice } = await login({ deleteDeviceNoChallenge: true });
    await layer.signOutDevice("LAPTOP", "hunter2");
    expect(deleteDevice).toHaveBeenCalledTimes(1);
  });

  it("maps a rejected password (M_FORBIDDEN) to InvalidInput", async () => {
    const forbidden = new Error("Invalid password") as Error & { errcode: string };
    forbidden.errcode = "M_FORBIDDEN";
    const { layer } = await login({ deleteDeviceFailure: forbidden });
    await expect(layer.signOutDevice("LAPTOP", "wrong")).rejects.toMatchObject({
      code: "InvalidInput",
    });
  });

  it("rejects signing out the CURRENT device without calling the server", async () => {
    const { layer, deleteDevice } = await login({});
    await expect(layer.signOutDevice("DEV1", "hunter2")).rejects.toMatchObject({
      code: "InvalidInput",
    });
    expect(deleteDevice).not.toHaveBeenCalled();
  });
});

describe("WebDataLayer — audit trail for crypto actions (M4 audit remainder)", () => {
  const RECOVERY_CODE = encodeRecoveryKey(new Uint8Array(32)) ?? "";

  it("records key_backup_created ONCE for a fresh bootstrap; idempotent calls stay silent", async () => {
    const { layer } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");

    const first = await layer.bootstrapEncryption(PASSPHRASE);
    expect(first.recoveryKey).toBeTruthy();
    await layer.bootstrapEncryption(PASSPHRASE); // already set up — no second entry

    const page = await layer.getAuditLog(null, null, 50);
    const entries = page.items.filter((e) => e.action === "key_backup_created");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.result).toBe("success");
    // The recovery code is secret material — it must never reach the audit log.
    expect(JSON.stringify(page.items)).not.toContain(first.recoveryKey ?? "@@never@@");
  });

  it("records failed when bootstrap breaks mid-flight (non-input error)", async () => {
    const { layer, cryptoApi } = makeLayer({ persist: false });
    cryptoApi.bootstrapCrossSigning.mockRejectedValue(new Error("server exploded"));
    await layer.loginPassword(SERVER, "alice", "pw");

    await expect(layer.bootstrapEncryption(PASSPHRASE)).rejects.toThrow();
    const page = await layer.getAuditLog(null, null, 50);
    expect(page.items.some((e) => e.action === "key_backup_created" && e.result === "failed")).toBe(
      true,
    );
  });

  it("records key_backup_restored on restore; a WRONG code stays silent; transient failure records failed", async () => {
    const ok = makeLayer({ persist: false }, { hasSecretStorage: true, recoveryKeyMatches: true });
    await ok.layer.loginPassword(SERVER, "alice", "pw");
    await ok.layer.restoreEncryption(RECOVERY_CODE);
    const okPage = await ok.layer.getAuditLog(null, null, 50);
    expect(
      okPage.items.some((e) => e.action === "key_backup_restored" && e.result === "success"),
    ).toBe(true);

    // Wrong code = user-correctable input, not an auditable state change.
    const wrong = makeLayer(
      { persist: false },
      { hasSecretStorage: true, recoveryKeyMatches: false },
    );
    await wrong.layer.loginPassword(SERVER, "alice", "pw");
    await expect(wrong.layer.restoreEncryption(RECOVERY_CODE)).rejects.toMatchObject({
      code: "InvalidInput",
    });
    expect((await wrong.layer.getAuditLog(null, null, 50)).items).toHaveLength(0);

    const transient = makeLayer(
      { persist: false },
      {
        hasSecretStorage: true,
        recoveryKeyMatches: true,
        restoreFailure: new TypeError("failed to fetch"),
      },
    );
    await transient.layer.loginPassword(SERVER, "alice", "pw");
    await expect(transient.layer.restoreEncryption(RECOVERY_CODE)).rejects.toMatchObject({
      code: "NetworkError",
    });
    const transientPage = await transient.layer.getAuditLog(null, null, 50);
    expect(
      transientPage.items.some((e) => e.action === "key_backup_restored" && e.result === "failed"),
    ).toBe(true);
  });

  it("does not audit a refused reset or leak the submitted password", async () => {
    const { layer, cryptoApi } = makeLayer(
      { persist: false },
      { crossSigningReady: true, secretStorageReady: true, keyBackup: true },
    );
    await layer.loginPassword(SERVER, "alice", "pw");
    await expect(layer.resetEncryption("hunter2-secret")).rejects.toMatchObject({
      code: "Unsupported",
    });
    expect(cryptoApi.resetEncryption).not.toHaveBeenCalled();

    const page = await layer.getAuditLog(null, null, 50);
    expect(page.items.some((e) => e.action === "key_backup_created")).toBe(false);
    expect(JSON.stringify(page.items)).not.toContain("hunter2-secret");
  });

  it("aborts a restore whose LAST await (restoreKeyBackup) outlives the session", async () => {
    // Every other await in restoreEncryption is followed by a session guard;
    // this pins the final one: a logout completing while restoreKeyBackup is
    // in flight must abort the call — not resolve success (and not record a
    // key_backup_restored success entry) for a retired session.
    const made = makeLayer(
      { persist: false },
      { hasSecretStorage: true, recoveryKeyMatches: true, deferRestoreKeyBackup: true },
    );
    await made.layer.loginPassword(SERVER, "alice", "pw");
    const audited: string[] = [];
    made.layer.subscribe("audit.emitted", (e) =>
      audited.push(`${e.entry.action}:${e.entry.result}`),
    );

    const restore = made.layer.restoreEncryption(RECOVERY_CODE);
    const rejection = expect(restore).rejects.toMatchObject({ code: "Unsupported" });
    await vi.waitFor(() => {
      expect(made.cryptoApi.restoreKeyBackup).toHaveBeenCalled();
    });
    await made.layer.logout();
    made.resolveRestoreKeyBackup();

    await rejection;
    expect(audited).not.toContain("key_backup_restored:success");
  });

  it("records device_removed for sign-out-device; guards stay silent; server failure records failed", async () => {
    const ok = makeLayer({ persist: false });
    await ok.layer.loginPassword(SERVER, "alice", "pw");
    await ok.layer.signOutDevice("LAPTOP", "pw");
    const okPage = await ok.layer.getAuditLog(null, null, 50);
    const entry = okPage.items.find((e) => e.action === "device_removed");
    expect(entry?.result).toBe("success");
    expect(entry?.target).toEqual({ deviceId: "LAPTOP" });

    // Current-device guard (InvalidInput) → nothing recorded.
    const own = makeLayer({ persist: false });
    await own.layer.loginPassword(SERVER, "alice", "pw");
    await expect(own.layer.signOutDevice("DEV1", "pw")).rejects.toMatchObject({
      code: "InvalidInput",
    });
    expect(
      (await own.layer.getAuditLog(null, null, 50)).items.filter(
        (e) => e.action === "device_removed",
      ),
    ).toHaveLength(0);

    const failing = makeLayer({ persist: false }, { deleteDeviceFailure: new Error("boom 500") });
    await failing.layer.loginPassword(SERVER, "alice", "pw");
    await expect(failing.layer.signOutDevice("LAPTOP", "pw")).rejects.toMatchObject({
      code: "ServerError",
    });
    const failPage = await failing.layer.getAuditLog(null, null, 50);
    expect(failPage.items.some((e) => e.action === "device_removed" && e.result === "failed")).toBe(
      true,
    );
  });
});

describe("WebDataLayer — shield refresh on crypto events (M5 follow-up S2/S3)", () => {
  it("emits timeline.trust_changed when a sender's trust / our cross-signing changes", async () => {
    const made = makeLayer({ persist: false });
    await made.layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });
    const events: string[] = [];
    made.layer.subscribe("timeline.trust_changed", () => events.push("trust"));

    made.emit("userTrustStatusChanged");
    made.emit("crossSigning.keysChanged");
    made.emit("crypto.devicesUpdated");

    expect(events).toEqual(["trust", "trust", "trust"]);
  });

  it("re-emits a late-decrypted event as timeline.event so the page re-shields", async () => {
    const made = makeLayer({ persist: false });
    await made.layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });
    // The decrypt handler resolves the event's room, so give the client one.
    const room = {
      roomId: "!r:matrix.org",
      getMember: () => null,
    };
    (made.client as unknown as { getRoom: ReturnType<typeof vi.fn> }).getRoom.mockReturnValue(room);
    const decrypted = {
      getId: () => "$late",
      getSender: () => "@bob:matrix.org",
      getRoomId: () => "!r:matrix.org",
      getType: () => "m.room.message",
      getTs: () => 500,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: "now readable" }),
      getOriginalContent: () => ({ msgtype: "m.text", body: "now readable" }),
      getUnsigned: () => ({}),
      getTxnId: () => undefined,
      status: null,
      getServerAggregatedRelation: () => undefined,
      getRelation: () => null,
      replacingEvent: () => null,
      replacingEventDate: () => undefined,
    };
    const received: string[] = [];
    made.layer.subscribe("timeline.event", (e) => received.push(e.event.id));

    made.emit("Event.decrypted", decrypted);

    expect(received).toEqual(["$late"]);
  });

  it("stops refreshing after logout (listeners detached)", async () => {
    const made = makeLayer({ persist: false });
    await made.layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });
    const events: string[] = [];
    made.layer.subscribe("timeline.trust_changed", () => events.push("trust"));

    await made.layer.logout();
    made.emit("userTrustStatusChanged");

    expect(events).toEqual([]);
  });
});

describe("WebDataLayer.signOutDevice — SSO user-interactive auth (M6)", () => {
  it("satisfies UIA via the SSO popup for an SSO account (no password)", async () => {
    const seen: string[] = [];
    const handler = vi.fn((url: string) => {
      seen.push(url);
      return Promise.resolve();
    });
    const made = makeLayer(
      { persist: false },
      { deleteDeviceSsoChallenge: true, devices: [{ device_id: "DEV1" }, { device_id: "DEV2" }] },
      undefined,
      handler,
    );
    await made.layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });

    // No password — the account uses SSO, so the popup handler drives re-auth.
    await made.layer.signOutDevice("DEV2", "");

    expect(handler).toHaveBeenCalledTimes(1);
    expect(seen[0]).toContain(
      "/_matrix/client/v3/auth/m.login.sso/fallback/web?session=uia-session-1",
    );
    // The authed retry carries ONLY the session (SSO stage satisfied server-side)
    // — never a password.
    const authed = made.deleteDevice.mock.calls.find(([, auth]) => auth !== undefined);
    expect(authed?.[1]).toEqual({ session: "uia-session-1" });
  });

  it("errors clearly for an SSO account when no popup handler is wired", async () => {
    const made = makeLayer(
      { persist: false },
      { deleteDeviceSsoChallenge: true, devices: [{ device_id: "DEV1" }, { device_id: "DEV2" }] },
    );
    await made.layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });
    await expect(made.layer.signOutDevice("DEV2", "")).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  it("still uses the password stage for a password account (no SSO flow offered)", async () => {
    const made = makeLayer(
      { persist: false },
      { devices: [{ device_id: "DEV1" }, { device_id: "DEV2" }] },
    );
    await made.layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });
    await made.layer.signOutDevice("DEV2", "hunter2");
    const authed = made.deleteDevice.mock.calls.find(([, auth]) => auth !== undefined);
    expect(authed?.[1]).toMatchObject({ type: "m.login.password", password: "hunter2" });
  });
});

describe("WebDataLayer.resetEncryption — SSO accounts (M6)", () => {
  // Reset is REFUSED: resetEncryption deletes key backups + 4S before the UIA
  // callback, so driving it would risk loss before auth succeeds. It must be
  // rejected BEFORE any destructive SDK work — even when a popup handler is wired.
  // SSO device sign-out is non-destructive and stays available.
  it("refuses SSO reset before any destructive SDK work — even with a handler wired", async () => {
    const handler = vi.fn(() => Promise.resolve());
    const made = makeLayer(
      { persist: false },
      { hasSecretStorage: true, crossSigningReady: false },
      undefined,
      handler,
    );
    await made.layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });
    (made.layer as unknown as { session: { authType?: string } }).session.authType = "sso";

    await expect(made.layer.resetEncryption("")).rejects.toMatchObject({ code: "Unsupported" });
    // The destructive SDK reset must NEVER have started, and the popup never opened.
    expect(made.cryptoApi.resetEncryption).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses SSO reset with no handler too (same upfront rejection)", async () => {
    const made = makeLayer(
      { persist: false },
      { hasSecretStorage: true, crossSigningReady: false },
    );
    await made.layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(made.startClient).toHaveBeenCalled();
    });
    (made.layer as unknown as { session: { authType?: string } }).session.authType = "sso";

    await expect(made.layer.resetEncryption("")).rejects.toMatchObject({ code: "Unsupported" });
    expect(made.cryptoApi.resetEncryption).not.toHaveBeenCalled();
  });
});

describe("validateSecretStorageDescriptor", () => {
  // A well-formed AES-HMAC-SHA2 descriptor (16-byte IV + 32-byte MAC).
  const base = { algorithm: "m.secret_storage.v1.aes-hmac-sha2", iv: VALID_IV, mac: VALID_MAC };
  const validSalt = VALID_PASSPHRASE_INFO.salt; // 32 UTF-8 bytes, in [16, 64]

  it("ACCEPTS a well-formed descriptor with NO passphrase block (base58-only key)", () => {
    expect(validateSecretStorageDescriptor(base)).toEqual({ ok: true, hasPassphrase: false });
  });

  it("ACCEPTS a well-formed descriptor WITH a valid passphrase block", () => {
    const info = {
      ...base,
      passphrase: { algorithm: "m.pbkdf2", salt: validSalt, iterations: 500_000 },
    };
    expect(validateSecretStorageDescriptor(info)).toEqual({ ok: true, hasPassphrase: true });
  });

  it("ACCEPTS a passphrase block that explicitly sets bits === 256", () => {
    const info = {
      ...base,
      passphrase: { algorithm: "m.pbkdf2", salt: validSalt, iterations: 500_000, bits: 256 },
    };
    expect(validateSecretStorageDescriptor(info)).toEqual({ ok: true, hasPassphrase: true });
  });

  // The shared malformed-descriptor vector set — every one must be REJECTED so the
  // restore flow never derives/caches a key from a server-controlled descriptor.
  it.each([
    { label: "non-object", info: null },
    { label: "wrong algorithm", info: { ...base, algorithm: "m.secret_storage.v1.plain" } },
    { label: "missing iv", info: { algorithm: base.algorithm, mac: VALID_MAC } },
    { label: "iv not 16 bytes", info: { ...base, iv: encodeBase64(new Uint8Array(8)) } },
    { label: "missing mac", info: { algorithm: base.algorithm, iv: VALID_IV } },
    { label: "mac not 32 bytes", info: { ...base, mac: encodeBase64(new Uint8Array(16)) } },
    {
      label: "unknown passphrase algorithm",
      info: {
        ...base,
        passphrase: { algorithm: "m.scrypt", salt: validSalt, iterations: 500_000 },
      },
    },
    {
      label: "iterations below floor (1)",
      info: { ...base, passphrase: { algorithm: "m.pbkdf2", salt: validSalt, iterations: 1 } },
    },
    {
      label: "iterations above ceiling",
      info: {
        ...base,
        passphrase: { algorithm: "m.pbkdf2", salt: validSalt, iterations: 5_000_001 },
      },
    },
    {
      label: "non-integer iterations",
      info: {
        ...base,
        passphrase: { algorithm: "m.pbkdf2", salt: validSalt, iterations: 200_000.5 },
      },
    },
    {
      label: "salt < 16 UTF-8 bytes",
      info: { ...base, passphrase: { algorithm: "m.pbkdf2", salt: "short", iterations: 500_000 } },
    },
    {
      label: "salt > 64 UTF-8 bytes",
      info: {
        ...base,
        passphrase: { algorithm: "m.pbkdf2", salt: "x".repeat(65), iterations: 500_000 },
      },
    },
    {
      label: "bits !== 256",
      info: {
        ...base,
        passphrase: { algorithm: "m.pbkdf2", salt: validSalt, iterations: 500_000, bits: 128 },
      },
    },
    // A present-but-null passphrase block is malformed, NOT absent — must be rejected (Codex).
    { label: "passphrase present but null", info: { ...base, passphrase: null } },
    // Non-canonical base64 (embedded whitespace) must be rejected even though a forgiving
    // decoder would still yield 16 bytes (Codex).
    {
      label: "iv with embedded whitespace (non-canonical base64)",
      info: { ...base, iv: `${VALID_IV.slice(0, 2)} ${VALID_IV.slice(2)}` },
    },
  ])("REJECTS $label", ({ info }) => {
    expect(validateSecretStorageDescriptor(info).ok).toBe(false);
  });
});

// ─── Recovery-passphrase rotation (Task 4a): staged, interruption-safe ───────────
//
// A strong passphrase that clears the strength policy, distinct from PASSPHRASE so a
// rotation target reads as a genuine change.
const ROTATE_PASSPHRASE = "trombone giraffe velvet harbor lantern 9";
// The four 4S secrets a rotation must carry to the new key (the plan's order).
const ROTATION_SECRETS = [
  "m.cross_signing.master",
  "m.cross_signing.self_signing",
  "m.cross_signing.user_signing",
  "m.megolm_backup.v1",
] as const;

/**
 * A minimal but faithful stateful Secret Storage fake for the rotation tests. It
 * models the per-key ciphertext map and routes BOTH `get` AND `store` through the
 * engine's captured getSecretStorageKey callback: `store` must retrieve each target
 * key to encrypt for it (so a key that isn't cached can't be stored under — the P0
 * that the reordered new-key caching fixes), and `get` decrypts through whichever
 * key is currently cached (so "verify under the new key" behaves exactly as in
 * production). `brokenStore` drops the new key for one secret to model a silent
 * partial re-store; `clobber` replaces a secret's ciphertext map to model a raced
 * cross-device write; `forceDefault` moves the default out from under us.
 *
 * Options seed a not-fully-set-up account: `omitSecret` leaves one secret absent,
 * `crossSigningReady`/`backupExists` drive the required-presence checks.
 */
function makeRotationHarness(
  options: { omitSecret?: string; crossSigningReady?: boolean; backupExists?: boolean } = {},
) {
  const crossSigningReady = options.crossSigningReady ?? true;
  const backupExists = options.backupExists ?? true;
  const keys = new Map<string, { info: Record<string, unknown>; bytes: Uint8Array }>();
  const plain = new Map<string, string>();
  const under = new Map<string, Set<string>>();
  const brokenStore = new Set<string>();
  let def: string | null = null;
  let keyCounter = 0;
  let captured: CapturedCryptoCallbacks | undefined;

  const infoFor = (passphrase?: Record<string, unknown>): Record<string, unknown> => ({
    algorithm: "m.secret_storage.v1.aes-hmac-sha2",
    iv: VALID_IV,
    mac: VALID_MAC,
    name: "Recovery passphrase",
    ...(passphrase ? { passphrase } : {}),
  });
  const register = (bytes: Uint8Array, passphrase?: Record<string, unknown>): string => {
    keyCounter += 1;
    const keyId = `ssk-${String(keyCounter)}`;
    keys.set(keyId, { info: infoFor(passphrase), bytes });
    return keyId;
  };
  // Does the (captured) callback currently hand back a key for this id? Models the
  // SDK needing to retrieve a key before it can encrypt/decrypt with it.
  const keyAvailable = async (id: string, name: string): Promise<boolean> => {
    if (!captured) return true;
    const entry = keys.get(id);
    const keyArg: Record<string, object> = { [id]: entry ? entry.info : {} };
    return (await captured.getSecretStorageKey({ keys: keyArg }, name)) !== null;
  };

  const secretStorage = {
    getDefaultKeyId: () => Promise.resolve(def),
    setDefaultKeyId: (id: string | null) => {
      def = id;
      return Promise.resolve();
    },
    addKey: (_alg: string, opts: { key: Uint8Array; passphrase?: unknown; name?: string }) => {
      const passphrase =
        opts.passphrase && typeof opts.passphrase === "object"
          ? (opts.passphrase as Record<string, unknown>)
          : undefined;
      const keyId = register(opts.key, passphrase);
      const entry = keys.get(keyId);
      return Promise.resolve({ keyId, keyInfo: entry ? entry.info : infoFor() });
    },
    get: async (name: string): Promise<string | undefined> => {
      const ids = under.get(name);
      if (ids === undefined || ids.size === 0) return undefined;
      const keysArg: Record<string, object> = {};
      for (const id of ids) {
        const entry = keys.get(id);
        if (entry) keysArg[id] = entry.info;
      }
      const chosen = captured ? await captured.getSecretStorageKey({ keys: keysArg }, name) : null;
      if (chosen === null) throw new Error("no secret storage key available");
      return plain.get(name);
    },
    store: async (name: string, secret: string | null, ids?: string[] | null): Promise<void> => {
      const targets = ids && ids.length > 0 ? ids : def !== null ? [def] : [];
      const resolved: string[] = [];
      for (const id of targets) {
        // A silent partial-failure model: drop the non-default (new) key for this
        // secret so it never lands under it, even though store "succeeds".
        if (brokenStore.has(name) && id !== def) continue;
        // The SDK must retrieve each target key (to encrypt for it) via the
        // callback; an un-cached key can't be encrypted for → store throws.
        if (!(await keyAvailable(id, name))) {
          throw new Error(`cannot encrypt secret ${name} for uncached key ${id}`);
        }
        resolved.push(id);
      }
      if (secret === null) {
        plain.delete(name);
        under.delete(name);
      } else {
        plain.set(name, secret);
        under.set(name, new Set(resolved));
      }
    },
    isStored: (name: string) => {
      const ids = under.get(name);
      if (ids === undefined || ids.size === 0) return Promise.resolve(null);
      const result: Record<string, unknown> = {};
      for (const id of ids) {
        const entry = keys.get(id);
        if (entry) result[id] = entry.info;
      }
      return Promise.resolve(result);
    },
  };

  // Seed an already-set-up account: an old default key + the secrets under it
  // (minus any deliberately-omitted one).
  const oldBytes = new Uint8Array(32).fill(1);
  const oldKeyId = register(oldBytes, {
    algorithm: "m.pbkdf2",
    salt: "0123456789abcdef0123456789abcdef",
    iterations: 500_000,
  });
  def = oldKeyId;
  for (const name of ROTATION_SECRETS) {
    if (name === options.omitSecret) continue;
    plain.set(name, `secret:${name}`);
    under.set(name, new Set([oldKeyId]));
  }

  const newBytes = new Uint8Array(32).fill(9);
  const bootstrapSecretStorage = vi.fn(() => Promise.resolve());
  const getKeyBackupInfo = vi.fn(() => Promise.resolve(backupExists ? { version: "1" } : null));
  const isCrossSigningReady = vi.fn(() => Promise.resolve(crossSigningReady));
  const createRecoveryKeyFromPassphrase = vi.fn(() =>
    Promise.resolve({
      privateKey: newBytes,
      encodedPrivateKey: "EsNewRotatedRecoveryKey",
      keyInfo: {
        passphrase: {
          algorithm: "m.pbkdf2",
          salt: "fedcba9876543210fedcba9876543210",
          iterations: 500_000,
        },
      },
    }),
  );
  const deleteAccountData = vi.fn(() => Promise.resolve());
  const cryptoApi = {
    getKeyBackupInfo,
    isCrossSigningReady,
    createRecoveryKeyFromPassphrase,
    bootstrapSecretStorage,
    setDeviceIsolationMode: vi.fn(),
  };

  const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
  const client = {
    secretStorage,
    deleteAccountData,
    loginRequest: vi.fn(() =>
      Promise.resolve({ access_token: "t", user_id: "@alice:matrix.org", device_id: "DEVR" }),
    ),
    initRustCrypto: vi.fn(() => Promise.resolve()),
    getCrypto: () => cryptoApi,
    startClient: vi.fn(() => Promise.resolve()),
    stopClient: vi.fn(),
    clearStores: vi.fn(() => Promise.resolve()),
    logout: vi.fn(() => Promise.resolve({})),
    getRooms: () => [],
    getUserId: () => "@alice:matrix.org",
    getUser: () => null,
    baseUrl: SERVER,
    on(this: unknown, event: string, handler: (...a: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set<(...a: unknown[]) => void>();
      set.add(handler);
      listeners.set(event, set);
      return this;
    },
    off(this: unknown, event: string, handler: (...a: unknown[]) => void) {
      listeners.get(event)?.delete(handler);
      return this;
    },
  };
  const createClient: CreateClientFn = (opts) => {
    if (opts.cryptoCallbacks) {
      captured = opts.cryptoCallbacks as unknown as CapturedCryptoCallbacks;
    }
    return client as unknown as MatrixClient;
  };
  const layer = new WebDataLayer({ createClient, crypto: { persist: false } });
  const engine = (
    layer as unknown as {
      cryptoEngine: {
        rotateToPassphrase: (
          passphrase: string,
          opts?: { onStage?: (stage: "added" | "restored" | "switched") => void | Promise<void> },
        ) => Promise<{ recoveryKey: string | null }>;
      };
    }
  ).cryptoEngine;

  return {
    layer,
    engine,
    cryptoApi,
    bootstrapSecretStorage,
    deleteAccountData,
    oldKeyId,
    defaultKeyId: () => def,
    encryptedUnder: (name: string): string[] => [...(under.get(name) ?? new Set<string>())],
    breakStoreFor: (name: string) => brokenStore.add(name),
    // Move the default out from under the rotation (models a raced cross-device
    // switch); used to prove cleanup re-checks the default before deleting.
    forceDefault: (id: string) => {
      def = id;
    },
    // Replace a secret's ciphertext map with a key nobody can retrieve (models a
    // raced device clobbering `encrypted[newKeyId]`); the post-switch self-heal
    // must repair it.
    clobber: (name: string) => {
      under.set(name, new Set(["raced-ghost-key"]));
    },
    // Cache the old default key into the engine (production caches it via
    // restore/bootstrap); a rotation reads the existing secrets through it.
    cacheOldKey: () => {
      captured?.cacheSecretStorageKey(oldKeyId, {}, oldBytes);
    },
  };
}

describe("WebDataLayer — recovery-passphrase rotation (Task 4a)", () => {
  it("rotates: stores all four secrets under the new key, keeps the backup version, switches the default, returns the new escrow", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();
    const oldDefault = h.defaultKeyId();

    const result = await h.layer.changeRecoveryPassphrase(ROTATE_PASSPHRASE);

    // The new base58 escrow is returned; the default switched to a distinct key.
    expect(result.recoveryKey).toBe("EsNewRotatedRecoveryKey");
    const newDefault = h.defaultKeyId();
    expect(newDefault).not.toBeNull();
    expect(newDefault).not.toBe(oldDefault);
    // The passphrase reached key derivation (never a random key).
    expect(h.cryptoApi.createRecoveryKeyFromPassphrase).toHaveBeenCalledWith(ROTATE_PASSPHRASE);
    // NEVER routed through bootstrapSecretStorage (which would reset key backup).
    expect(h.bootstrapSecretStorage).not.toHaveBeenCalled();
    // The backup version was read (guarded), never reset.
    expect(h.cryptoApi.getKeyBackupInfo).toHaveBeenCalled();
    // Every required secret now lives under the NEW key alone (post-commit cleanup
    // dropped the old ciphertext).
    for (const name of ROTATION_SECRETS) {
      expect(h.encryptedUnder(name)).toEqual([newDefault]);
    }
    // The superseded key descriptor was deleted (best-effort cleanup).
    expect(h.deleteAccountData).toHaveBeenCalledWith(`m.secret_storage.key.${h.oldKeyId}`);
  });

  it("aborts at the 'added' stage: the default is unchanged and the old key still recovers (no data loss)", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    await expect(
      h.engine.rotateToPassphrase(ROTATE_PASSPHRASE, {
        onStage: (stage) => {
          if (stage === "added") throw new Error("interrupted after addKey");
        },
      }),
    ).rejects.toThrow("interrupted after addKey");

    // Never switched, and every secret still recoverable under the old key.
    expect(h.defaultKeyId()).toBe(h.oldKeyId);
    for (const name of ROTATION_SECRETS) {
      expect(h.encryptedUnder(name)).toEqual([h.oldKeyId]);
    }
  });

  it("aborts at the 'restored' stage (verified, not yet switched): default unchanged, old key still recovers", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    await expect(
      h.engine.rotateToPassphrase(ROTATE_PASSPHRASE, {
        onStage: (stage) => {
          if (stage === "restored") throw new Error("interrupted before switch");
        },
      }),
    ).rejects.toThrow("interrupted before switch");

    // Default never moved; secrets are dual-stored so the OLD key still recovers all.
    expect(h.defaultKeyId()).toBe(h.oldKeyId);
    for (const name of ROTATION_SECRETS) {
      expect(h.encryptedUnder(name)).toContain(h.oldKeyId);
    }
  });

  it("aborts at the 'switched' stage (after commit): the NEW key is the default and recovers", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    await expect(
      h.engine.rotateToPassphrase(ROTATE_PASSPHRASE, {
        onStage: (stage) => {
          if (stage === "switched") throw new Error("interrupted after switch");
        },
      }),
    ).rejects.toThrow("interrupted after switch");

    // The commit already happened: the new key is the default and the secrets are
    // stored under it (cleanup did not run, so the old ciphertext lingers inertly).
    const newDefault = h.defaultKeyId();
    expect(newDefault).not.toBeNull();
    expect(newDefault).not.toBe(h.oldKeyId);
    for (const name of ROTATION_SECRETS) {
      expect(h.encryptedUnder(name)).toContain(newDefault);
    }
  });

  it("aborts WITHOUT switching the default when a required secret fails to re-store under the new key", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();
    // One secret silently fails to land under the new key — verification must catch it.
    h.breakStoreFor("m.megolm_backup.v1");

    await expect(h.layer.changeRecoveryPassphrase(ROTATE_PASSPHRASE)).rejects.toMatchObject({
      code: "ServerError",
    });

    // No switch: the old key is still the default and still recovers everything.
    expect(h.defaultKeyId()).toBe(h.oldKeyId);
    for (const name of ROTATION_SECRETS) {
      expect(h.encryptedUnder(name)).toContain(h.oldKeyId);
    }
  });

  it("rejects a weak or empty rotation passphrase before any SDK work (strength gate)", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    await expect(h.layer.changeRecoveryPassphrase("weak")).rejects.toMatchObject({
      code: "InvalidInput",
    });
    await expect(h.layer.changeRecoveryPassphrase("")).rejects.toMatchObject({
      code: "InvalidInput",
    });
    // The gate fired before any crypto call, and the default is untouched.
    expect(h.cryptoApi.createRecoveryKeyFromPassphrase).not.toHaveBeenCalled();
    expect(h.defaultKeyId()).toBe(h.oldKeyId);
  });

  it("rejects a concurrent recovery mutation with Conflict (one shared lock)", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    // Start one rotation and, while it is in flight, fire a second — the shared
    // recovery-mutation lock rejects the second with Conflict.
    const first = h.layer.changeRecoveryPassphrase(ROTATE_PASSPHRASE);
    await expect(h.layer.changeRecoveryPassphrase(ROTATE_PASSPHRASE)).rejects.toMatchObject({
      code: "Conflict",
    });
    await expect(first).resolves.toMatchObject({ recoveryKey: "EsNewRotatedRecoveryKey" });
  });

  it("aborts (Unsupported) when there is no default key to rotate — that is fresh setup", async () => {
    // A crypto-capable but not-yet-set-up session: getDefaultKeyId is null, so
    // rotation refuses (the caller must bootstrapEncryption instead).
    const { layer, startClient } = makeLayer({ persist: false });
    await layer.loginPassword(SERVER, "alice", "pw");
    await vi.waitFor(() => {
      expect(startClient).toHaveBeenCalled();
    });
    await expect(layer.changeRecoveryPassphrase(ROTATE_PASSPHRASE)).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  // ── #3 required-presence: never switch to a key that can't recover a secret the
  //    account actually has. ──
  it("aborts when a key backup exists but its megolm secret is absent (never strands the backup)", async () => {
    const h = makeRotationHarness({ omitSecret: "m.megolm_backup.v1", backupExists: true });
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    await expect(h.layer.changeRecoveryPassphrase(ROTATE_PASSPHRASE)).rejects.toMatchObject({
      code: "ServerError",
    });
    // No switch: the old default is intact.
    expect(h.defaultKeyId()).toBe(h.oldKeyId);
  });

  it("aborts when cross-signing is set up but a cross-signing secret is absent", async () => {
    const h = makeRotationHarness({
      omitSecret: "m.cross_signing.user_signing",
      crossSigningReady: true,
    });
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    await expect(h.layer.changeRecoveryPassphrase(ROTATE_PASSPHRASE)).rejects.toMatchObject({
      code: "ServerError",
    });
    expect(h.defaultKeyId()).toBe(h.oldKeyId);
  });

  it("allows a genuinely-not-set-up secret to be absent (no backup → megolm not required)", async () => {
    // No key backup at all, so the megolm secret legitimately doesn't exist — the
    // three cross-signing secrets are present, so rotation succeeds.
    const h = makeRotationHarness({ omitSecret: "m.megolm_backup.v1", backupExists: false });
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    const result = await h.layer.changeRecoveryPassphrase(ROTATE_PASSPHRASE);
    expect(result.recoveryKey).toBe("EsNewRotatedRecoveryKey");
    const newDefault = h.defaultKeyId();
    expect(newDefault).not.toBe(h.oldKeyId);
    for (const name of [
      "m.cross_signing.master",
      "m.cross_signing.self_signing",
      "m.cross_signing.user_signing",
    ]) {
      expect(h.encryptedUnder(name)).toEqual([newDefault]);
    }
    // The absent secret stayed absent — nothing invented under the new key.
    expect(h.encryptedUnder("m.megolm_backup.v1")).toEqual([]);
  });

  // ── #2 self-heal: a raced device clobbers encrypted[newKeyId] between verify and
  //    switch; the post-switch check re-stores the plaintext under the new key. ──
  it("self-heals when a raced device clobbers the new-key ciphertext after the switch", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    const result = await h.engine.rotateToPassphrase(ROTATE_PASSPHRASE, {
      onStage: (stage) => {
        // Simulate another device replacing this secret's ciphertext map right
        // after our switch — the new key can no longer read it.
        if (stage === "switched") h.clobber("m.megolm_backup.v1");
      },
    });

    // Rotation still succeeds; the post-switch self-heal re-stored the clobbered
    // secret under the (now-default) new key.
    expect(result.recoveryKey).toBe("EsNewRotatedRecoveryKey");
    const newDefault = h.defaultKeyId();
    expect(newDefault).not.toBe(h.oldKeyId);
    expect(h.encryptedUnder("m.megolm_backup.v1")).toEqual([newDefault]);
  });

  // ── #4 cleanup re-checks the default before deleting the old descriptor. ──
  it("skips cleanup (never deletes the old descriptor) when a raced device moved the default", async () => {
    const h = makeRotationHarness();
    await h.layer.loginPassword(SERVER, "alice", "pw");
    h.cacheOldKey();

    const result = await h.engine.rotateToPassphrase(ROTATE_PASSPHRASE, {
      onStage: (stage) => {
        // A raced device makes a DIFFERENT key authoritative after our switch.
        if (stage === "switched") h.forceDefault("raced-other-key");
      },
    });

    // Rotation still resolves (cleanup is non-fatal), but the old key descriptor was
    // NOT deleted — a now-authoritative key must never be stranded.
    expect(result.recoveryKey).toBe("EsNewRotatedRecoveryKey");
    expect(h.deleteAccountData).not.toHaveBeenCalled();
  });
});
