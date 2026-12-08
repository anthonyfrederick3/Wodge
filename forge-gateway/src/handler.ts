import type { IncomingHttpHeaders } from "node:http";
import { forward as defaultForward, type ForwardResponse } from "./forward.js";
import { filterRequestHeaders, filterResponseHeaders } from "./headers.js";
import type { ForgeIdentity, Identities } from "./identity.js";
import { ForgeTicketError, type ForgeTicketClaims, type Tickets } from "./ticket.js";
import { deriveDisplayName } from "./forgejo-admin.js";

// --- Session mint: POST /forge/_gateway/session -----------------------------

export interface SessionRequest {
  readonly matrixToken: string | undefined;
}
export interface SessionResult {
  readonly status: number;
  readonly setCookie?: string | undefined;
  readonly body: unknown;
}
export interface SessionDeps {
  readonly verifyMatrixToken: (token: string) => Promise<string>;
  readonly identities: Identities;
  readonly tickets: Tickets;
  readonly cookieName: string;
  readonly cookieSecure: boolean;
  readonly ttlMs: number;
}

/**
 * acl-bridge throws `AclError` with a `.code`. Only `invalid-token` is the user's
 * fault (401); everything else — an unreachable homeserver, a 5xx — is retryable
 * (503) and must NOT read as "bad token". Discriminated structurally so this
 * module never imports the bridge.
 */
const isInvalidToken = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { code?: unknown }).code === "invalid-token";

export const handleSession = async (
  deps: SessionDeps,
  req: SessionRequest,
): Promise<SessionResult> => {
  if (req.matrixToken === undefined || req.matrixToken === "") {
    return {
      status: 401,
      body: { error: "unauthorized", reason: "no Matrix access token presented" },
    };
  }

  let userId: string;
  try {
    userId = await deps.verifyMatrixToken(req.matrixToken);
  } catch (cause) {
    if (isInvalidToken(cause)) {
      return {
        status: 401,
        body: { error: "unauthorized", reason: "invalid Matrix access token" },
      };
    }
    return {
      status: 503,
      body: { error: "unavailable", reason: "could not verify the Matrix token" },
    };
  }

  // Provision the forge identity now, off the proxy hot path.
  try {
    await deps.identities.forUser(userId);
  } catch {
    return {
      status: 503,
      body: { error: "unavailable", reason: "could not provision the forge identity" },
    };
  }

  const { token, expiresAt } = deps.tickets.issue({ userId });
  const maxAge = Math.max(0, Math.floor(deps.ttlMs / 1000));
  const setCookie =
    `${deps.cookieName}=${token}; Path=/forge; HttpOnly; SameSite=Lax; Max-Age=${String(maxAge)}` +
    (deps.cookieSecure ? "; Secure" : "");
  // The expiry travels back so the client can re-mint BEFORE the cookie dies.
  return { status: 200, setCookie, body: { expiresAt } };
};

// --- Proxy: everything else under /forge/* ----------------------------------

export interface ForgeProxyRequest {
  readonly method: string;
  /** The request path (`/forge/…`); the `/forge` prefix is stripped before forwarding. */
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  /** The ticket, already pulled from the cookie or Authorization by the server shell. */
  readonly ticket: string | undefined;
  readonly body?: Buffer | undefined;
}
export interface ForgeProxyDeps {
  readonly tickets: Tickets;
  readonly identities: Identities;
  readonly upstreamOrigin: string;
  readonly webauthHeader: string;
  readonly cookieName: string;
  readonly forward?: typeof defaultForward;
}

const json = (status: number, obj: unknown): ForwardResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: Buffer.from(JSON.stringify(obj), "utf8"),
});
const unauthorized = (reason: string): ForwardResponse =>
  json(401, { error: "unauthorized", reason });
const unavailable = (reason: string): ForwardResponse =>
  json(503, { error: "unavailable", reason });

export const handleForge = async (
  deps: ForgeProxyDeps,
  req: ForgeProxyRequest,
): Promise<ForwardResponse> => {
  const forward = deps.forward ?? defaultForward;

  if (req.ticket === undefined || req.ticket === "")
    return unauthorized("no forge ticket presented");

  let claims: ForgeTicketClaims;
  try {
    claims = deps.tickets.verify(req.ticket);
  } catch (cause) {
    if (cause instanceof ForgeTicketError) return unauthorized(cause.message);
    throw cause;
  }

  // A1b is the GLOBAL "all git" view: any authenticated Matrix user reaches the
  // forge. The per-room ACL track re-grades claims.userId HERE (via
  // bridge.canAccessAsUser) and 403s on denial — and must then also stop passing
  // Forgejo's raw session cookie through (see headers.filterResponseHeaders),
  // because a profile-wide session would over-grant once repos are ACL-scoped.
  let identity: ForgeIdentity;
  try {
    identity = await deps.identities.forUser(claims.userId);
  } catch {
    return unavailable("could not resolve the forge identity");
  }

  // Forgejo serves at ITS root; `/forge` is the deployment sub-path that Forgejo's
  // ROOT_URL adds back to every generated link. Strip it before forwarding, so
  // `/forge/api/...` reaches Forgejo as `/api/...` (Forgejo routes `/forge/*` as a
  // username otherwise — a 404).
  let upstreamPath = req.path.replace(/^\/forge/, "");
  if (!upstreamPath.startsWith("/")) upstreamPath = `/${upstreamPath}`;

  const headers = filterRequestHeaders(req.headers, deps.cookieName);
  // Ask Forgejo for an UNCOMPRESSED response. This gateway re-buffers the body
  // (fetch decodes it whole), so a compressed content-encoding/length that no
  // longer matches the re-sent bytes corrupts the response — which the browser
  // reports as ERR_CONTENT_DECODING_FAILED / ERR_CONTENT_LENGTH_MISMATCH and which
  // crashes vite's dev proxy. Same host, so the compression saved nothing here.
  headers["accept-encoding"] = "identity";
  // Assert identity to Forgejo. The client's own x-webauth-* were already
  // stripped by filterRequestHeaders, so this assertion cannot be spoofed.
  headers[deps.webauthHeader.toLowerCase()] = identity.username;
  // Also assert a human display name (the Matrix localpart) so Forgejo shows it
  // instead of the derived username handle — needs ENABLE_REVERSE_PROXY_FULL_NAME
  // + DEFAULT_SHOW_FULL_NAME on Forgejo. Fixed header name per Forgejo; the
  // client's own x-webauth-* were stripped above, so this can't be spoofed.
  headers["x-webauth-fullname"] = deriveDisplayName(claims.userId);
  if (identity.token !== undefined) headers["authorization"] = `token ${identity.token}`;

  const response = await forward(deps.upstreamOrigin, {
    method: req.method,
    path: upstreamPath,
    headers,
    ...(req.body === undefined ? {} : { body: req.body }),
  });
  return {
    status: response.status,
    headers: filterResponseHeaders(response.headers),
    body: response.body,
  };
};
