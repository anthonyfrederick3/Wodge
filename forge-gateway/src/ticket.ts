import { createBearerTickets, type BearerHeader } from "chat-gateway-kit";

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
 *
 * The HMAC envelope and the replayable-bearer verify order live in
 * `chat-gateway-kit`'s `createBearerTickets`, shared with design-gateway. Only
 * this service's claims schema (a bare `userId`) and header constants are here.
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

const HEADER: BearerHeader = {
  iss: "chat-forge-gateway",
  aud: "chat-forge",
  typ: "forge-ticket",
};

interface Payload extends BearerHeader {
  readonly u: string;
  /** Expiry, epoch ms. */
  readonly e: number;
}

export interface ForgeTicketsConfig {
  readonly ttlMs: number;
  readonly key: Buffer;
  readonly now?: () => number;
}

export const createTickets = (config: ForgeTicketsConfig) =>
  createBearerTickets<ForgeTicketClaims, Payload>({
    key: config.key,
    ttlMs: config.ttlMs,
    header: HEADER,
    wrongPurposeMessage: "Ticket is not a forge ticket for this service",
    error: (message) => new ForgeTicketError(message),
    encode: (claims, expiresAt) => ({ ...HEADER, u: claims.userId, e: expiresAt }),
    isValidShape: (payload) => typeof payload.u === "string" && typeof payload.e === "number",
    decode: (payload) => ({ userId: payload.u }),
    ...(config.now ? { now: config.now } : {}),
  });

export type Tickets = ReturnType<typeof createTickets>;
