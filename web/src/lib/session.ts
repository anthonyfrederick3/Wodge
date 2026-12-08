// Who is using this browser, and the keys they unlocked.
//
// Nothing in here ever sends a passphrase, a recovery key or the account key
// to the server. Sign-in proves knowledge of the passphrase by signing a
// challenge with a key derived from it.

import { ApiError, api, getToken, setToken, whenSealed, whenUnauthorized } from './api';
import { type Bytes, b64, utf8 } from './bytes';
import {
  type AccountKeys,
  type DeviceKeys,
  type KdfParams,
  type UnlockKeys,
  accountKeys,
  authMessage,
  devicePublic,
  newAccountKey,
  newDevice,
  newKdfParams,
  newOneTimeKeys,
  newRecoveryKey,
  recoveryUnlockKeys,
  stretch,
  unlockKeys,
  unwrapAccountKey,
  wrapAccountKey,
} from './crypto/keys';
import { CryptoError, digest, sign } from './crypto/primitives';
import { type Storage, openStorage } from './store/kv';
import { type Change, SealedStore } from './store/sealed';
import { SessionKV } from './store/session-kv';

export interface Health {
  initialized: boolean;
  sealed: boolean;
  version: string;
  dev: boolean;
  time: number;
  term: number;
  seal: { type: string; shares: number; threshold: number; progress: number } | null;
}

export interface Me {
  uid: string;
  username: string;
  displayName: string;
  accountPub: string;
  deviceId: string;
}

export interface Unlocked {
  me: Me;
  keys: AccountKeys;
  device: DeviceKeys;
  store: SealedStore;
  local: SessionKV;
  expires: number;
}

/**
 * starting    nothing known yet
 * offline     the server cannot be reached and nothing is unlocked
 * setup       the server has never been initialised
 * sealed      the server holds no keys until an operator unseals it
 * signed-out  ready for sign-in
 * ready       unlocked
 */
export type Phase = 'starting' | 'offline' | 'setup' | 'sealed' | 'signed-out' | 'ready';

export interface Prefs {
  /** Lock after this many idle minutes; 0 never locks. */
  autoLockMinutes: number;
}

const DEFAULT_PREFS: Prefs = { autoLockMinutes: 30 };

export interface SessionState {
  phase: Phase;
  health: Health | null;
  unlocked: Unlocked | null;
  /** The last account used in this browser, to prefill sign-in. */
  remembered: { username: string; displayName: string } | null;
  prefs: Prefs;
  /** Why the last session ended, shown once on the sign-in screen. */
  notice: string | null;
}

export const session: SessionState = {
  phase: 'starting',
  health: null,
  unlocked: null,
  remembered: null,
  prefs: DEFAULT_PREFS,
  notice: null,
};

type Listener = (s: SessionState) => void;
const listeners = new Set<Listener>();
const enterHooks = new Set<(u: Unlocked) => void | Promise<void>>();
const leaveHooks = new Set<() => void | Promise<void>>();

