/**
 * Client for `identity-link` — the only component allowed to know which IdP
 * subject an MXID is bound to.
 *
 * The three-way answer is preserved end to end, because collapsing it is the
 * failure this whole split exists to prevent:
 *
 *   {issuer, subject}  the account is bound
 *   null               the account has NO binding (invariant 7.10)
 *   throw              identity-link could not be asked — RETRY, do not deny
 */

export interface ExternalSubject {
  readonly issuer: string;
  readonly subject: string;
}

export interface SubjectDeps {
  readonly baseUrl: string;
  readonly callerKey: Buffer;
  readonly fetchImpl?: typeof fetch;
}

export class SubjectUnavailable extends Error {
  constructor(cause: string) {
    super(`identity-link could not be asked: ${cause}`);
    this.name = "SubjectUnavailable";
  }
}

export function createSubjectLookup(
  deps: SubjectDeps,
): (mxid: string) => Promise<ExternalSubject | null> {
  const doFetch = deps.fetchImpl ?? fetch;
  const bearer = deps.callerKey.toString("base64url");
  return async (mxid: string): Promise<ExternalSubject | null> => {
    let res: Response;
    try {
      res = await doFetch(`${deps.baseUrl}/identity-link`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ mxid }),
      });
    } catch (err) {
      throw new SubjectUnavailable(String(err));
    }
    if (!res.ok) throw new SubjectUnavailable(`HTTP ${res.status}`);
    try {
      return (await res.json()) as ExternalSubject | null;
    } catch (err) {
      throw new SubjectUnavailable(`unparseable response: ${String(err)}`);
    }
  };
}
