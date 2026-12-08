import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The HMAC bearer-token envelope shared by every authorising gateway.
 *
 * This module owns ONLY the mechanical parts that were, until this extraction,
 * copied byte-for-byte into three services: the base64url encoding, the
 * HMAC-SHA256 signer, the `body.sig` token shape, the constant-time signature
 * compare, and the key-length floor. It deliberately holds NO policy — no claims
 * schema, no header claims, no freshness rule. Each service composes these
 * primitives with its own schema and its own freshness policy (design and forge
 * are replayable bearers; jam-sync is single-use), so the parts that legitimately
 * differ stay in the services while the crypto lives here exactly once.
 *
 * A single copy is the point: the constant-time compare and the verify prefix
 * cannot drift between services because there is now nothing to drift from.
 */

/**
 * Base64url, and no padding.
 *
 * A ticket travels in `Sec-WebSocket-Protocol`, which is a list of HTTP tokens:
 * no `=`, no `+`, no `/`. Ordinary base64 uses all three, and a conforming proxy
 * would reject the handshake before it completed — surfacing as a network fault
 * rather than as anything a log would explain.
 */
export const base64url = (bytes: Buffer): string => bytes.toString("base64url");

/** The one character separating a token's body from its signature. */
export const SEPARATOR = ".";

/** Below this a key is a configuration accident, not a secret. */
export const MIN_KEY_BYTES = 32;

/**
 * Each service throws its own error type, so refusals stay attributable to the
 * service the caller was talking to. The envelope calls this to build the error
 * it throws rather than owning a class of its own.
 */
export type EnvelopeError = (message: string) => Error;

/** The HMAC-SHA256 signer over a token body, base64url-encoded. */
export const createSigner =
  (key: Buffer) =>
  (body: string): string =>
    base64url(createHmac("sha256", key).update(body).digest());

/**
 * Enforce the key floor.
 *
 * A silent config or decoding failure that produced an empty key would otherwise
 * mint tokens anyone could forge, and nothing downstream would notice. Only the
 * services that configure a key call this; jam-sync generates its own 32-byte
 * per-process key, which cannot be short.
 */
export const requireSigningKey = (key: Buffer, error: EnvelopeError): void => {
  if (key.length < MIN_KEY_BYTES) {
    throw error(`ticket signing key must be at least ${String(MIN_KEY_BYTES)} bytes`);
  }
};

/** Encode a payload object into a signed `body.sig` token. */
export const seal = (payload: object, sign: (body: string) => string): string => {
  const body = base64url(Buffer.from(JSON.stringify(payload), "utf8"));
  return `${body}${SEPARATOR}${sign(body)}`;
};

/**
 * Verify a token's signature and decode its JSON body — the shared verify PREFIX,
 * and nothing beyond it.
 *
 * Order matters, and is identical for every caller: split the body from the
 * signature (a malformed token is refused before anything is hashed), compare a
 * length-checked signature in constant time, then JSON-parse the base64url body.
 * Signature first so nothing downstream ever parses attacker-controlled bytes.
 *
 * Returns the raw parsed value as `unknown`. The caller then applies its own
 * shape check, any header/claim check, its expiry check, and any freshness step
 * (single-use spend, board match) IN THAT ORDER — this function stops exactly
 * where services legitimately differ, so the order beyond it stays visible and
 * auditable at each call site.
 */
export const openSealed = (
  token: string,
  sign: (body: string) => string,
  error: EnvelopeError,
): unknown => {
  const cut = token.indexOf(SEPARATOR);
  if (cut <= 0 || cut === token.length - 1) throw error("Malformed ticket");
  const body = token.slice(0, cut);
  const signature = token.slice(cut + 1);

  // Constant-time, and length-checked first: `timingSafeEqual` throws on a
  // length mismatch rather than returning false.
  const expected = Buffer.from(sign(body), "utf8");
  const offered = Buffer.from(signature, "utf8");
  if (expected.length !== offered.length || !timingSafeEqual(expected, offered)) {
    throw error("Ticket signature does not verify");
  }

  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw error("Malformed ticket");
  }
};
