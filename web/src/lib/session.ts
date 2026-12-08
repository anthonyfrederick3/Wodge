// Who is using this browser, and the keys they unlocked.
//
// Nothing in here ever sends a passphrase, a recovery key or the account key
// to the server. Sign-in proves knowledge of the passphrase by signing a
// challenge with a key derived from it.

import { ApiError, api, getToken, setToken, whenSealed, whenUnauthorized } from './api';
import { type Bytes, b64, random } from './bytes';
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
import { CryptoError, sign } from './crypto/primitives';
import { type Storage, openStorage } from './store/kv';
import { type Change, SealedStore } from './store/sealed';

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
  /** Keep this browser unlocked across reloads. */
  stayUnlocked: boolean;
  /** Lock after this many idle minutes; 0 never locks. */
  autoLockMinutes: number;
}

const DEFAULT_PREFS: Prefs = { stayUnlocked: true, autoLockMinutes: 30 };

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

interface UnlockCache {
  v: 1;
  me: Me;
  token: string;
  expires: number;
  key: CryptoKey;
  iv: Bytes;
  sealed: Bytes;
}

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

/**
 * Start the app. If this browser holds an unlock cache the account is usable
 * before the first network answer arrives.
 */
export function boot(custom?: Storage): Promise<void> {
  booted ??= (async () => {
    storage = custom ?? (await openStorage());
    const health = fetchHealth();
    const [prefs, remembered] = await Promise.all([
      storage.meta.get<Prefs>('prefs'),
      storage.meta.get<SessionState['remembered']>('account'),
    ]);
    session.prefs = { ...DEFAULT_PREFS, ...prefs };
    session.remembered = remembered ?? null;

    if (typeof BroadcastChannel !== 'undefined' && !custom) {
      tabs = new BroadcastChannel('astronote-session');
      tabs.onmessage = (e) => {
        if (e.data === 'locked' && session.unlocked) void drop('This browser was locked in another tab.');
        if (e.data === 'unlocked' && !session.unlocked) {
          void resume().then((ok) => {
            if (ok) void refreshHealth();
          });
        }
      };
    }
    whenUnauthorized(() => {
      if (session.unlocked) void lock('You were signed out. Sign in again to continue.');
    });
    whenSealed(() => {
      if (session.phase !== 'sealed') void refreshHealth();
    });

    if (await resume()) {
      session.phase = 'ready';
      emit();
      // Confirm in the background that the server still accepts this session.
      void health.then((h) => {
        session.health = h;
        session.phase = phaseFor(h);
        emit();
        if (h && !h.sealed) void api('GET', '/me').catch(() => {});
      });
      return;
    }
    session.health = await health;
    session.phase = phaseFor(session.health);
    emit();
  })();
  return booted;
}

async function resume(): Promise<boolean> {
  try {
    const cache = await storage.meta.get<UnlockCache>('unlock');
    if (!cache || cache.v !== 1 || cache.expires <= Date.now()) return false;
    const ak = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: cache.iv as BufferSource }, cache.key, cache.sealed as BufferSource),
    );
    const keys = accountKeys(ak);
    const store = new SealedStore(storage.kv, keys.localKey, cache.me.uid);
    const device = await store.get<DeviceKeys>('device');
    if (!device || device.id !== cache.me.deviceId) return false;
    setToken(cache.token);
    session.unlocked = { me: cache.me, keys, device, store, expires: cache.expires };
    for (const fn of enterHooks) await fn(session.unlocked);
    return true;
  } catch {
    return false;
  }
}

async function saveUnlockCache(u: Unlocked, token: string): Promise<void> {
  if (!session.prefs.stayUnlocked) {
    await storage.meta.del('unlock');
    return;
  }
  // A non-extractable key: the page can use it to decrypt the account key
  // after a reload, but script cannot read the key itself out of the browser.
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = random(12);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, u.keys.ak as BufferSource),
  );
  const cache: UnlockCache = { v: 1, me: u.me, token, expires: u.expires, key, iv, sealed };
  await storage.meta.set('unlock', cache);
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

const MIN_PASSPHRASE_LENGTH = 12;
const TOP_PASSPHRASE_SCORE = 4;
const PASSPHRASE_LENGTH_HINT = `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`;
export const NEW_PASSPHRASE_HELP = `${PASSPHRASE_LENGTH_HINT} A Strong rating is required.`;

/** A rough strength estimate: bits of entropy if the characters were random. */
export function passphraseStrength(p: string): { score: 0 | 1 | 2 | 3 | 4; hint: string } {
  if (!p) return { score: 0, hint: '' };
  const characters = [...p];
  if (characters.length < MIN_PASSPHRASE_LENGTH) return { score: 1, hint: `Too short. ${PASSPHRASE_LENGTH_HINT}` };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(p)) pool += 32;
  const unique = new Set(characters).size;
  const bits = Math.log2(Math.max(pool, 2)) * Math.min(characters.length, unique * 2.5);
  const words = p.trim().split(/\s+/).length;
  if (bits < 50) return { score: 2, hint: 'Weak. Add a few more words.' };
  if (bits < 70) return { score: 3, hint: words >= 3 ? 'Good.' : 'Good. A sentence you can remember is even better.' };
  return { score: TOP_PASSPHRASE_SCORE, hint: 'Strong.' };
}

export function newPassphraseProblem(passphrase: string): string | undefined {
  const { score } = passphraseStrength(passphrase);
  if (score === TOP_PASSPHRASE_SCORE) return;
  return score < 2 ? PASSPHRASE_LENGTH_HINT : 'Reach the Strong rating by adding several unrelated words.';
}

