// The account key hierarchy.
//
//   passphrase --Argon2id--> master key --HKDF--> sign-in key (Ed25519)
//                                       \--HKDF--> key-wrapping key
//   recovery key ------HKDF-----------> the same two, for recovery
//
//   account key (random, 256 bit): stored on the server wrapped twice, once
//   under each key-wrapping key. Everything else is derived from it:
//
//     account signing key   certifies this account's devices
//     vault key             wraps per-item keys
//     files key             wraps per-file keys
//     local key             encrypts what this browser keeps in IndexedDB
//
// Changing the passphrase re-wraps the account key and nothing else. This is
// the same shape as OpenBao's unseal key -> root key -> keyring chain, moved
// into the browser so the server never holds the top of it.

import { type Bytes, b64, concat, random, unb64, utf8 } from '../bytes';
import {
  type KeyPair,
  CryptoError,
  derive,
  dhKeyPair,
  open,
  seal,
  sign,
  signingKeyPair,
  verify,
} from './primitives';

export interface KdfParams {
  alg: 'argon2id';
  /** Memory in KiB. */
  m: number;
  t: number;
  p: number;
  salt: string;
}

/** RFC 9106's second recommended parameter set, single lane: 64 MiB, 3 passes. */
export function newKdfParams(): KdfParams {
  return { alg: 'argon2id', m: 65536, t: 3, p: 1, salt: b64(random(16)) };
}

let kdfWorker: Worker | null = null;
let kdfSeq = 0;

async function argon2(passphrase: string, params: KdfParams): Promise<Bytes> {
  const { argon2id } = await import('hash-wasm');
  return argon2id({
    password: passphrase.normalize('NFKC'),
    salt: unb64(params.salt),
    memorySize: params.m,
    iterations: params.t,
    parallelism: params.p,
    hashLength: 32,
    outputType: 'binary',
  });
}

/**
 * Stretch the passphrase. In the browser this runs in a worker so the page
 * stays responsive for the few hundred milliseconds it takes.
 */
export function stretch(passphrase: string, params: KdfParams): Promise<Bytes> {
  if (params.alg !== 'argon2id') throw new CryptoError('unsupported key derivation');
  if (typeof Worker === 'undefined') return argon2(passphrase, params);
  kdfWorker ??= new Worker(new URL('./kdf.worker.ts', import.meta.url), { type: 'module' });
  const worker = kdfWorker;
  const id = ++kdfSeq;
  return new Promise((resolve, reject) => {
    const onMessage = (e: MessageEvent) => {
      if (e.data.id !== id) return;
      worker.removeEventListener('message', onMessage);
      if (e.data.error) reject(new CryptoError(e.data.error));
      else resolve(e.data.key as Bytes);
    };
    worker.addEventListener('message', onMessage);
    worker.postMessage({ id, passphrase, params });
  });
}

export { argon2 as stretchInline };

/** Start the worker and load the WebAssembly ahead of the first sign-in. */
export function warmKdf(): void {
  if (typeof Worker === 'undefined' || kdfWorker) return;
  kdfWorker = new Worker(new URL('./kdf.worker.ts', import.meta.url), { type: 'module' });
  kdfWorker.postMessage({ id: 0, warm: true });
}

export interface UnlockKeys {
  /** Ed25519 key that proves knowledge of the secret to the server. */
  auth: KeyPair;
  /** Wraps the account key. Never leaves the browser. */
  kek: Bytes;
}

export function unlockKeys(master: Bytes): UnlockKeys {
  return {
    auth: signingKeyPair(derive(master, 'airlock/v1/auth')),
    kek: derive(master, 'airlock/v1/kek'),
  };
}

// The "airlock/..." and "airlock-..." labels in this folder keep the project's
// first name. They are mixed into every derived key and signature, so renaming
// them would lock every existing account out. Treat them as protocol constants.
const AK_AAD = utf8('airlock/v1/account-key');

export const wrapAccountKey = (kek: Bytes, ak: Bytes): string => b64(seal(kek, ak, AK_AAD));

export function unwrapAccountKey(kek: Bytes, wrapped: string): Bytes {
  return open(kek, unb64(wrapped), AK_AAD);
}

// ---------------------------------------------------------------- recovery

// Crockford base32: no I, L, O or U, so it survives being read aloud or typed.
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 160 random bits shown as eight groups of four characters. */
export function newRecoveryKey(): string {
  const bytes = random(20);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.match(/.{4}/g)!.join('-');
}

function parseRecoveryKey(text: string): Bytes {
  const clean = text
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-Z]/g, '');
  if (clean.length !== 32) throw new CryptoError('A recovery key has 32 characters.');
  const out = new Uint8Array(20);
  let bits = 0;
  let value = 0;
  let i = 0;
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new CryptoError('That recovery key contains a character that is never used.');
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out[i++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return out;
}

/** The recovery key already has full entropy, so HKDF is enough: no stretching. */
export function recoveryUnlockKeys(recoveryKey: string): UnlockKeys {
  const master = derive(parseRecoveryKey(recoveryKey), 'master', 32, utf8('airlock/v1/recovery'));
  return unlockKeys(master);
}

// ---------------------------------------------------------------- account