export function watchSession(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Run when an account is unlocked, including on resume after a reload. */
export const onUnlock = (fn: (u: Unlocked) => void | Promise<void>): void => void enterHooks.add(fn);
/** Run just before keys are dropped. */
export const onLock = (fn: () => void | Promise<void>): void => void leaveHooks.add(fn);

function emit(): void {
  for (const fn of listeners) fn(session);
}

let storage: Storage;
let tabs: BroadcastChannel | null = null;

export const getStorage = (): Storage => storage;

// -------------------------------------------------------------- start-up

export async function fetchHealth(): Promise<Health | null> {
  try {
    return await api<Health>('GET', '/sys/health', undefined, { token: null });
  } catch {
    return null;
  }
}

function phaseFor(health: Health | null): Phase {
  if (!health) return session.unlocked ? 'ready' : 'offline';
  if (!health.initialized) return 'setup';
  if (health.sealed) return 'sealed';
  return session.unlocked ? 'ready' : 'signed-out';
}

/** Ask the server how it is and move to the matching phase. */
export async function refreshHealth(): Promise<Health | null> {
  const health = await fetchHealth();
  session.health = health ?? session.health;
  session.phase = phaseFor(health);
  emit();
  return health;
}

let booted: Promise<void> | null = null;

/** Start a signed-out web session. Account keys are unlocked only after sign-in. */
export function boot(custom?: Storage): Promise<void> {
  booted ??= (async () => {
    storage = custom ?? (await openStorage());
    const health = fetchHealth();
    const prefs = await storage.meta.get<Prefs>('prefs');
    await storage.meta.del('account');
    session.prefs = { autoLockMinutes: prefs?.autoLockMinutes ?? DEFAULT_PREFS.autoLockMinutes };
    const legacy = await storage.meta.get<{ token?: unknown }>('unlock');
    if (legacy) {
      await storage.meta.del('unlock');
      if (typeof legacy.token === 'string') {
        void api('POST', '/auth/logout', {}, { token: legacy.token }).catch(() => {});
      }
    }

    if (typeof BroadcastChannel !== 'undefined' && !custom) {
      tabs = new BroadcastChannel('astronote-session');
      tabs.onmessage = (e) => {
        if (e.data === 'locked' && session.unlocked) void drop('This browser was locked in another tab.');
      };
    }
    whenUnauthorized(() => {
      if (session.unlocked) void lock('You were signed out. Sign in again to continue.');
    });
    whenSealed(() => {
      if (session.phase !== 'sealed') void refreshHealth();
    });

    session.health = await health;
    session.phase = phaseFor(session.health);
    emit();
  })();
  return booted;
}

// ------------------------------------------------------------ signing in

function deviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Script';
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

export const normalizeUsername = (raw: string): string => raw.trim().toLowerCase();

/** Problems with a username, or null if it is fine. Mirrors the server's rule. */
export function usernameProblem(raw: string): string | null {
  const name = normalizeUsername(raw);
  if (name.length < 3) return 'Use at least 3 characters.';
  if (name.length > 32) return 'Use at most 32 characters.';
  if (!/^[a-z0-9._-]+$/.test(name)) return 'Use letters, digits, dots, dashes or underscores.';
  return null;
}

/** A rough strength estimate: bits of entropy if the characters were random. */
export function passphraseStrength(p: string): { score: 0 | 1 | 2 | 3 | 4; hint: string } {
  if (!p) return { score: 0, hint: '' };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(p)) pool += 32;
  const characters = [...p];
  const unique = new Set(characters).size;
  const bits = Math.log2(Math.max(pool, 2)) * Math.min(characters.length, unique * 2.5);
  const words = p.trim().split(/\s+/).length;
  if (characters.length < 12) return { score: 1, hint: 'Use at least 12 characters.' };
  if (bits < 50) return { score: 2, hint: 'Weak. Add a few more words.' };
  if (bits < 70) return { score: 3, hint: words >= 3 ? 'Good.' : 'Good. A sentence you can remember is even better.' };
  return { score: 4, hint: 'Strong.' };
}

/** Apply the same rule anywhere the browser creates a new passphrase. */
export function passphraseProblem(value: string): string | null {
  if ([...value].length < 12) return 'Use at least 12 characters.';
  if (passphraseStrength(value).score < 4) return 'Use a strong passphrase. Add a few more unrelated words.';
  return null;
}

function requireStrongPassphrase(value: string): void {
  const problem = passphraseProblem(value);
  if (problem) throw new CryptoError(problem);
}

async function enter(
  res: { token: string; expires: number; user: { id: string; username: string; display_name: string; account_pub: string } },
  keys: AccountKeys,
  device: DeviceKeys,
  store: SealedStore,
  local: SessionKV,
): Promise<void> {
  setToken(res.token);
  const me: Me = {
    uid: res.user.id,
    username: res.user.username,
    displayName: res.user.display_name,
    accountPub: res.user.account_pub,
    deviceId: device.id,
  };
  session.unlocked = { me, keys, device, store, local, expires: res.expires };
  session.remembered = { username: me.username, displayName: me.displayName };
  session.notice = null;
  await rememberDevice(me.username, device.id);
  for (const fn of enterHooks) await fn(session.unlocked);
  session.phase = 'ready';
  emit();
}

