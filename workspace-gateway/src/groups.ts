import type { ExternalSubject } from "./subjects.js";

/**
 * Resolves an IdP subject's group ids from Keycloak's Admin API.
 *
 * Group ids, never names or paths: a Keycloak group can be renamed and a path can
 * be re-parented, and spec invariant 7.11 requires every identifier used in
 * authorization to be immutable. The Admin API returns a stable UUID per group;
 * that is what an `idp-group` row stores.
 *
 * The subject must also be ACTIVE. A disabled or deleted IdP user holding a
 * still-valid Matrix token must stop matching group rows immediately (Codex round
 * 3) — otherwise offboarding at the IdP would not revoke document access.
 */

export interface GroupDeps {
  /** e.g. `http://localhost:8081` */
  readonly keycloakUrl: string;
  readonly realm: string;
  /** Service-account client credentials with `view-users` on the realm. */
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export class GroupsUnavailable extends Error {
  constructor(cause: string) {
    super(`IdP groups could not be resolved: ${cause}`);
    this.name = "GroupsUnavailable";
  }
}

interface TokenCache {
  token: string;
  expiresAt: number;
}

export function createGroupResolver(deps: GroupDeps) {
  const doFetch = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  let cache: TokenCache | null = null;

  const adminToken = async (): Promise<string> => {
    if (cache !== null && cache.expiresAt > now()) return cache.token;
    let res: Response;
    try {
      res = await doFetch(
        `${deps.keycloakUrl}/realms/${deps.realm}/protocol/openid-connect/token`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: deps.clientId,
            client_secret: deps.clientSecret,
          }).toString(),
        },
      );
    } catch (err) {
      throw new GroupsUnavailable(String(err));
    }
    if (!res.ok) throw new GroupsUnavailable(`token endpoint HTTP ${res.status}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (typeof body.access_token !== "string") {
      throw new GroupsUnavailable("token endpoint returned no access_token");
    }
    // Refresh a little early so a request never races the expiry.
    cache = { token: body.access_token, expiresAt: now() + (body.expires_in ?? 60) * 900 };
    return body.access_token;
  };

  const get = async (path: string, token: string): Promise<Response> => {
    try {
      return await doFetch(`${deps.keycloakUrl}/admin/realms/${deps.realm}${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
    } catch (err) {
      throw new GroupsUnavailable(String(err));
    }
  };

  /**
   * `null` when the subject is unknown or disabled at the IdP — a real answer
   * meaning "matches no group row". Throws when Keycloak could not be asked.
   */
  return async (subject: ExternalSubject): Promise<readonly string[] | null> => {
    const token = await adminToken();

    const user = await get(`/users/${encodeURIComponent(subject.subject)}`, token);
    if (user.status === 404) return null;
    if (!user.ok) throw new GroupsUnavailable(`user lookup HTTP ${user.status}`);
    const profile = (await user.json()) as { enabled?: unknown };
    // Offboarding at the IdP must revoke immediately, not at token expiry — and the
    // check is `=== true`, not `!== false`. A missing or non-boolean `enabled` means
    // we did not get an answer we understand, and "we could not confirm this account
    // is active" must not read as "it is active".
    if (profile.enabled !== true) {
      if (typeof profile.enabled === "boolean") return null;
      throw new GroupsUnavailable("user response did not state whether the account is enabled");
    }

    const groups = await get(`/users/${encodeURIComponent(subject.subject)}/groups`, token);
    if (groups.status === 404) return null;
    if (!groups.ok) throw new GroupsUnavailable(`group lookup HTTP ${groups.status}`);
    let list: unknown;
    try {
      list = await groups.json();
    } catch (err) {
      throw new GroupsUnavailable(`unparseable group response: ${String(err)}`);
    }
    // A 200 whose body is not the expected shape means we did not get an answer
    // we understand. That is "could not be asked", not "holds no groups" —
    // treating it as the latter would silently drop every group grant.
    if (!Array.isArray(list)) throw new GroupsUnavailable("group response was not an array");
    return (list as { id?: unknown }[])
      .map((g) => g.id)
      .filter((id): id is string => typeof id === "string");
  };
}
