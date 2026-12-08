import { decodeBase64, encodeBase64, encodeUnpaddedBase64 } from "matrix-js-sdk/lib/base64";

// Fail-CLOSED validation of the (server-controlled) Secret Storage default-key
// descriptor before we derive or cache any recovery key (Codex correction #5).
//
// Account data is server-controlled and `secretStorage.checkKey` returns `true`
// for a MAC-less descriptor, so a malicious/malformed descriptor could otherwise
// coax a "successful" restore against a key the server chose. These are the EXACT
// bounds from the plan: the AES-HMAC-SHA2 descriptor's iv/mac sizes, and — only
// when a passphrase (PBKDF2) block is present — its algorithm, iteration count,
// salt length, and key size.

const AES_HMAC_SHA2 = "m.secret_storage.v1.aes-hmac-sha2";
const PBKDF2 = "m.pbkdf2";
const IV_BYTES = 16;
const MAC_BYTES = 32;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 5_000_000;
const MIN_SALT_BYTES = 16;
const MAX_SALT_BYTES = 64;
const PBKDF2_BITS = 256;

/**
 * The result of validating a Secret Storage key descriptor.
 *
 * On success it reports whether the descriptor advertises a passphrase (PBKDF2)
 * block, which the caller uses to decide between the passphrase-derived and the
 * base58 restore paths. On failure it carries a human-readable reason the caller
 * surfaces as `DataLayerError.of("InvalidInput", …)`.
 */
export type DescriptorValidation =
  | { ok: true; hasPassphrase: boolean }
  | { ok: false; reason: string };

/**
 * Strict, canonical base64 decode → byte length, or `null` when `value` is not
 * canonical base64. `decodeBase64` is forgiving (accepts embedded whitespace and
 * non-canonical padding bits), so a malformed IV/MAC could decode to the right
 * length and slip through — reject anything that isn't canonical (Codex).
 */
function strictBase64ByteLength(value: string): number | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null; // whitespace / stray chars / mid-string '='
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(value);
  } catch {
    return null;
  }
  // Canonical round-trip: the input must equal its own re-encoding (padded or
  // unpadded), which rejects non-zero padding bits and other non-canonical forms.
  if (value !== encodeBase64(bytes) && value !== encodeUnpaddedBase64(bytes)) return null;
  return bytes.length;
}

/**
 * Validate a Secret Storage default-key descriptor against the exact bounds the
 * restore flow requires. Pure and side-effect-free so it is unit-testable and
 * shared by every restore path. The passphrase block is OPTIONAL: a random /
 * base58-only key carries none, and that descriptor is VALID (the base58 restore
 * path must accept it) — the block is validated only when present.
 */
export function validateSecretStorageDescriptor(info: unknown): DescriptorValidation {
  if (typeof info !== "object" || info === null) {
    return { ok: false, reason: "Secret storage key descriptor is missing" };
  }
  const desc = info as Record<string, unknown>;

  if (desc.algorithm !== AES_HMAC_SHA2) {
    return { ok: false, reason: "Unsupported secret storage algorithm" };
  }
  if (typeof desc.iv !== "string" || strictBase64ByteLength(desc.iv) !== IV_BYTES) {
    return { ok: false, reason: "Secret storage key has an invalid IV" };
  }
  // The MAC must decode to EXACTLY 32 bytes — not merely be present/non-empty —
  // because checkKey accepts a MAC-less descriptor.
  if (typeof desc.mac !== "string" || strictBase64ByteLength(desc.mac) !== MAC_BYTES) {
    return { ok: false, reason: "Secret storage key has an invalid MAC" };
  }

  // Distinguish an ABSENT passphrase block (a valid base58-only key) from a PRESENT
  // but malformed one (e.g. `null`) — the latter must be rejected, not treated as absent.
  if (!("passphrase" in desc)) {
    return { ok: true, hasPassphrase: false };
  }
  const pass = desc.passphrase;
  if (pass === null || typeof pass !== "object") {
    return { ok: false, reason: "Passphrase derivation info is malformed" };
  }
  const p = pass as Record<string, unknown>;
  if (p.algorithm !== PBKDF2) {
    return { ok: false, reason: "Unsupported passphrase derivation algorithm" };
  }
  if (
    typeof p.iterations !== "number" ||
    !Number.isInteger(p.iterations) ||
    p.iterations < MIN_ITERATIONS ||
    p.iterations > MAX_ITERATIONS
  ) {
    return { ok: false, reason: "Passphrase iteration count is out of range" };
  }
  // Matrix stores the PBKDF2 salt as a plain string (NOT base64) — validate its
  // UTF-8 byte length directly; do not base64-decode it.
  if (typeof p.salt !== "string") {
    return { ok: false, reason: "Passphrase salt is missing" };
  }
  const saltBytes = new TextEncoder().encode(p.salt).length;
  if (saltBytes < MIN_SALT_BYTES || saltBytes > MAX_SALT_BYTES) {
    return { ok: false, reason: "Passphrase salt is the wrong length" };
  }
  if (p.bits !== undefined && p.bits !== PBKDF2_BITS) {
    return { ok: false, reason: "Unsupported passphrase key size" };
  }
  return { ok: true, hasPassphrase: true };
}