function deviceLocator(username: string): string {
  return b64(digest(utf8(`astro-device-locator-v1
${username}`)));
}

async function deviceLocators(): Promise<Record<string, string>> {
  const locators = (await storage.meta.get<Record<string, string>>('device-locators')) ?? {};
  const legacy = await storage.meta.get<Record<string, string>>('devices');
  if (legacy) {
    for (const [username, deviceId] of Object.entries(legacy)) {
      locators[deviceLocator(username)] ??= deviceId;
    }
    await storage.meta.set('device-locators', locators);
    await storage.meta.del('devices');
  }
  return locators;
}

async function rememberDevice(username: string, deviceId: string | null): Promise<void> {
  const known = await deviceLocators();
  const locator = deviceLocator(username);
  if (deviceId) known[locator] = deviceId;
  else delete known[locator];
  await storage.meta.set('device-locators', known);
}

async function accountStore(keys: AccountKeys, uid: string): Promise<{ store: SealedStore; local: SessionKV }> {
  const local = new SessionKV(storage.kv, `u/${uid}/`);
  await local.migrate();
  return { store: new SealedStore(local, keys.localKey, uid), local };
}

export interface SignUpInput {
  username: string;
  displayName: string;
  passphrase?: string;
  oidcGrant?: string;
  enrollmentCode?: string;
}

/** Prepare keys locally before the person confirms that they saved the recovery key. */
export async function prepareSignUp(input: SignUpInput): Promise<{ recoveryKey: string; enroll(): Promise<void> }> {
  const username = normalizeUsername(input.username);
  const ak = newAccountKey();
  let passphrase = {};
  if (input.passphrase !== undefined) {
    requireStrongPassphrase(input.passphrase);
    const kdf = newKdfParams();
    const unlock = unlockKeys(await stretch(input.passphrase, kdf));
    passphrase = { kdf, auth_pub: b64(unlock.auth.pub), wrapped_ak: wrapAccountKey(unlock.kek, ak) };
  }
  const keys = accountKeys(ak);
  const recoveryKey = newRecoveryKey();
  const recovery = recoveryUnlockKeys(recoveryKey);
  const device = newDevice(keys, deviceLabel());
  const opks = newOneTimeKeys(device, PREKEY_BATCH);

  const enroll = async (): Promise<void> => {
    const res = await api(
      'POST',
      '/auth/register',
      {
        username,
        display_name: input.displayName.trim() || username,
        ...passphrase,
        oidc_grant: input.oidcGrant,
        enrollment_code: input.enrollmentCode,
        recovery_auth_pub: b64(recovery.auth.pub),
        recovery_wrapped_ak: wrapAccountKey(recovery.kek, ak),
        account_pub: b64(keys.accountSign.pub),
        device: devicePublic(device, opks.publicKeys),
      },
      { token: null },
    );
    const { store, local } = await accountStore(keys, res.user.id);
    if (input.enrollmentCode) {
      await Promise.all(['sess/', 'opk/', 'pin/'].map((prefix) => store.clear(prefix)));
    } else {
      await store.clear();
    }
    await store.write([['device', device], ...opkRecords(opks.privateKeys)]);
    await enter(res, keys, device, store, local);
  };
  return { recoveryKey, enroll };
}

export async function signUp(input: SignUpInput): Promise<{ recoveryKey: string }> {
  const { recoveryKey, enroll } = await prepareSignUp(input);
  await enroll();
  return { recoveryKey };
}

export const PREKEY_BATCH = 50;

export function opkRecords(keys: { id: number; priv: string }[]): Change[] {
  return keys.map((k) => [`opk/${k.id}`, k.priv] as Change);
}