export interface AccountKeys {
  ak: Bytes;
  /** Ed25519. Its public half is the account's identity for other people. */
  accountSign: KeyPair;
  vaultKey: Bytes;
  filesKey: Bytes;
  localKey: Bytes;
  box: KeyPair;
  boxSig: Bytes;
  historyKey: Bytes;
  privateKey: Bytes;
}

export const boxMessage = (accountPub: Bytes, boxPub: Bytes): Bytes => concat(utf8('airlock-box-v1'), accountPub, boxPub);

export const newAccountKey = (): Bytes => random(32);

export function accountKeys(ak: Bytes): AccountKeys {
  const accountSign = signingKeyPair(derive(ak, 'airlock/v1/account-sign'));
  const box = dhKeyPair(derive(ak, 'airlock/v1/account-box'));
  return {
    ak,
    accountSign,
    vaultKey: derive(ak, 'airlock/v1/vault'),
    filesKey: derive(ak, 'airlock/v1/files'),
    localKey: derive(ak, 'airlock/v1/local'),
    box,
    boxSig: sign(accountSign.priv, boxMessage(accountSign.pub, box.pub)),
    historyKey: derive(ak, 'airlock/v1/history'),
    privateKey: derive(ak, 'airlock/v1/private'),
  };
}

/** What the client signs to finish sign-in. Must match the server byte for byte. */
export function authMessage(method: string, username: string, challenge: string): Bytes {
  return utf8(`airlock-auth-v1\n${method}\n${username}\n${challenge}`);
}

// ---------------------------------------------------------------- devices

export interface StoredKeyPair {
  priv: string;
  pub: string;
}

/** A browser's long-term messaging identity. Stored encrypted under the local key. */
export interface DeviceKeys {
  id: string;
  label: string;
  ikSign: StoredKeyPair;
  ikDh: StoredKeyPair;
  /** Signature by the account key over this device's public keys. */
  cert: string;
  spk: { id: number; priv: string; pub: string; sig: string };
  nextOpk: number;
}

const pair = (k: KeyPair): StoredKeyPair => ({ priv: b64(k.priv), pub: b64(k.pub) });

export function deviceCertMessage(accountPub: Bytes, deviceId: string, ikSign: Bytes, ikDh: Bytes): Bytes {
  return concat(utf8('airlock-device-v1'), accountPub, utf8(deviceId), ikSign, ikDh);
}

export function newDevice(account: AccountKeys, label: string): DeviceKeys {
  const id = b64(random(12));
  const ikSign = signingKeyPair();
  const ikDh = dhKeyPair();
  const spk = dhKeyPair();
  return {
    id,
    label,
    ikSign: pair(ikSign),
    ikDh: pair(ikDh),
    cert: b64(sign(account.accountSign.priv, deviceCertMessage(account.accountSign.pub, id, ikSign.pub, ikDh.pub))),
    spk: {
      id: 1,
      ...pair(spk),
      sig: b64(sign(ikSign.priv, concat(utf8('airlock-spk-v1'), spk.pub))),
    },
    nextOpk: 1,
  };
}

/** Does this device certificate chain to the account key we trust for the user? */
export function verifyDevice(
  accountPub: Bytes,
  deviceId: string,
  ikSign: Bytes,
  ikDh: Bytes,
  cert: Bytes,
): boolean {
  return verify(accountPub, deviceCertMessage(accountPub, deviceId, ikSign, ikDh), cert);
}

export function verifySignedPrekey(ikSign: Bytes, spk: Bytes, sig: Bytes): boolean {
  return verify(ikSign, concat(utf8('airlock-spk-v1'), spk), sig);
}

/** A fresh batch of one-time prekeys: public halves for the server, private halves to store. */
export function newOneTimeKeys(device: DeviceKeys, count: number) {
  const publicKeys: { id: number; key: string }[] = [];
  const privateKeys: { id: number; priv: string }[] = [];
  for (let i = 0; i < count; i++) {
    const k = dhKeyPair();
    const id = device.nextOpk++;
    publicKeys.push({ id, key: b64(k.pub) });
    privateKeys.push({ id, priv: b64(k.priv) });
  }
  return { publicKeys, privateKeys };
}

/** The part of a device that is sent to the server. */
export function devicePublic(device: DeviceKeys, opks: { id: number; key: string }[]) {
  return {
    id: device.id,
    label: device.label,
    ik_sign: device.ikSign.pub,
    ik_dh: device.ikDh.pub,
    cert: device.cert,
    spk: { id: device.spk.id, key: device.spk.pub, sig: device.spk.sig },
    opks,
  };
}

/**
 * A short number two people can compare to confirm nobody sits in the middle:
 * a hash of both account keys, shown as six groups of five digits.
 */
export async function safetyNumber(a: Bytes, b: Bytes): Promise<string> {
  const [first, second] = b64(a) < b64(b) ? [a, b] : [b, a];
  const input = concat(utf8('airlock/v1/safety-number'), first, second);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input as BufferSource));
  const groups: string[] = [];
  for (let i = 0; i < 6; i++) {
    let n = 0;
    for (let j = 0; j < 5; j++) n = n * 256 + hash[i * 5 + j];
    groups.push(String(n % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}
