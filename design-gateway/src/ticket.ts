import { createHmac, timingSafeEqual } from "node:crypto";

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

/**
 * Base64url, and no padding.
 *
 * A ticket travels in `Sec-WebSocket-Protocol`, which is a list of HTTP tokens:
 * no `=`, no `+`, no `/`. Ordinary base64 uses all three, and a conforming proxy
 * would reject the handshake before it completed — surfacing as a network fault
 * rather than as anything a log would explain.
 */
const encode = (bytes: Buffer): string => bytes.toString("base64url");

const SEPARATOR = ".";

/** Fixed header claims, checked on every use so one token type cannot pass as another. */
const ISSUER = "chat-design-gateway";
const AUDIENCE = "chat-design-engine";
const TYPE = "design-ticket";

interface Payload {
  readonly iss: string;
  readonly aud: string;
  readonly typ: string;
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

/** Below this a key is a configuration accident, not a secret. */
const MIN_KEY_BYTES = 32;

export const createTickets = (config: TicketsConfig) => {
  // A silent config or decoding failure that produced an empty key would mint
  // tickets anyone could forge, and nothing downstream would notice.
  if (config.key.length < MIN_KEY_BYTES) {
    throw new TicketError(`ticket signing key must be at least ${String(MIN_KEY_BYTES)} bytes`);
  }
  const now = config.now ?? Date.now;
  const sign = (body: string): string =>
    encode(createHmac("sha256", config.key).update(body).digest());

  return {
    /**
     * Sign a ticket for one user and ONE board.
     *
     * Every claim here is derived server-side by the caller (the mint endpoint)
     * from the Matrix grant. Nothing a client sent is copied in: a client that
     * could name its own `root` or `capabilities` would be granting itself
     * access, which is the whole thing this prevents.
     */
    issue: (claims: TicketClaims): { token: string; expiresAt: number } => {
      const expiresAt = now() + config.ttlMs;
      const payload: Payload = {
        iss: ISSUER,
        aud: AUDIENCE,
        typ: TYPE,
        u: claims.userId,
        b: claims.boardId,
        r: claims.root,
        t: claims.teamId,
        c: [...claims.capabilities].sort(),
        gf: claims.grantFingerprint,
        mv: claims.mappingVersion,
        e: expiresAt,
      };
      const body = encode(Buffer.from(JSON.stringify(payload), "utf8"));
      // The expiry travels back to the client so it can renew BEFORE the ticket
      // dies rather than re-minting on every request — the caller records it as
      // the cache's `expiresAt`.
      return { token: `${body}${SEPARATOR}${sign(body)}`, expiresAt };
    },

    /**
     * Verify a ticket and return its claims.
     *
     * Order matters, and mirrors jam's: signature, then shape, then the fixed
     * header claims, then expiry. Signature first so nothing downstream parses
     * attacker-controlled bytes; shape before use so a signed-but-unreadable
     * payload cannot be read as a ticket for `undefined`.
     *
     * There is no spend step. This ticket is deliberately replayable (see the
     * module docstring) — freshness is the gateway's job, not the ticket's.
     */
    verify: (ticket: string): TicketClaims => {
      const at = now();
      const cut = ticket.indexOf(SEPARATOR);
      if (cut <= 0 || cut === ticket.length - 1) {
        throw new TicketError("Malformed ticket");
      }
      const body = ticket.slice(0, cut);
      const signature = ticket.slice(cut + 1);

      // Constant-time, and length-checked first: `timingSafeEqual` throws on a
      // length mismatch rather than returning false.
      const expected = Buffer.from(sign(body), "utf8");
      const offered = Buffer.from(signature, "utf8");
      if (expected.length !== offered.length || !timingSafeEqual(expected, offered)) {
        throw new TicketError("Ticket signature does not verify");
      }

      let payload: Payload;
      try {
        payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
      } catch {
        throw new TicketError("Malformed ticket");
      }
      if (
        typeof payload !== "object" ||
        payload === null ||
        typeof payload.u !== "string" ||
        typeof payload.b !== "string" ||
        typeof payload.r !== "string" ||
        typeof payload.t !== "string" ||
        typeof payload.gf !== "string" ||
        typeof payload.mv !== "string" ||
        typeof payload.e !== "number" ||
        !Array.isArray(payload.c) ||
        !payload.c.every((c) => typeof c === "string")
      ) {
        throw new TicketError("Malformed ticket");
      }

      // Same key, different purpose is still the wrong credential. Checked after
      // the signature so this never reports on unauthenticated input.
      if (payload.iss !== ISSUER || payload.aud !== AUDIENCE || payload.typ !== TYPE) {
        throw new TicketError("Ticket is not a design ticket for this service");
      }

      if (payload.e <= at) throw new TicketError("Ticket has expired");

      return {
        userId: payload.u,
        boardId: payload.b,
        root: payload.r,
        teamId: payload.t,
        capabilities: payload.c,
        grantFingerprint: payload.gf,
        mappingVersion: payload.mv,
      };
    },
  };
};

export type Tickets = ReturnType<typeof createTickets>;
