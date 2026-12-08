import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHash,
  timingSafeEqual,
} from "node:crypto";

/**
 * Encryption at rest for document bytes and CryptPad session keys.
 *
 * This is what spec §1 actually buys: the deployment gave up operator-BLIND
 * storage, not protection at rest. `docs/data-at-rest-posture.md` requires CUI at
 * rest to be "encrypted + access-controlled" — this module is the encrypted half,
 * `acl.ts` is the access-controlled half.
 *
 * AES-256-GCM: the auth tag makes a tampered ciphertext fail to decrypt rather
 * than decrypt to something else, which matters because the plaintext here is a
 * document a user will open and a key a client will collaborate with.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface Sealed {
  readonly iv: Buffer;
  /** Ciphertext with the GCM auth tag appended. */
  readonly ciphertext: Buffer;
}

export function seal(key: Buffer, plaintext: Buffer): Sealed {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, ciphertext: Buffer.concat([body, cipher.getAuthTag()]) };
}

export function open(key: Buffer, sealed: Sealed): Buffer {
  if (sealed.ciphertext.length < TAG_BYTES) throw new Error("ciphertext too short to be sealed");
  const body = sealed.ciphertext.subarray(0, sealed.ciphertext.length - TAG_BYTES);
  const tag = sealed.ciphertext.subarray(sealed.ciphertext.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/**
 * A share token: high-entropy, and NOT the docId.
 *
 * Spec §2.3 — the docId appears in URLs, listings and logs, so authorization must
 * never depend on its secrecy. A link share therefore carries its own secret,
 * revocable on its own without disturbing any other row.
 */
export function mintShareToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Only the HASH is stored, so a database read does not hand out working links. */
export function hashShareToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

export function shareTokenMatches(presented: string, storedHash: string): boolean {
  const a = Buffer.from(hashShareToken(presented));
  const b = Buffer.from(storedHash);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
