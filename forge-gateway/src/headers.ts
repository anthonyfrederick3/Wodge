import type { IncomingHttpHeaders } from "node:http";

/**
 * Header hygiene for a FULL-APP proxy. design-gateway allowlists because it
 * proxies a narrow JSON-RPC surface; Forgejo is a whole web app whose header
 * needs aren't enumerable, so we invert: forward everything EXCEPT the
 * credential/identity-bearing headers and the hop-by-hop headers.
 */

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

/**
 * The critical control — the analog of design-gateway's `REQUEST_FORBIDDEN`. A
 * client must NEVER set `authorization` (the gateway owns upstream auth) or ANY
 * `x-webauth-*` header: Forgejo trusts that whole family from the proxy to assert
 * the user, email and groups, so a client that set one would impersonate or
 * over-grant. Prefix-matched, not a fixed list, so any x-webauth-* Forgejo starts
 * honouring is refused by default.
 */
const isForbiddenRequestHeader = (k: string): boolean =>
  k === "authorization" || k.startsWith("x-webauth-");

/** Drop the gateway's own ticket cookie from a Cookie header; keep Forgejo's own cookies. */
const stripOwnCookie = (value: string, cookieName: string): string =>
  value
    .split(/;\s*/)
    .filter((pair) => pair.length > 0 && !pair.startsWith(`${cookieName}=`))
    .join("; ");

/**
 * Browser → Forgejo. Coerced to `Record<string,string>` (the transport's request
 * header shape); request headers are single-valued in practice, and a stray
 * array is comma-joined rather than dropped.
 */
export const filterRequestHeaders = (
  headers: IncomingHttpHeaders,
  cookieName: string,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(k) || isForbiddenRequestHeader(k)) continue;
    const joined = Array.isArray(value) ? value.join(", ") : value;
    if (k === "cookie") {
      const stripped = stripOwnCookie(joined, cookieName);
      if (stripped !== "") out["cookie"] = stripped;
      continue;
    }
    out[k] = joined;
  }
  return out;
};

/**
 * Forgejo → browser. Forgejo's own `Set-Cookie` (session/`_csrf`) IS passed
 * through — see handler.ts for why that is correct for the GLOBAL view and must
 * change for the per-room ACL track.
 */
export const filterResponseHeaders = (
  headers: Record<string, string | string[]>,
): Record<string, string | string[]> => {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    // `forward` reads the body via fetch, which ALREADY decompressed it, and
    // re-buffers it whole. Passing the upstream `content-encoding` (gzip) would
    // make the client try to decompress plain bytes, and the upstream
    // `content-length` no longer matches the decoded body — both corrupt the
    // response (and crash a downstream proxy). Drop them; the transport sets the
    // correct length from the buffer.
    if (HOP_BY_HOP.has(k) || k === "content-encoding" || k === "content-length") continue;
    out[key] = value;
  }
  return out;
};

const SECRET_HEADERS = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "x-webauth-user",
  "x-webauth-email",
  "x-webauth-fullname",
]);

/** Redact credential-bearing headers so tickets/cookies never reach a log. */
export const redact = (headers: IncomingHttpHeaders): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const k = key.toLowerCase();
    out[k] = SECRET_HEADERS.has(k) ? "<redacted>" : Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
};
