import { scopeOf } from "board-identity";
import type { TicketClaims, Tickets } from "./ticket.js";

/**
 * Minting a ticket: the one place a user's access token reaches this service.
 *
 * A client cannot produce a ticket the relay will verify — the signing key is
 * per-process and never leaves it — so minting has to be a request. It is
 * authenticated with the caller's Matrix access token, because that is the only
 * credential they have before they hold a ticket, and the token is discarded as
 * soon as the homeserver has named its owner. Identity is all it is asked for.
 *
 * Written as a REQUEST-SHAPED FUNCTION rather than a route on a server: the
 * transport is Task 7's decision, and every property worth testing here —
 * where the credential may appear, what a refusal says, what is retained — is
 * testable without opening a socket.
 */

export interface MintRequest {
  readonly method: string;
  /** Path and query, as it arrived. Parsed here, so a query credential can be refused. */
  readonly target: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Parsed body, or `undefined` if there was none or it was not JSON. */
  readonly body?: unknown;
}

export interface MintResponse {
  readonly status: number;
  readonly body: { readonly ticket: string } | { readonly error: string };
}

/**
 * What the relay needs from the outside world to mint.
 *
 * `verifyToken` and `canAccessAsUser` are the ACL bridge's; passing them
 * individually keeps this module ignorant of homeservers, and lets a test state
 * a grant rather than stage a Matrix.
 */
export interface MintDeps {
  /**
   * The token's owner, or a throw. Never returns an unauthenticated identity.
   *
   * A throw carrying `code: "invalid-token"` is the homeserver REJECTING the
   * credential. Anything else — unreachable, 429, 5xx, a malformed whoami — is
   * the homeserver not answering, and the two get different responses. The ACL
   * bridge's `AclError` already carries this code; the shape is matched
   * structurally rather than by importing it, so a caller can supply any
   * verifier.
   */
  verifyToken: (token: string) => Promise<string>;
  canAccessAsUser: (
    userId: string,
    boardId: string,
    roomId: string,
  ) => Promise<{ readonly allowed: boolean; readonly lifecycle: string | null }>;
  /**
   * Accept the room's pending invite as the SERVICE, total: `true` joined,
   * `false` everything else, never a throw. Called only after a grade proves
   * the membership is missing — the enable flow's invite is best-effort and
   * nothing runs a /sync loop to notice it landing, so the failed grade IS the
   * notice.
   */
  joinRoom: (roomId: string) => Promise<boolean>;
  tickets: Pick<Tickets, "issue">;
}

const json = (status: number, body: MintResponse["body"]): MintResponse => ({ status, body });

/**
 * Names that mean a caller put a credential in the URL.
 *
 * Not the rejection mechanism — every query parameter is rejected. This only
 * decides which refusal the caller is told, so the list being incomplete costs a
 * clearer message and nothing more.
 */
const CREDENTIAL_NAMES = new Set(["token", "access_token", "accesstoken", "ticket", "bearer"]);

/**
 * `Authorization: Bearer <token>`, and nothing else.
 *
 * Not a query parameter, ever. Query strings are logged by proxies, kept in
 * browser history and forwarded in `Referer`; a credential that may appear there
 * is a credential that leaks without anyone making a mistake. Accepting both
 * would leave the logged form available to any caller who found it easier — so
 * the presence of a query token is not merely ignored, it is refused, because a
 * client that sent one needs to be told rather than silently downgraded.
 */
const bearer = (headers: MintRequest["headers"]): string | null => {
  const raw = headers.authorization ?? headers.Authorization;
  if (typeof raw !== "string") return null;
  const match = /^Bearer (.+)$/.exec(raw.trim());
  return match?.[1] ?? null;
};

const boardFrom = (body: unknown): string | null => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { boardId } = body as { boardId?: unknown };
  return typeof boardId === "string" && boardId !== "" ? boardId : null;
};

/**
 * Handle a mint request.
 *
 * The mint is the FIRST authorisation point, deliberately. A user who cannot open
 * a board learns it from a 403 here, with a body they can act on, rather than
 * from a socket that closes during the handshake — which every layer between
 * them and this service is free to render as a network error.
 */
