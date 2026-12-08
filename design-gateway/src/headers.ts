import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";

/**
 * Header allowlists, both directions.
 *
 * Allowlists rather than blocklists, because the failure modes are asymmetric: a
 * header this file forgets to *forward* is a bug someone notices, and a header it
 * forgets to *strip* is a credential leak nobody notices. The two that matter:
 *
 * - inbound, the browser must not be able to influence Penpot's authentication.
 *   The gateway injects the identity; anything the client sent in that space is
 *   removed, not merged.
 * - outbound, Penpot's own credential must never reach the browser. The gateway
 *   holds a real Penpot session, so an upstream `Set-Cookie` — from a refresh, a
 *   renewal, or an error path — would hand the browser exactly the profile-wide
 *   credential this design refuses to give it.
 */

/** Client → upstream. Everything else is dropped. */
const REQUEST_ALLOWED = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "content-length",
  "if-none-match",
  "if-modified-since",
  // Penpot's own client-identification headers; harmless and it expects them.
  "x-client",
  "x-frontend-version",
  "x-session-id",
  "x-external-session-id",
  "x-event-origin",
]);

/** Upstream → client. Everything else is dropped. */
const RESPONSE_ALLOWED = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "etag",
  "last-modified",
  "vary",
]);

/**
 * Never forwarded upstream, even if some future edit adds them to the allowlist
 * — this is the belt to the allowlist's braces, and it names the exact things
 * whose leakage would be a vulnerability rather than a bug.
 */
const REQUEST_FORBIDDEN = new Set([
  "cookie",
  "authorization",
  "x-shared-key",
  // The signed scope context is minted by the gateway per request. A client copy
  // must never survive to be seen by the backend.
  "x-design-scope",
]);

export const filterRequestHeaders = (headers: IncomingHttpHeaders): OutgoingHttpHeaders => {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (REQUEST_FORBIDDEN.has(key)) continue;
    if (!REQUEST_ALLOWED.has(key)) continue;
    if (value !== undefined) out[key] = value;
  }
  return out;
};

export const filterResponseHeaders = (headers: IncomingHttpHeaders): OutgoingHttpHeaders => {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (!RESPONSE_ALLOWED.has(key)) continue;
    if (value !== undefined) out[key] = value;
  }
  return out;
};

/**
 * What an asset response must carry.
 *
 * `no-store`, because revocation has to reach a browser that already has the
 * bytes' URL. Penpot's own asset handler sets a 24-hour `max-age`; forwarding
 * that would let a cached read outlive a `view → none` by a day, which would make
 * the live-revocation guarantee false for exactly the surface most likely to be
 * re-fetched.
 */
export const assetCacheHeaders = (): OutgoingHttpHeaders => ({
  "cache-control": "no-store, private",
});

/**
 * Values that must never appear in a log line.
 *
 * The ticket is a replayable bearer credential, and it travels in a header and in
 * a WebSocket subprotocol — both of which are exactly what a proxy access log
 * records by default.
 */
export const redact = (headers: IncomingHttpHeaders): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (key === "authorization" || key === "sec-websocket-protocol" || key === "cookie") {
      out[key] = "<redacted>";
    } else if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
};