/** Thrown when the account already has as many browsers as the server allows. */
export class TooManyDevices extends Error {
  constructor(
    readonly devices: { id: string; label: string; last_seen: number }[],
    readonly retry: (removeId: string) => Promise<void>,
  ) {
    super('This account is already open in the maximum number of browsers.');
    this.name = 'TooManyDevices';
  }
}

async function authenticate(
  username: string,
  method: 'passphrase' | 'recovery' | 'oidc',
  unlockFor: (kdf: KdfParams) => Promise<UnlockKeys>,
  oidcGrant?: string,
) {
  const start = await api('POST', '/auth/start', { username, method, oidc_grant: oidcGrant }, { token: null });
  const unlock = await unlockFor(start.kdf);
  const known = await deviceLocators();
  const res = await api(
    'POST',
    '/auth/finish',
    {
      username,
      method,
      challenge: start.challenge,
      signature: b64(sign(unlock.auth.priv, authMessage(method, username, start.challenge))),
      device_id: known[deviceLocator(username)],
      oidc_grant: oidcGrant,
    },
    { token: null },
  );
  let ak: Bytes;
  try {
    ak = unwrapAccountKey(unlock.kek, res.wrapped_ak);
  } catch {
    throw new CryptoError('The server returned an account key this secret does not open.');
  }
  const keys = accountKeys(ak);
  if (res.user.account_pub !== b64(keys.accountSign.pub)) {
    throw new CryptoError('The server returned a different identity than the one this account was created with.');
  }
  return { res, keys, unlock };
}

/** Finish a sign-in: reuse this browser's device, or register it as a new one. */
async function attach(res: any, keys: AccountKeys): Promise<void> {
  const { store, local } = await accountStore(keys, res.user.id);
  // A replacement account key cannot open the previous device's key record.
  let device: DeviceKeys | undefined;
  try {
    device = await store.get<DeviceKeys>('device');
  } catch (error) {
    if (!(error instanceof CryptoError)) throw error;
    await store.clear('pin/');
  }
  if (device && res.device_id === device.id) {
    await enter(res, keys, device, store, local);
    return;
  }
  // A new browser, or one that was removed from the account elsewhere. Old
  // message sessions belong to the removed device and are of no use now.
  await Promise.all([store.clear('sess/'), store.clear('opk/')]);
  device = newDevice(keys, deviceLabel());
  const opks = newOneTimeKeys(device, PREKEY_BATCH);
  await store.write([['device', device], ...opkRecords(opks.privateKeys)]);
  const register = async () => {
    const added = await api('POST', '/devices', { device: devicePublic(device!, opks.publicKeys) }, { token: res.token });
    await enter({ ...res, token: added.token, expires: added.expires }, keys, device!, store, local);
  };
  try {
    await register();
  } catch (e) {
    if (e instanceof ApiError && e.code === 'too_many_devices') {
      const me = await api('GET', '/me', undefined, { token: res.token });
      throw new TooManyDevices(me.devices, async (removeId) => {
        await api('DELETE', `/devices/${removeId}`, undefined, { token: res.token });
        await register();
      });
    }
    throw e;
  }
}

export async function signIn(usernameRaw: string, passphrase: string): Promise<void> {
  const username = normalizeUsername(usernameRaw);
  const { res, keys } = await authenticate(username, 'passphrase', async (kdf) => unlockKeys(await stretch(passphrase, kdf)));
  await attach(res, keys);
}

export async function signInWithOidc(username: string, recoveryKey: string, grant: string): Promise<void> {
  const unlock = recoveryUnlockKeys(recoveryKey);
  const { res, keys } = await authenticate(username, 'oidc', async () => unlock, grant);
  await attach(res, keys);
}

export async function refreshPassphraseSession(passphrase: string): Promise<void> {
  await reauthenticate(passphrase);
}

/**
 * Get back in with the recovery key and set a new passphrase. The account key
 * does not change, so everything stored stays readable.
 */
