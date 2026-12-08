import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The credential a browser presents to reach the forge, mirroring
 * design-gateway's ticket. The browser never holds the user's Matrix access
 * token nor a Forgejo credential: the mint endpoint verifies the Matrix token
 * ONCE (via acl-bridge's `verifyUserToken`), discards it, and issues this — a
 * short-lived, HMAC-signed bearer naming only the Matrix user.
 *
 * It is replayable (presented on every proxied request); its safety is a short
 * expiry, not single use. A1b's global "all git" view needs only the user's
 * identity; per-room scoping (Track B) can extend the claims later.
 */
export interface ForgeTicketClaims {
  readonly userId: string;
}

export class ForgeTicketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForgeTicketError";
  }
}

/** base64url, no padding — the same encoding design-gateway's ticket uses. */
const encode = (bytes: Buffer): string => bytes.toString("base64url");

const SEPARATOR = ".";
const ISSUER = "chat-forge-gateway";
const AUDIENCE = "chat-forge";
const TYPE = "forge-ticket";

interface Payload {
  readonly iss: string;
  readonly aud: string;
  readonly typ: string;
  readonly u: string;
  /** Expiry, epoch ms. */
  readonly e: number;
}

export interface ForgeTicketsConfig {
  readonly ttlMs: number;
  readonly key: Buffer;
  readonly now?: () => number;
}

/** Below this a key is a configuration accident, not a secret. */
const MIN_KEY_BYTES = 32;

export const createTickets = (config: ForgeTicketsConfig) => {
  if (config.key.length < MIN_KEY_BYTES) {
    throw new ForgeTicketError(
      `ticket signing key must be at least ${String(MIN_KEY_BYTES)} bytes`,
    );
  }
  const now = config.now ?? Date.now;
  const sign = (body: string): string =>
    encode(createHmac("sha256", config.key).update(body).digest());

  return {
    issue: (claims: ForgeTicketClaims): { token: string; expiresAt: number } => {
      const expiresAt = now() + config.ttlMs;
      const payload: Payload = {
        iss: ISSUER,
        aud: AUDIENCE,
        typ: TYPE,
        u: claims.userId,
        e: expiresAt,
      };
      const body = encode(Buffer.from(JSON.stringify(payload), "utf8"));
      return { token: `${body}${SEPARATOR}${sign(body)}`, expiresAt };
    },

    /**
     * Verify order mirrors design-gateway's: signature, then shape, then the
     * fixed header claims, then expiry — so nothing downstream parses
     * attacker-controlled bytes and one token type cannot pass as another.
     */
    verify: (ticket: string): ForgeTicketClaims => {
      const at = now();
      const cut = ticket.indexOf(SEPARATOR);
      if (cut <= 0 || cut === ticket.length - 1) throw new ForgeTicketError("Malformed ticket");
      const body = ticket.slice(0, cut);
      const signature = ticket.slice(cut + 1);

      const expected = Buffer.from(sign(body), "utf8");
      const offered = Buffer.from(signature, "utf8");
      if (expected.length !== offered.length || !timingSafeEqual(expected, offered)) {
        throw new ForgeTicketError("Ticket signature does not verify");
      }

      let payload: Payload;
      try {
        payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
      } catch {
        throw new ForgeTicketError("Malformed ticket");
      }
      if (
        typeof payload !== "object" ||
        payload === null ||
        typeof payload.u !== "string" ||
        typeof payload.e !== "number"
      ) {
        throw new ForgeTicketError("Malformed ticket");
      }
      if (payload.iss !== ISSUER || payload.aud !== AUDIENCE || payload.typ !== TYPE) {
        throw new ForgeTicketError("Ticket is not a forge ticket for this service");
      }
      if (payload.e <= at) throw new ForgeTicketError("Ticket has expired");

      return { userId: payload.u };
    },
  };
};

export type Tickets = ReturnType<typeof createTickets>;
