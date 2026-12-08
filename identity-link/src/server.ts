import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExternalSubject } from "./external-ids.js";

/**
 * ONE route, POST only.
 *
 * `GET /identity-link?mxid=...` is deliberately a 405 rather than a
 * convenience: a query-string form puts MXIDs into request lines and access
 * logs, and makes the natural implementation an enumeration endpoint. Spec
 * invariant 7.12 forbids both.
 */

export type LookupOutcome = "found" | "none" | "unavailable";

export interface AuditEvent {
  readonly mxid: string;
  readonly outcome: LookupOutcome;
}

export interface HandlerDeps {
  readonly lookup: (mxid: string) => Promise<ExternalSubject | null>;
  readonly authorised: (header: string | undefined) => boolean;
  readonly limiter: (key: string) => boolean;
  /**
   * Records THAT a lookup happened and how it went — never what it returned.
   * The `{issuer, subject}` linkage is itself sensitive identity data (spec
   * §2.2); writing it to a log would put in a logfile exactly the correlation
   * this service exists to keep behind an authenticated, rate-limited door.
   */
  readonly audit: (event: AuditEvent) => void;
}

const MAX_BODY = 4096;

const send = (res: ServerResponse, code: number, body: unknown): void => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export function createHandler(deps: HandlerDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/health") return send(res, 200, { ok: true });
    if (path !== "/identity-link") return send(res, 404, { error: "not found" });
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
    if (!deps.authorised(req.headers.authorization)) {
      return send(res, 401, { error: "unauthorised" });
    }

    let raw = "";
    for await (const chunk of req) {
      raw += String(chunk);
      if (raw.length > MAX_BODY) return send(res, 413, { error: "body too large" });
    }

    let mxid: unknown;
    try {
      mxid = (JSON.parse(raw) as { mxid?: unknown }).mxid;
    } catch {
      return send(res, 400, { error: "malformed body" });
    }
    if (typeof mxid !== "string" || !mxid.startsWith("@") || !mxid.includes(":")) {
      return send(res, 400, { error: "mxid required" });
    }

    if (!deps.limiter(mxid)) return send(res, 429, { error: "rate limited" });

    try {
      const result = await deps.lookup(mxid);
      deps.audit({ mxid, outcome: result === null ? "none" : "found" });
      return send(res, 200, result);
    } catch {
      deps.audit({ mxid, outcome: "unavailable" });
      // Retryable, and NOT null — see external-ids.ts. The body is deliberately
      // generic so it cannot become an oracle about the account.
      return send(res, 503, { error: "identity lookup unavailable" });
    }
  };
}
