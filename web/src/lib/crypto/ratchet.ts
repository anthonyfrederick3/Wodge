// End-to-end sessions between two devices: X3DH to agree on a first secret,
// then the Double Ratchet for every message. This is the construction Wire's
// Proteus and Signal use, written against their public specifications:
//
//   https://signal.org/docs/specifications/x3dh/
//   https://signal.org/docs/specifications/doubleratchet/
//
// Properties it gives:
//   * forward secrecy: each message key is derived, used once and discarded,
//     so a device compromised today cannot read yesterday's messages;
//   * post-compromise security: every reply mixes a fresh X25519 exchange into
//     the root key, so an attacker who copied the state loses access again;
//   * asynchronous start: the first message needs only the recipient's
//     published prekeys, not the recipient.
//
// State is plain JSON and every function returns a new state instead of
// changing its input. A caller stores the new state only after the operation
// succeeded, so a forged message can never corrupt a session.

import { type Bytes, b64, concat, readU32, u32, unb64, utf8 } from '../bytes';
import { type KeyPair, CryptoError, derive, dh, dhKeyPair, mac, openOnce, sealOnce } from './primitives';

export class RatchetError extends Error {
  constructor(
    message: string,
    readonly code: 'duplicate' | 'too-far-ahead' | 'not-ready' | 'malformed' | 'auth',
  ) {
    super(message);
    this.name = 'RatchetError';
  }
}

/** Messages a peer may be ahead by before we refuse to derive that many keys. */
const MAX_SKIP = 1000;
/** Skipped-message keys kept for late arrivals. */
const MAX_STORED = 2000;

const NO_OPK = 0xffffffff;
const PRE_LEN = 32 + 32 + 64 + 32 + 4 + 4;
const HEADER_LEN = 32 + 4 + 4;

export interface SessionState {
  v: 1;
  /** Associated data: both devices' identity keys and both account keys. */
  ad: string;
  rk: string;
  dhs: { pub: string; priv: string };
  dhr: string | null;
  cks: string | null;
  ckr: string | null;
  ns: number;
  nr: number;
  pn: number;
  /** `<ratchet key>:<n>` -> message key, for messages that arrive out of order. */
  skipped: Record<string, string>;
  skippedOrder: string[];
  /** Initiator: the prekey header, attached until the peer answers. */
  pre: string | null;
  /** Responder: the initiator's ephemeral key, to recognise repeats of message one. */
  origin: string | null;
  created: number;
}

export interface PreHeader {
  ikDh: Bytes;
  ikSign: Bytes;
  cert: Bytes;
  ek: Bytes;
  spkId: number;
  opkId: number | null;
}

export interface ParsedMessage {
  pre: PreHeader | null;
  header: Bytes;
  dh: Bytes;
  pn: number;
  n: number;
  ct: Bytes;
}

function sessionAd(initiatorIk: Bytes, responderIk: Bytes, initiatorAccount: Bytes, responderAccount: Bytes): Bytes {
  return concat(utf8('airlock/v1/session'), initiatorIk, responderIk, initiatorAccount, responderAccount);
}

function x3dhSecret(parts: Bytes[]): Bytes {
  // The 32 bytes of 0xFF give domain separation from other uses of the curve, as the X3DH spec asks.
  return derive(concat(new Uint8Array(32).fill(0xff), ...parts), 'airlock/v1/x3dh', 32, new Uint8Array(32));
}

function kdfRoot(rk: Bytes, dhOut: Bytes): [Bytes, Bytes] {
  const out = derive(dhOut, 'airlock/v1/ratchet', 64, rk);
  return [out.subarray(0, 32), out.subarray(32)];
}

function kdfChain(ck: Bytes): [Bytes, Bytes] {
  return [mac(ck, Uint8Array.of(2)), mac(ck, Uint8Array.of(1))];
}

/** A message key is used for exactly one message, so its nonce can be derived with it. */
function messageKeys(mk: Bytes): { key: Bytes; nonce: Bytes } {
  const out = derive(mk, 'airlock/v1/message', 56, new Uint8Array(32));
  return { key: out.subarray(0, 32), nonce: out.subarray(32) };
}

const clone = (s: SessionState): SessionState => structuredClone(s);

