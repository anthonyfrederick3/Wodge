import { createHash, randomBytes } from "node:crypto";
import type { ForgeAdmin, ForgeIdentity } from "./identity.js";

export interface ForgejoAdminConfig {
  readonly origin: string;
  /** A Forgejo site-admin token. Absent → provision is derive-only (auto-registration). */
  readonly adminToken?: string | undefined;
  readonly usernamePrefix?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export class ForgeAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForgeAdminError";
  }
}

/**
 * A deterministic, sanitised Forgejo username for a Matrix user id: the localpart
 * (lowercased, non-alnum → dash) plus an 8-hex sha256 suffix that keeps it unique
 * even when two localparts sanitise to the same string. Forgejo usernames are
 * alnum/dash/underscore/dot, ≤40 chars, no leading/trailing dash — so the base is
 * trimmed to fit and any trailing dash is removed.
 */
export const deriveUsername = (matrixUserId: string, prefix = "mx-"): string => {
  const hash = createHash("sha256").update(matrixUserId).digest("hex").slice(0, 8);
  const localpart = matrixUserId.replace(/^@/, "").split(":")[0] ?? "";
  const safe = localpart
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = safe.length > 0 ? safe : "user";
  const suffix = `-${hash}`;
  const room = Math.max(1, 40 - prefix.length - suffix.length);
  const trimmedBase = base.slice(0, room).replace(/-+$/g, "") || "user";
  return `${prefix}${trimmedBase}${suffix}`;
};

/**
 * A human display name for a Matrix user id — the localpart of `@localpart:server`.
 * Forgejo shows this as the account's "full name" (instead of the derived username
 * handle) when DEFAULT_SHOW_FULL_NAME is on. Kept trivial on purpose (no homeserver
 * round-trip); a richer source — the Matrix profile display name — can replace it
 * later without touching callers.
 */
export const deriveDisplayName = (matrixUserId: string): string => {
  const localpart = matrixUserId.replace(/^@/, "").split(":")[0] ?? "";
  // This value travels in an HTTP header (Latin-1, no control bytes) and becomes
  // Forgejo's stored full name. Modern Matrix localparts are already safe ASCII,
  // but HISTORICAL ids may carry control or non-Latin1 bytes that fetch's header
  // construction rejects outright — which would 500 EVERY request for that user.
  // Keep only printable single-byte characters so such an account degrades to a
  // plainer name instead of a broken forge; empty → a neutral fallback.
  const safe = Array.from(localpart)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f && code <= 0xff;
    })
    .join("")
    .slice(0, 100)
    .trim();
  return safe.length > 0 ? safe : "user";
};

const randomPassword = (): string => randomBytes(24).toString("base64url");

/**
 * With no admin token the gateway relies on Forgejo's reverse-proxy
 * AUTO-REGISTRATION: the `X-WEBAUTH-USER` header alone creates and logs in the
 * user, so `provision` just derives the username. With an admin token it ensures
 * the user exists with controlled identity fields (idempotent) before returning.
 * A per-user API/git token is not minted here — the iframe UI authenticates by
 * the webauth header, and token minting belongs to a later non-iframe API slice.
 */
export const createForgejoAdmin = (config: ForgejoAdminConfig): ForgeAdmin => {
  const fetchImpl = config.fetchImpl ?? fetch;
  const prefix = config.usernamePrefix ?? "mx-";
  const adminToken = config.adminToken;

  const ensureUser = async (username: string, matrixUserId: string): Promise<void> => {
    const auth = `token ${adminToken ?? ""}`;
    const check = await fetchImpl(`${config.origin}/api/v1/users/${encodeURIComponent(username)}`, {
      headers: { authorization: auth, accept: "application/json" },
    });
    if (check.status === 200) return;
    if (check.status !== 404) {
      throw new ForgeAdminError(`checking user ${username} answered ${String(check.status)}`);
    }
    const create = await fetchImpl(`${config.origin}/api/v1/admin/users`, {
      method: "POST",
      headers: {
        authorization: auth,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        username,
        email: `${username}@forge.invalid`,
        full_name: deriveDisplayName(matrixUserId),
        password: randomPassword(),
        must_change_password: false,
        visibility: "private",
      }),
    });
    // 201 created; 422 "already exists" is an idempotent success (a concurrent
    // create won the race).
    if (create.status !== 201 && create.status !== 422) {
      throw new ForgeAdminError(`creating user ${username} answered ${String(create.status)}`);
    }
  };

  return {
    provision: async (matrixUserId: string): Promise<ForgeIdentity> => {
      const username = deriveUsername(matrixUserId, prefix);
      if (adminToken === undefined || adminToken === "") return { username };
      await ensureUser(username, matrixUserId);
      return { username };
    },
  };
};
