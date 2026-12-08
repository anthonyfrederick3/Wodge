/**
 * The one question this service answers: which verified external IdP subject is
 * this MXID bound to?
 *
 * `null` and a thrown error mean DIFFERENT things and must never be collapsed.
 * `null` is an ANSWER — this account has no binding, so it matches no
 * `idp-group` row (spec invariant 7.10). A throw means Synapse could not be
 * asked; answering `null` from that would silently strip every group grant for
 * every user the moment an admin token expired or the homeserver restarted.
 * This is `acl-bridge`'s denial-vs-failure doctrine, and the consequence here is
 * the same shape: callers can retry a throw and cannot retry a `null`.
 *
 * The MXID localpart is NEVER consulted. Deriving a subject from it is the
 * impersonation channel this whole service exists to close (spec §2.2).
 */

export interface ExternalSubject {
  readonly issuer: string;
  readonly subject: string;
}

export interface LookupDeps {
  readonly homeserver: string;
  readonly adminToken: string;
  /**
   * Synapse's idp_id, PREFIXED — `oidc-keycloak`, not `keycloak`. Synapse
   * prefixes the configured provider id with `oidc-`; verified live against a
   * real homeserver. A wrong value here matches nothing and returns `null` for
   * every user, which strips all group access rather than failing loudly, so
   * config treats it as required with no default.
   */
  readonly authProvider: string;
  /**
   * The OIDC issuer URL. A deployment fact — Synapse's `external_ids` records
   * the provider id and the subject, never the issuer.
   */
  readonly issuer: string;
  readonly fetchImpl?: typeof fetch;
}

export class LookupUnavailable extends Error {
  constructor(cause: string) {
    super(`Synapse could not be asked for this account's external ids: ${cause}`);
    this.name = "LookupUnavailable";
  }
}

interface AdminUserResponse {
  external_ids?: { auth_provider?: string; external_id?: string }[];
}

export function createLookup(deps: LookupDeps): (mxid: string) => Promise<ExternalSubject | null> {
  const doFetch = deps.fetchImpl ?? fetch;
  return async (mxid: string): Promise<ExternalSubject | null> => {
    const url = `${deps.homeserver}/_synapse/admin/v2/users/${encodeURIComponent(mxid)}`;
    let res: Response;
    try {
      res = await doFetch(url, { headers: { Authorization: `Bearer ${deps.adminToken}` } });
    } catch (err) {
      throw new LookupUnavailable(String(err));
    }
    // A user Synapse does not know has no binding. That is an ANSWER, not a failure.
    if (res.status === 404) return null;
    // Everything else non-OK is the homeserver failing to answer — including 401,
    // which means OUR admin token is bad. Reading that as "no binding" would
    // deny every group-shared document in the deployment, silently.
    if (!res.ok) throw new LookupUnavailable(`HTTP ${res.status}`);

    let body: AdminUserResponse;
    try {
      body = (await res.json()) as AdminUserResponse;
    } catch (err) {
      throw new LookupUnavailable(`unparseable response: ${String(err)}`);
    }
    const match = (body.external_ids ?? []).find((e) => e.auth_provider === deps.authProvider);
    if (match?.external_id === undefined || match.external_id === "") return null;
    return { issuer: deps.issuer, subject: match.external_id };
  };
}