export interface InitiatorIdentity {
  ikDh: KeyPair;
  ikSignPub: Bytes;
  cert: Bytes;
  accountPub: Bytes;
}

export interface PeerBundle {
  ikDh: Bytes;
  spkId: number;
  spk: Bytes;
  opk: { id: number; key: Bytes } | null;
  accountPub: Bytes;
}

/**
 * Start a session with a device from its published prekey bundle. The caller
 * must already have checked the bundle's certificate and prekey signature.
 */
export function initiate(me: InitiatorIdentity, them: PeerBundle, now = Date.now()): SessionState {
  const ek = dhKeyPair();
  const parts = [dh(me.ikDh.priv, them.spk), dh(ek.priv, them.ikDh), dh(ek.priv, them.spk)];
  if (them.opk) parts.push(dh(ek.priv, them.opk.key));
  const sk = x3dhSecret(parts);

  const ratchet = dhKeyPair();
  const [rk, cks] = kdfRoot(sk, dh(ratchet.priv, them.spk));
  const pre = concat(
    me.ikDh.pub,
    me.ikSignPub,
    me.cert,
    ek.pub,
    u32(them.spkId),
    u32(them.opk ? them.opk.id : NO_OPK),
  );
  return {
    v: 1,
    ad: b64(sessionAd(me.ikDh.pub, them.ikDh, me.accountPub, them.accountPub)),
    rk: b64(rk),
    dhs: { pub: b64(ratchet.pub), priv: b64(ratchet.priv) },
    dhr: b64(them.spk),
    cks: b64(cks),
    ckr: null,
    ns: 0,
    nr: 0,
    pn: 0,
    skipped: {},
    skippedOrder: [],
    pre: b64(pre),
    origin: null,
    created: now,
  };
}

export interface ResponderIdentity {
  ikDh: KeyPair;
  spk: KeyPair;
  accountPub: Bytes;
}

/**
 * Build the receiving side from the first message's prekey header. The caller
 * must already have checked the sender's device certificate.
 */
export function respond(
  me: ResponderIdentity,
  pre: PreHeader,
  opkPriv: Bytes | null,
  senderAccountPub: Bytes,
  now = Date.now(),
): SessionState {
  if (pre.opkId !== null && !opkPriv) {
    throw new RatchetError('the one-time prekey this message used is gone', 'not-ready');
  }
  const parts = [dh(me.spk.priv, pre.ikDh), dh(me.ikDh.priv, pre.ek), dh(me.spk.priv, pre.ek)];
  if (opkPriv) parts.push(dh(opkPriv, pre.ek));
  const sk = x3dhSecret(parts);
  return {
    v: 1,
    ad: b64(sessionAd(pre.ikDh, me.ikDh.pub, senderAccountPub, me.accountPub)),
    rk: b64(sk),
    dhs: { pub: b64(me.spk.pub), priv: b64(me.spk.priv) },
    dhr: null,
    cks: null,
    ckr: null,
    ns: 0,
    nr: 0,
    pn: 0,
    skipped: {},
    skippedOrder: [],
    pre: null,
    origin: b64(pre.ek),
    created: now,
  };
}

/** Wire format: `type (1) [prekey header (168)] ratchet key (32) pn (4) n (4) ciphertext`. */
export function encrypt(prev: SessionState, plaintext: Bytes): { state: SessionState; message: Bytes } {
  if (!prev.cks) throw new RatchetError('this session cannot send yet', 'not-ready');
  const s = clone(prev);
  const [ck, mk] = kdfChain(unb64(s.cks!));
  s.cks = b64(ck);
  const header = concat(unb64(s.dhs.pub), u32(s.pn), u32(s.ns));
  s.ns += 1;
  const { key, nonce } = messageKeys(mk);
  const ct = sealOnce(key, nonce, plaintext, concat(unb64(s.ad), header));
  const message = s.pre
    ? concat(Uint8Array.of(2), unb64(s.pre), header, ct)
    : concat(Uint8Array.of(1), header, ct);
  return { state: s, message };
}

