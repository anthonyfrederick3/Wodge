import { DataLayerError } from "../errors";
import { isValidHomeserverUrl } from "../../lib/config";

// Misc web-layer utilities extracted from WebDataLayer (god-file split):
// the "not implemented" error factory, homeserver-domain parsing, and
// the login/pagination input validators. Pure functions.

export function unsupported(method: string): DataLayerError {
  return DataLayerError.of(
    "Unsupported",
    `WebDataLayer.${method} is not implemented yet — coming in a follow-up milestone.`,
    { context: { method } },
  );
}

/**
 * Translate `host` (a URL, a homeserver hostname, or a `@user:domain`-style
 * id) into the domain `AutoDiscovery.findClientConfig` expects. Throws
 * `DataLayerError("InvalidInput")` rather than a native TypeError when the
 * input can't be parsed, so callers never see the raw exception.
 */
export function parseDomain(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) {
    throw DataLayerError.of("InvalidInput", "Server URL is required");
  }
  if (trimmed.startsWith("@") && trimmed.includes(":")) {
    const domain = trimmed.split(":").slice(1).join(":");
    if (!domain) {
      throw DataLayerError.of("InvalidInput", `Invalid user id: ${trimmed}`);
    }
    return domain;
  }
  if (trimmed.includes("://")) {
    try {
      return new URL(trimmed).hostname;
    } catch {
      throw DataLayerError.of("InvalidInput", `Invalid URL: ${trimmed}`);
    }
  }
  return trimmed;
}

/** Throw InvalidInput unless `limit` is a positive integer (mirrors InMemory). */
export function requirePositiveLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw DataLayerError.of(
      "InvalidInput",
      `limit must be a positive integer (got ${String(limit)})`,
    );
  }
}

/**
 * Normalize a user-entered server value into a URL string suitable for the
 * SDK's `baseUrl`. Adds `https://` when the scheme is missing.
 */
export function normalizeUrl(server: string): string {
  const trimmed = server.trim();
  if (!trimmed) {
    throw DataLayerError.of("InvalidInput", "Server URL is required");
  }
  let url: string;
  try {
    url = trimmed.includes("://")
      ? new URL(trimmed).toString()
      : new URL(`https://${trimmed}`).toString();
  } catch {
    throw DataLayerError.of("InvalidInput", `Invalid server URL: ${trimmed}`);
  }
  // Enforce TLS at the LOGIN boundary: the client points its API calls AND the SSO
  // window.open at this URL, so an unpinned deployment must not be steered to a
  // cleartext/attacker homeserver. https, or http only on loopback (dev) — the same
  // guard the runtime config loader applies to a pinned homeserver.
  if (!isValidHomeserverUrl(url)) {
    throw DataLayerError.of(
      "InvalidInput",
      "Homeserver must use https (http allowed only on loopback)",
    );
  }
  return url;
}
