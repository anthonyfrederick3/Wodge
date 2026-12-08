import { createBearerTickets, type BearerHeader } from "chat-gateway-kit";

/**
 * The credential a browser presents to reach the design engine.
 *
 * A ticket exists for the same reason jam-sync's does: the alternatives are
 * worse. Sending the user's Matrix access token to the gateway would put an
 * account credential in a proxy's memory for as long as a tab stays open; handing
 * the browser a *Penpot* session would give it a profile-wide credential that
 * every board of that user shares, which is exactly the isolation this design
 * exists to prevent. A ticket names one board, carries the capabilities Matrix
 * granted, and expires.
 *
 * The one structural difference from jam's ticket: this one is **replayable**.
 * Jam's is spent once, at a single socket handshake. This is presented on every
 * RPC and every asset fetch, so it cannot be single-use — which makes it an
 * ordinary bearer credential, and its safety comes from a short expiry plus the
 * gateway re-grading against Matrix on every request, not from being burned.
 *
 * The HMAC envelope and the replayable-bearer verify order (signature, then
 * shape, then the fixed header claims, then expiry) are `chat-gateway-kit`'s
 * `createBearerTickets`, shared with forge-gateway. What stays HERE is what
 * legitimately differs: this service's claims schema and its header constants.
 *
 * This module NEVER sees a Matrix access token. Establishing who the caller is
 * happens once at the mint endpoint, which discards the token as soon as the
 * homeserver names its owner.
 */

/** What a verified ticket establishes. */
export interface TicketClaims {
  readonly userId: string;
  readonly boardId: string;
  /** The one file this ticket authorises. Derived server-side, never requested. */
  readonly root: string;
  /** The file's team — the ONLY team this ticket may read (get-team is scoped to it). */
  readonly teamId: string;
  /** The Matrix-derived capability set, as granted at mint. */
  readonly capabilities: readonly string[];
  /** Canonical encoding of the grant this was minted against (see grant.ts). */
  readonly grantFingerprint: string;
  /** The board→file mapping's own version, a separate fact from the grant. */
  readonly mappingVersion: string;
}

export class TicketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TicketError";
  }
}

/** Fixed header claims, checked on every use so one token type cannot pass as another. */
const HEADER: BearerHeader = {
  iss: "chat-design-gateway",
  aud: "chat-design-engine",
  typ: "design-ticket",
};

interface Payload extends BearerHeader {
  readonly u: string;
  readonly b: string;
  readonly r: string;
  readonly t: string;
  readonly c: readonly string[];
  readonly gf: string;
  readonly mv: string;
  /** Expiry, epoch ms. */
  readonly e: number;
}

export interface TicketsConfig {
  /**
   * How long a ticket is valid.
   *
   * This is a hard ceiling on a stolen ticket's usefulness, because a ticket is
   * replayable. It is NOT the revocation bound — the gateway re-grades every
   * request, so revocation lands sooner. Keep it short enough that a leaked
   * ticket dies quickly and long enough that a working editor is not re-minting
   * constantly.
   */
  readonly ttlMs: number;
  /**
   * The signing key.
   *
   * REQUIRED, unlike jam's per-process random key. Jam can regenerate on boot
   * because its tickets live for seconds and are redeemed within one round trip;
   * a design session lives for as long as someone has a board open, so a restart
   * that invalidated every ticket would sign every editor out. It is configured
   * so it can also be shared if the gateway ever runs more than one replica.
   */
  readonly key: Buffer;
  readonly now?: () => number;
}

export const createTickets = (config: TicketsConfig) =>
  createBearerTickets<TicketClaims, Payload>({
    key: config.key,
    ttlMs: config.ttlMs,
    header: HEADER,
    wrongPurposeMessage: "Ticket is not a design ticket for this service",
    error: (message) => new TicketError(message),
    // Every claim here is derived server-side by the caller (the mint endpoint)
    // from the Matrix grant. Nothing a client sent is copied in: a client that
    // could name its own `root` or `capabilities` would be granting itself
    // access, which is the whole thing this prevents. Capabilities are sorted so
    // the encoding cannot change without the authority changing.
    encode: (claims, expiresAt) => ({
      ...HEADER,
      u: claims.userId,
      b: claims.boardId,
      r: claims.root,
      t: claims.teamId,
      c: [...claims.capabilities].sort(),
      gf: claims.grantFingerprint,
      mv: claims.mappingVersion,
      e: expiresAt,
    }),
    isValidShape: (payload) =>
      typeof payload.u === "string" &&
      typeof payload.b === "string" &&
      typeof payload.r === "string" &&
      typeof payload.t === "string" &&
      typeof payload.gf === "string" &&
      typeof payload.mv === "string" &&
      typeof payload.e === "number" &&
      Array.isArray(payload.c) &&
      payload.c.every((c) => typeof c === "string"),
    decode: (payload) => ({
      userId: payload.u,
      boardId: payload.b,
      root: payload.r,
      teamId: payload.t,
      capabilities: payload.c,
      grantFingerprint: payload.gf,
      mappingVersion: payload.mv,
    }),
    ...(config.now ? { now: config.now } : {}),
  });

export type Tickets = ReturnType<typeof createTickets>;
