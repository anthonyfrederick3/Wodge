import { createBearerTickets, type BearerTickets } from "chat-gateway-kit";

/**
 * The gateway's session credential (ADR-1).
 *
 * The browser presents its Matrix access token ONCE to mint. The gateway calls
 * whoami, discards the token, and issues this short-lived, audience-bound ticket
 * instead. A document service has no business holding a credential that can read
 * every room its owner is in for as long as a tab stays open.
 */

export interface WorkspaceClaims {
  /** The verified Matrix user. Never read from a request body. */
  readonly userId: string;
}

interface Payload {
  readonly iss: string;
  readonly aud: string;
  readonly typ: string;
  readonly e: number;
  readonly u: string;
}

export class TicketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TicketError";
  }
}

export const TICKET_TTL_MS = 15 * 60 * 1000;

export function createTickets(key: Buffer, now?: () => number): BearerTickets<WorkspaceClaims> {
  return createBearerTickets<WorkspaceClaims, Payload>({
    key,
    ttlMs: TICKET_TTL_MS,
    // Fixed header claims so a ticket for another service cannot pass as one of
    // ours, and vice versa.
    header: { iss: "chat-workspace-gateway", aud: "workspace", typ: "session" },
    wrongPurposeMessage: "ticket was not issued for the workspace",
    error: (message: string) => new TicketError(message),
    encode: (claims, expiresAt) => ({
      iss: "chat-workspace-gateway",
      aud: "workspace",
      typ: "session",
      e: expiresAt,
      u: claims.userId,
    }),
    isValidShape: (payload) => typeof payload["u"] === "string" && typeof payload["e"] === "number",
    decode: (payload) => ({ userId: payload.u }),
    ...(now === undefined ? {} : { now }),
  });
}

/** Bearer -> whoami -> DISCARD. The token is never stored. */
export async function verifyMatrixToken(
  homeserver: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  let res: Response;
  try {
    res = await fetchImpl(`${homeserver}/_matrix/client/v3/account/whoami`, {
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (err) {
    throw new Error(`homeserver could not be asked: ${String(err)}`);
  }
  // 401 is the homeserver SAYING the token is invalid — an answer.
  if (res.status === 401) return null;
  // Anything else non-OK is the homeserver not answering. Reading a 5xx as an
  // invalid token signs users out because the homeserver briefly restarted.
  if (!res.ok) throw new Error(`homeserver could not be asked: HTTP ${res.status}`);
  const body = (await res.json()) as { user_id?: unknown };
  return typeof body.user_id === "string" ? body.user_id : null;
}
