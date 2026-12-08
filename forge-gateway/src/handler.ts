import type { IncomingHttpHeaders } from "node:http";
import { forward as defaultForward, type ForwardResponse } from "./forward.js";
import { enforceFrameAncestors, filterRequestHeaders, filterResponseHeaders } from "./headers.js";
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
  /** Extra response headers (the pinned-origin CORS headers for the mint). */
  readonly headers?: Record<string, string> | undefined;
  readonly body: unknown;
}
export interface SessionDeps {
  readonly verifyMatrixToken: (token: string) => Promise<string>;
  readonly identities: Identities;
  readonly tickets: Tickets;
  readonly cookieName: string;
  readonly cookieSecure: boolean;
  readonly ttlMs: number;
  /** Pinned app origin echoed as the CORS allow-origin for the cross-origin mint. */
  readonly appOrigin: string;
  /**
   * OPTIONAL forge ACCESS GATE (audit S-01). Given the user's verified identity
   * and their own Matrix token, resolves whether they may reach the forge at all.
   * Resolves `true` to admit, `false` to DENY (→ 403); THROWS when the homeserver
   * could not answer (→ 503, retryable — a non-answer is not a denial).
   *
   * When UNSET (the default), the mint keeps today's GLOBAL behaviour EXACTLY: any
   * authenticated Matrix user is admitted. Wired to a room/space membership check
   * only when `FORGE_ACCESS_ROOM` is configured (see main.ts / membership.ts).
   */
  readonly checkForgeAccess?:
    | ((matrixToken: string, userId: string) => Promise<boolean>)
    | undefined;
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

const mintSession = async (deps: SessionDeps, req: SessionRequest): Promise<SessionResult> => {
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

  // Forge ACCESS GATE (audit S-01): authentication is not authorisation. When a
  // gate is configured, admit ONLY a member of the access room/space — checked
  // with the user's OWN token (req.matrixToken), which we just verified. This gates
  // TICKET ISSUANCE: no ticket, no proxy (see the proxy note below), so gating the
  // mint suffices and keeps every homeserver membership call OFF the proxy hot
  // path. When unset, the gate is skipped and the global view is preserved exactly.
  if (deps.checkForgeAccess !== undefined) {
    let admitted: boolean;
    try {
      admitted = await deps.checkForgeAccess(req.matrixToken, userId);
    } catch {
      // The homeserver did not ANSWER the membership question — a non-answer is
      // not a denial. Fail closed with a retryable status, never a 403.
      return {
        status: 503,
        body: { error: "unavailable", reason: "could not determine forge access" },
      };
    }
    if (!admitted) {
      return {
        status: 403,
        body: {
          error: "forbidden",
          reason: "not a member of the room that grants forge access",
        },
      };
    }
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

/**
 * The public mint entrypoint: runs `mintSession`, then adds the pinned-origin
 * CORS headers to EVERY response. The mint is a cross-origin, credentialed
 * request from the app origin, so the browser requires an EXACT
 * `Access-Control-Allow-Origin` (never `*`, never reflected) plus
 * `Allow-Credentials`. Only the pinned app origin is echoed, so a page on any
 * other origin cannot read the response — and so cannot obtain a ticket.
 */
export const handleSession = async (
  deps: SessionDeps,
  req: SessionRequest,
): Promise<SessionResult> => {
  const result = await mintSession(deps, req);
  return {
    ...result,
    headers: {
      ...(result.headers ?? {}),
      "access-control-allow-origin": deps.appOrigin,
      "access-control-allow-credentials": "true",
      vary: "Origin",
    },
  };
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
  /** Pinned app origin — the only allowed framer (CSP) and a permitted request Origin. */
  readonly appOrigin: string;
  /** Pinned public forge origin — the other permitted request Origin (Forgejo's own posts). */
  readonly forgeOrigin: string;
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

const proxyForge = async (
  deps: ForgeProxyDeps,
  req: ForgeProxyRequest,
): Promise<ForwardResponse> => {
  const forward = deps.forward ?? defaultForward;

  // Only the two PINNED origins may drive the proxy. A same-site sibling can
  // still ATTEMPT a credentialed request (SameSite doesn't isolate siblings), so
  // reject any request carrying an Origin that is neither the app nor the forge
  // origin. Same-origin navigations send no Origin and are unaffected; Forgejo's
  // own CSRF stays intact underneath.
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== deps.appOrigin && origin !== deps.forgeOrigin) {
    return json(403, { error: "forbidden", reason: "origin not allowed" });
  }

  if (req.ticket === undefined || req.ticket === "")
    return unauthorized("no forge ticket presented");

  let claims: ForgeTicketClaims;
  try {
    claims = deps.tickets.verify(req.ticket);
  } catch (cause) {
    if (cause instanceof ForgeTicketError) return unauthorized(cause.message);
    throw cause;
  }

  // The forge ACCESS GATE (audit S-01) is enforced at the MINT, not here: a user
  // who is not a member of the access room never receives a ticket, and this proxy
  // already rejects any request without a valid ticket, so no additional per-request
  // membership call is needed on the hot path. The residual staleness window equals
  // the ticket TTL (default 5 min): membership revocation takes effect at the next
  // re-mint, matching the ticket's own freshness bound. Re-checking membership on
  // every proxied request (the per-repo ACL track: re-grade claims.userId via
  // bridge.canAccessAsUser and 403 on denial) is a separate, bigger feature.
  //
  // TODO(S-01 residual / per-repo ACL): once repos are ACL-scoped, this proxy must
  // ALSO stop passing Forgejo's own session/_csrf Set-Cookie back to the browser
  // (see headers.filterResponseHeaders), because a profile-wide Forgejo session
  // would over-grant beyond a single re-graded request. NOT done here: stripping it
  // needs a running Forgejo to confirm it does not break Forgejo's own CSRF/POSTs.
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

/**
 * The public proxy entrypoint: runs `proxyForge`, then re-frames EVERY response —
 * proxied, redirect or gateway error — so only the app origin may embed the forge
 * (see enforceFrameAncestors). On the wrapper so no early return can escape it.
 */
export const handleForge = async (
  deps: ForgeProxyDeps,
  req: ForgeProxyRequest,
): Promise<ForwardResponse> => {
  const res = await proxyForge(deps, req);
  return { ...res, headers: enforceFrameAncestors(res.headers, deps.appOrigin) };
};