function requireNewPassphrase(passphrase: string): void {
  const problem = newPassphraseProblem(passphrase);
  if (problem) throw new CryptoError(problem);
}

async function enter(
  res: { token: string; expires: number; user: { id: string; username: string; display_name: string; account_pub: string } },
  keys: AccountKeys,
  device: DeviceKeys,
  store: SealedStore,
): Promise<void> {
  setToken(res.token);
  const me: Me = {
    uid: res.user.id,
    username: res.user.username,
    displayName: res.user.display_name,
    accountPub: res.user.account_pub,
    deviceId: device.id,
  };
  session.unlocked = { me, keys, device, store, expires: res.expires };
  session.remembered = { username: me.username, displayName: me.displayName };
  session.notice = null;
  await Promise.all([
    saveUnlockCache(session.unlocked, res.token),
    storage.meta.set('account', session.remembered),
    rememberDevice(me.username, device.id),
  ]);
  for (const fn of enterHooks) await fn(session.unlocked);
  session.phase = 'ready';
  emit();
  tabs?.postMessage('unlocked');
}

async function rememberDevice(username: string, deviceId: string | null): Promise<void> {
  const known = (await storage.meta.get<Record<string, string>>('devices')) ?? {};
  if (deviceId) known[username] = deviceId;
  else delete known[username];
  await storage.meta.set('devices', known);
}

export interface SignUpInput {
  username: string;
  displayName: string;
  passphrase: string;
}

/** Create an account. Returns the recovery key, which is shown exactly once. */
export async function signUp(input: SignUpInput): Promise<{ recoveryKey: string }> {
  requireNewPassphrase(input.passphrase);
  const username = normalizeUsername(input.username);
  const kdf = newKdfParams();
  const unlock = unlockKeys(await stretch(input.passphrase, kdf));
  const ak = newAccountKey();
  const keys = accountKeys(ak);
  const recoveryKey = newRecoveryKey();
  const recovery = recoveryUnlockKeys(recoveryKey);
  const device = newDevice(keys, deviceLabel());
  const opks = newOneTimeKeys(device, PREKEY_BATCH);

  const res = await api(
    'POST',
    '/auth/register',
    {
      username,
      display_name: input.displayName.trim() || username,
      kdf,
      auth_pub: b64(unlock.auth.pub),
      wrapped_ak: wrapAccountKey(unlock.kek, ak),
      recovery_auth_pub: b64(recovery.auth.pub),
      recovery_wrapped_ak: wrapAccountKey(recovery.kek, ak),
      account_pub: b64(keys.accountSign.pub),
      device: devicePublic(device, opks.publicKeys),
    },
    { token: null },
  );
  const store = new SealedStore(storage.kv, keys.localKey, res.user.id);
  await store.clear();
  await store.write([['device', device], ...opkRecords(opks.privateKeys)]);
  await enter(res, keys, device, store);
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
  method: 'passphrase' | 'recovery',
  unlockFor: (kdf: KdfParams) => Promise<UnlockKeys>,
) {
  const start = await api('POST', '/auth/start', { username, method }, { token: null });
  const unlock = await unlockFor(start.kdf);
  const known = (await storage.meta.get<Record<string, string>>('devices')) ?? {};
  const res = await api(
    'POST',
    '/auth/finish',
    {
      username,
      method,
      challenge: start.challenge,
      signature: b64(sign(unlock.auth.priv, authMessage(method, username, start.challenge))),
      device_id: known[username],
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
  const store = new SealedStore(storage.kv, keys.localKey, res.user.id);
  let device = await store.get<DeviceKeys>('device');
  if (device && res.device_id === device.id) {
    await enter(res, keys, device, store);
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
    await enter({ ...res, token: added.token, expires: added.expires }, keys, device!, store);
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

/**
 * Get back in with the recovery key and set a new passphrase. The account key
 * does not change, so everything stored stays readable.
 */
export async function recover(usernameRaw: string, recoveryKey: string, newPassphrase: string): Promise<void> {
  requireNewPassphrase(newPassphrase);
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
  await saveUnlockCache(u, res.token);
  if (old) void api('POST', '/auth/logout', {}, { token: old }).catch(() => {});
  return u;
}

export async function changePassphrase(current: string, next: string): Promise<void> {
  requireNewPassphrase(next);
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
export async function replaceRecoveryKey(passphrase: string): Promise<string> {
  const u = await reauthenticate(passphrase);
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
  // Without a health answer yet, assume the server is there: sign-in will say otherwise.
  session.phase = session.health ? phaseFor(session.health) : 'signed-out';
  emit();
}

/** Drop the keys. The passphrase is needed to get back in. */
export async function lock(notice: string | null = null): Promise<void> {
  if (!session.unlocked) return;
  const token = getToken();
  await storage.meta.del('unlock');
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
  await storage.meta.del('unlock');
  await drop(null);
  await Promise.all([u.store.clear(), storage.meta.del('account'), rememberDevice(u.me.username, null)]);
  session.remembered = null;
  emit();
  tabs?.postMessage('locked');
}

export async function setPrefs(change: Partial<Prefs>): Promise<void> {
  session.prefs = { ...session.prefs, ...change };
  await storage.meta.set('prefs', session.prefs);
  if (session.unlocked) {
    const token = getToken();
    if (token) await saveUnlockCache(session.unlocked, token);
  }
  emit();
}

export function requireUnlocked(): Unlocked {
  if (!session.unlocked) throw new ApiError(401, 'unauthorized', 'Sign in to continue.');
  return session.unlocked;
}