export const createMintHandler = (deps: MintDeps) => {
  return async (request: MintRequest): Promise<MintResponse> => {
    if (request.method.toUpperCase() !== "POST") {
      return json(405, { error: "Use POST" });
    }

    // Before the header is even read. This endpoint takes NO query parameters, so
    // any query string is refused — rather than a blocklist of credential-looking
    // names, which is incomplete by construction (`tok`, `bearer`, `t`) and which
    // `?%61ccess_token=` walks straight past. A parameter that a proxy would log
    // and a `Referer` would carry has no legitimate use here.
    //
    // Decoded before it is inspected, and named credentials answer 401 rather than
    // 400: a client that put a token in the URL needs to be told it was not
    // accepted, not merely that its request was malformed.
    const at = request.target.indexOf("?");
    if (at !== -1) {
      const params = [...new URLSearchParams(request.target.slice(at + 1)).keys()];
      const credential = params.some((key) => CREDENTIAL_NAMES.has(key.toLowerCase()));
      return credential
        ? json(401, { error: "Send the token in an Authorization header, not the query" })
        : json(400, { error: "This endpoint takes no query parameters" });
    }

    const token = bearer(request.headers);
    if (token === null) return json(401, { error: "Missing bearer token" });

    const boardId = boardFrom(request.body);
    if (boardId === null) return json(400, { error: 'Body must be {"boardId": "..."}' });

    // The board id names the room whose access control applies. A board id that
    // does not parse is refused rather than guessed at: picking a boundary would
    // be picking which room governs the board.
    const roomId = scopeOf(boardId);
    if (roomId === null) return json(400, { error: "Not a board id" });

    let userId: string;
    try {
      userId = await deps.verifyToken(token);
    } catch (error) {
      // A REJECTED credential and an unanswered question are different, and the
      // difference is what the client does next. A 401 for a 429 or a 5xx tells a
      // user holding a perfectly good token that they are signed out; the app acts
      // on that by signing them out. 503 is retryable and says whose fault it is.
      const rejected =
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "invalid-token";
      return rejected
        ? json(401, { error: "Invalid access token" })
        : json(503, { error: "Cannot verify the token right now" });
    }
    // Discarded here, by never being referenced again. Identity is all it was
    // asked for, and retaining it for the socket's life would put every open
    // board's account credential in relay memory — the exposure this design
    // exists to remove.

    let grant: Awaited<ReturnType<MintDeps["canAccessAsUser"]>>;
    try {
      grant = await deps.canAccessAsUser(userId, boardId, roomId);
    } catch {
      // The service could not ASK — most ordinarily because it is not a member
      // of the board's room yet: the enable flow's invite is sitting pending,
      // and this failed grade is the first anyone noticed. Accept it and ask
      // ONCE more; the retry hits the homeserver fresh because the bridge never
      // caches a rejected load. When there is no invite to accept, 503 — not a
      // denial: the reprovision action is the recovery, and a retry after it
      // succeeds. Uncaught, this throw escaped the handler as an unhandled
      // rejection, and on modern Node that KILLS the process — one
      // unprovisioned room took the whole relay down, observed live.
      if (!(await deps.joinRoom(roomId))) {
        return json(503, { error: "Cannot grade access to that board right now" });
      }
      try {
        grant = await deps.canAccessAsUser(userId, boardId, roomId);
      } catch {
        return json(503, { error: "Cannot grade access to that board right now" });
      }
    }
    if (!grant.allowed) return json(403, { error: "Cannot open that board" });

    // Lifecycle policy lives HERE, not in the bridge, which only reports it.
    // A deleted board has no session to join; an archived one opens, read-only,
    // because the capability grant carried on the connection is what withholds
    // editing. Refusing to open is not a retention decision either way — nothing
    // stored is removed by this branch.
    if (grant.lifecycle === "deleted") {
      return json(410, { error: "That board was deleted" });
    }

    const claims: TicketClaims = { userId, boardId };
    return json(200, { ticket: deps.tickets.issue(claims) });
  };
};