export function parseMessage(bytes: Bytes): ParsedMessage {
  const type = bytes[0];
  let offset = 1;
  let pre: PreHeader | null = null;
  if (type === 2) {
    if (bytes.length < 1 + PRE_LEN + HEADER_LEN + 16) throw new RatchetError('message is too short', 'malformed');
    const opkId = readU32(bytes, offset + 164);
    pre = {
      ikDh: bytes.subarray(offset, offset + 32),
      ikSign: bytes.subarray(offset + 32, offset + 64),
      cert: bytes.subarray(offset + 64, offset + 128),
      ek: bytes.subarray(offset + 128, offset + 160),
      spkId: readU32(bytes, offset + 160),
      opkId: opkId === NO_OPK ? null : opkId,
    };
    offset += PRE_LEN;
  } else if (type !== 1) {
    throw new RatchetError('unknown message type', 'malformed');
  }
  if (bytes.length < offset + HEADER_LEN + 16) throw new RatchetError('message is too short', 'malformed');
  const header = bytes.subarray(offset, offset + HEADER_LEN);
  return {
    pre,
    header,
    dh: header.subarray(0, 32),
    pn: readU32(header, 32),
    n: readU32(header, 36),
    ct: bytes.subarray(offset + HEADER_LEN),
  };
}

function skipKeys(s: SessionState, until: number): void {
  if (s.ckr === null) return;
  if (until - s.nr > MAX_SKIP) throw new RatchetError('message is too far ahead', 'too-far-ahead');
  let ck = unb64(s.ckr);
  while (s.nr < until) {
    const [next, mk] = kdfChain(ck);
    ck = next;
    const slot = `${s.dhr}:${s.nr}`;
    s.skipped[slot] = b64(mk);
    s.skippedOrder.push(slot);
    s.nr += 1;
  }
  s.ckr = b64(ck);
  while (s.skippedOrder.length > MAX_STORED) delete s.skipped[s.skippedOrder.shift()!];
}

function dhRatchet(s: SessionState, theirKey: Bytes): void {
  s.pn = s.ns;
  s.ns = 0;
  s.nr = 0;
  s.dhr = b64(theirKey);
  const [rk1, ckr] = kdfRoot(unb64(s.rk), dh(unb64(s.dhs.priv), theirKey));
  s.ckr = b64(ckr);
  const next = dhKeyPair();
  s.dhs = { pub: b64(next.pub), priv: b64(next.priv) };
  const [rk2, cks] = kdfRoot(rk1, dh(next.priv, theirKey));
  s.rk = b64(rk2);
  s.cks = b64(cks);
}

/** Throws without side effects if the message is not authentic for this session. */
export function decrypt(prev: SessionState, m: ParsedMessage): { state: SessionState; plaintext: Bytes } {
  const s = clone(prev);
  const theirKey = b64(m.dh);
  const slot = `${theirKey}:${m.n}`;
  let mk: Bytes;
  if (s.skipped[slot]) {
    mk = unb64(s.skipped[slot]);
    delete s.skipped[slot];
    s.skippedOrder = s.skippedOrder.filter((k) => k !== slot);
  } else {
    if (theirKey !== s.dhr) {
      skipKeys(s, m.pn);
      dhRatchet(s, m.dh);
    }
    if (m.n < s.nr) throw new RatchetError('this message was already received', 'duplicate');
    skipKeys(s, m.n);
    const [ck, key] = kdfChain(unb64(s.ckr!));
    s.ckr = b64(ck);
    s.nr += 1;
    mk = key;
  }
  const { key, nonce } = messageKeys(mk);
  let plaintext: Bytes;
  try {
    plaintext = openOnce(key, nonce, m.ct, concat(unb64(s.ad), m.header));
  } catch (e) {
    if (e instanceof CryptoError) throw new RatchetError('message failed authentication', 'auth');
    throw e;
  }
  // The peer holds our session now, so later messages need no prekey header.
  s.pre = null;
  return { state: s, plaintext };
}

/** Pad to a multiple of 64 bytes so the ciphertext length hides the exact text length. */
export function pad(data: Bytes, block = 64): Bytes {
  const out = new Uint8Array(Math.ceil((data.length + 1) / block) * block);
  out.set(data);
  out[data.length] = 0x80;
  return out;
}

export function unpad(data: Bytes): Bytes {
  let end = data.length - 1;
  while (end >= 0 && data[end] === 0) end--;
  if (end < 0 || data[end] !== 0x80) throw new RatchetError('bad padding', 'malformed');
  return data.subarray(0, end);
}
