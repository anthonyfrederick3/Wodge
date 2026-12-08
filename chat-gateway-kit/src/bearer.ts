import {
  createSigner,
  openSealed,
  requireSigningKey,
  seal,
  type EnvelopeError,
} from "./envelope.js";

/**
 * A replayable, HMAC-signed bearer ticket with fixed header claims.
 *
 * design-gateway and forge-gateway mint the same shape of credential: a
 * short-lived token, signed with a CONFIGURED key, carrying fixed `iss`/`aud`/
 * `typ` header claims so one token type cannot pass as another, and presented on
 * every request (replayable — its safety is a short expiry plus per-request
 * re-grading, not single use). They differ only in their claims schema and their
 * header constants, which they pass in here. jam-sync does NOT use this: it is
 * single-use, keyless-by-config, and carries no header claims, so it composes the
 * lower-level envelope primitives directly.
 *
 * The verify ORDER is fixed here and identical to what both services did inline:
 * signature (in `openSealed`), then shape, then the fixed header claims, then
 * expiry. Shape before use so a signed-but-unreadable payload cannot be read as a
 * ticket for `undefined`; header after the signature so it never reports on
 * unauthenticated input.
 */

/** The fixed header claims checked on every use. */
export interface BearerHeader {
  readonly iss: string;
  readonly aud: string;
  readonly typ: string;
}

export interface BearerTicketSpec<Claims, Payload extends BearerHeader & { readonly e: number }> {
  /** The signing key. REQUIRED and floor-checked — see `requireSigningKey`. */
  readonly key: Buffer;
  /** How long a minted ticket is valid, in ms. */
  readonly ttlMs: number;
  /** The fixed header claims this service checks on verify. */
  readonly header: BearerHeader;
  /** The refusal when `iss`/`aud`/`typ` do not match this service. */
  readonly wrongPurposeMessage: string;
  /** Builds the error thrown for every refusal; each service supplies its own type. */
  readonly error: EnvelopeError;
  /** Build the on-wire payload (including header claims and `e`) from claims. */
  readonly encode: (claims: Claims, expiresAt: number) => Payload;
  /**
   * Validate a decoded payload's SHAPE — the claim fields and `e`. The header
   * claims are checked separately, after this, so they are not re-validated here.
   */
  readonly isValidShape: (payload: Record<string, unknown>) => boolean;
  /** Project the verified claims out of a valid payload. */
  readonly decode: (payload: Payload) => Claims;
  /** Injectable clock; expiry is otherwise untestable without waiting. */
  readonly now?: () => number;
}

export interface BearerTickets<Claims> {
  issue: (claims: Claims) => { token: string; expiresAt: number };
  verify: (ticket: string) => Claims;
}

export const createBearerTickets = <Claims, Payload extends BearerHeader & { readonly e: number }>(
  spec: BearerTicketSpec<Claims, Payload>,
): BearerTickets<Claims> => {
  requireSigningKey(spec.key, spec.error);
  const now = spec.now ?? Date.now;
  const sign = createSigner(spec.key);

  return {
    issue: (claims: Claims): { token: string; expiresAt: number } => {
      // The expiry travels back to the caller so it can renew BEFORE the ticket
      // dies rather than re-minting on every request.
      const expiresAt = now() + spec.ttlMs;
      return { token: seal(spec.encode(claims, expiresAt), sign), expiresAt };
    },

    verify: (ticket: string): Claims => {
      const at = now();
      const raw = openSealed(ticket, sign, spec.error);
      if (
        typeof raw !== "object" ||
        raw === null ||
        !spec.isValidShape(raw as Record<string, unknown>)
      ) {
        throw spec.error("Malformed ticket");
      }
      const payload = raw as Payload;

      // Same key, different purpose is still the wrong credential. Checked after
      // the signature so this never reports on unauthenticated input.
      if (
        payload.iss !== spec.header.iss ||
        payload.aud !== spec.header.aud ||
        payload.typ !== spec.header.typ
      ) {
        throw spec.error(spec.wrongPurposeMessage);
      }

      if (payload.e <= at) throw spec.error("Ticket has expired");

      return spec.decode(payload);
    },
  };
};
