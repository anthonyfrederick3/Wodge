// The only place that touches cryptographic libraries directly.
//
//   X25519, Ed25519            @noble/curves
//   HKDF / HMAC / SHA-256      @noble/hashes
//   XChaCha20-Poly1305         @noble/ciphers   (small objects: keys, items, messages)
//   AES-256-GCM                WebCrypto        (file chunks, see filecrypt.ts)
//
// XChaCha20-Poly1305 takes a 192-bit nonce, so a random nonce per message is
// safe without counters. Everything here is synchronous, which keeps ratchet
// state transitions atomic.

import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { type Bytes, concat, random, utf8 } from '../bytes';

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CryptoError';
  }
}

export interface KeyPair {
  priv: Bytes;
  pub: Bytes;
}

const NONCE = 24;
const TAG = 16;

/** HKDF-SHA-256 with a text label, so every derived key has a named purpose. */
export function derive(ikm: Bytes, info: string, length = 32, salt?: Bytes): Bytes {
  return hkdf(sha256, ikm, salt, utf8(info), length);
}

/** Encrypt: `nonce || ciphertext || tag`. `aad` binds the result to its context. */
export function seal(key: Bytes, plaintext: Bytes, aad?: Bytes): Bytes {
  const nonce = random(NONCE);
  return concat(nonce, xchacha20poly1305(key, nonce, aad).encrypt(plaintext));
}

export function open(key: Bytes, data: Bytes, aad?: Bytes): Bytes {
  if (data.length < NONCE + TAG) throw new CryptoError('ciphertext is too short');
  try {
    return xchacha20poly1305(key, data.subarray(0, NONCE), aad).decrypt(data.subarray(NONCE));
  } catch {
    throw new CryptoError('wrong key or damaged data');
  }
}

/** One-shot AEAD with a caller-supplied nonce, for keys that are used once. */
export function sealOnce(key: Bytes, nonce: Bytes, plaintext: Bytes, aad: Bytes): Bytes {
  return xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
}

export function openOnce(key: Bytes, nonce: Bytes, ciphertext: Bytes, aad: Bytes): Bytes {
  try {
    return xchacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  } catch {
    throw new CryptoError('wrong key or damaged data');
  }
}

export const digest = (data: Bytes): Bytes => sha256(data);
export const mac = (key: Bytes, data: Bytes): Bytes => hmac(sha256, key, data);

export function signingKeyPair(seed?: Bytes): KeyPair {
  const priv = seed ?? ed25519.utils.randomSecretKey();
  return { priv, pub: ed25519.getPublicKey(priv) };
}

export const sign = (priv: Bytes, message: Bytes): Bytes => ed25519.sign(message, priv);

export function verify(pub: Bytes, message: Bytes, signature: Bytes): boolean {
  try {
    return ed25519.verify(signature, message, pub);
  } catch {
    return false;
  }
}

export function dhKeyPair(): KeyPair {
  const priv = x25519.utils.randomSecretKey();
  return { priv, pub: x25519.getPublicKey(priv) };
}

/** X25519. Throws on a low-order public key instead of returning zeros. */
export function dh(priv: Bytes, pub: Bytes): Bytes {
  try {
    return x25519.getSharedSecret(priv, pub);
  } catch {
    throw new CryptoError('invalid public key');
  }
}
