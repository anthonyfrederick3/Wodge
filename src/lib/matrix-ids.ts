/**
 * Helpers for expanding user-entered identifiers into fully-qualified Matrix
 * ids, so people can type `bob` instead of `@bob:home.server` and `general`
 * instead of `#general:home.server`. The data layer applies these using the
 * signed-in user's home domain before hitting the SDK.
 */

/** The domain (server name) of a Matrix id — everything after the first colon. */
export function domainOf(userId: string): string {
  const i = userId.indexOf(":");
  return i >= 0 ? userId.slice(i + 1) : "";
}

/**
 * The localpart of a Matrix user id — the segment between the leading `@` and
 * the `:domain`. Used as a display fallback when no display name is available
 * (`@bob:hs` → `bob`). Returns the input unchanged if it has no parseable
 * localpart.
 */
export function localpartOf(userId: string): string {
  return userId.split(":")[0]?.replace(/^@/, "") ?? userId;
}

/**
 * Expand a DM target into a full user id. Already-qualified input (`@…`) is
 * left alone; a bare localpart (`bob`) gets the sigil + home domain
 * (`@bob:home`); a `localpart:domain` missing only the sigil gets the `@`.
 */
export function qualifyUserId(input: string, homeDomain: string): string {
  const v = input.trim();
  if (v.startsWith("@")) return v;
  if (v.includes(":")) return `@${v}`;
  return `@${v}:${homeDomain}`;
}

/**
 * Expand a room reference. A room id (`!…`) or alias (`#…`) is left alone; a
 * bare name (`general`) becomes an alias (`#general:home`); a `name:domain`
 * missing only the sigil gets the `#`.
 */
export function qualifyRoomQuery(input: string, homeDomain: string): string {
  const v = input.trim();
  if (v.startsWith("!") || v.startsWith("#")) return v;
  if (v.includes(":")) return `#${v}`;
  return `#${v}:${homeDomain}`;
}

/**
 * Best-effort public-room alias localpart from a display name. Matrix aliases
 * are joined as `#localpart:server`; createRoom takes only the localpart.
 *
 * Keep the readable prefix for operator/debugging use, but add a high-entropy
 * suffix so many rooms can share the same display name without competing for
 * the same alias. The UI should display the room name, not this alias.
 * Returns undefined if no safe alias-prefix characters remain.
 */
export function roomAliasLocalpartFromName(name: string): string | undefined {
  const prefix = name
    .trim()
    .replace(/^#/, "")
    .replace(/:.+$/, "")
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._=-]/g, "");
  return prefix.length > 0 ? `${prefix}-${randomAliasSuffix()}` : undefined;
}

function randomAliasSuffix(): string {
  const cryptoApi = (globalThis as Partial<{ crypto: Crypto }>).crypto;
  if (cryptoApi !== undefined) {
    const values = new Uint32Array(2);
    cryptoApi.getRandomValues(values);
    return [...values].map((n) => n.toString(36).padStart(7, "0")).join("");
  }
  return `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
}