export async function recover(usernameRaw: string, recoveryKey: string, newPassphrase: string): Promise<void> {
  requireStrongPassphrase(newPassphrase);
  const username = normalizeUsername(usernameRaw);
  const recovery = recoveryUnlockKeys(recoveryKey);
  const { res, keys } = await authenticate(username, 'recovery', async () => recovery);
  const kdf = newKdfParams();
  const unlock = unlockKeys(await stretch(newPassphrase, kdf));
  await api(
    'POST',
    '/auth/passphrase',
    { kdf, auth_pub: b64(unlock.auth.pub), wrapped_ak: wrapAccountKey(unlock.kek, keys.ak) },
    { token: res.token },
  );
  await attach(res, keys);
}

/** Prove the passphrase again and switch to the fresh token the server issues. */
async function reauthenticate(passphrase: string): Promise<Unlocked> {
  const u = session.unlocked;
  if (!u) throw new Error('Nothing is unlocked.');
  const old = getToken();
  const { res } = await authenticate(u.me.username, 'passphrase', async (kdf) => unlockKeys(await stretch(passphrase, kdf)));
  setToken(res.token);
  u.expires = res.expires;
  if (old) void api('POST', '/auth/logout', {}, { token: old }).catch(() => {});
  return u;
}

export async function changePassphrase(current: string, next: string): Promise<void> {
  requireStrongPassphrase(next);
  const u = await reauthenticate(current);
  const kdf = newKdfParams();
  const unlock = unlockKeys(await stretch(next, kdf));
  await api('POST', '/auth/passphrase', {
    kdf,
    auth_pub: b64(unlock.auth.pub),
    wrapped_ak: wrapAccountKey(unlock.kek, u.keys.ak),
  });
}

/** Replace the recovery key. Returns the new one; the old one stops working. */
export async function replaceRecoveryKey(passphrase?: string): Promise<string> {
  const u = passphrase ? await reauthenticate(passphrase) : requireUnlocked();
  const recoveryKey = newRecoveryKey();
  const recovery = recoveryUnlockKeys(recoveryKey);
  await api('POST', '/auth/recovery', {
    recovery_auth_pub: b64(recovery.auth.pub),
    recovery_wrapped_ak: wrapAccountKey(recovery.kek, u.keys.ak),
  });
  return recoveryKey;
}

// --------------------------------------------------------------- leaving

async function drop(notice: string | null): Promise<void> {
  for (const fn of leaveHooks) {
    try {
      await fn();
    } catch {
      // Leaving must not fail halfway.
    }
  }
  setToken(null);
  session.unlocked = null;
  session.notice = notice;
  session.remembered = null;
  // Without a health answer yet, assume the server is there: sign-in will say otherwise.
  session.phase = session.health ? phaseFor(session.health) : 'signed-out';
  emit();
}

/** Drop the keys. The passphrase is needed to get back in. */
export async function lock(notice: string | null = null): Promise<void> {
  if (!session.unlocked) return;
  const token = getToken();
  await drop(notice);
  tabs?.postMessage('locked');
  if (token) void api('POST', '/auth/logout', {}, { token }).catch(() => {});
}

/** Sign out, remove this browser from the account and erase what it stored. */
export async function forgetThisBrowser(): Promise<void> {
  const u = session.unlocked;
  if (!u) return;
  try {
    await api('DELETE', `/devices/${u.me.deviceId}`);
  } catch (e) {
    // Offline: the device stays listed, and can be removed from another browser.
    if (!(e instanceof ApiError)) throw e;
  }
  await drop(null);
  await Promise.all([u.store.clear(), rememberDevice(u.me.username, null)]);
  session.remembered = null;
  emit();
  tabs?.postMessage('locked');
}

export async function setPrefs(change: Partial<Prefs>): Promise<void> {
  session.prefs = { ...session.prefs, ...change };
  await storage.meta.set('prefs', session.prefs);
  emit();
}

export function requireUnlocked(): Unlocked {
  if (!session.unlocked) throw new ApiError(401, 'unauthorized', 'Sign in to continue.');
  return session.unlocked;
}
