import { authorise, type Decision } from "./authorise.js";
import transit from "transit-js";
import { grantFingerprint, isWritable, type GrantLike } from "./grant.js";
import { filterRequestHeaders, filterResponseHeaders } from "./headers.js";
import { lookup, QUIET_DENY_STUBS } from "./policy.js";
import { SCOPE_CONTEXT_HEADER, type ScopeContext } from "./scope-context.js";
import { extractScope, extractTeamId, ScopeError } from "./scope.js";
import { TicketError, type Tickets } from "./ticket.js";

/**
 * One proxied call, from ticket to upstream and back.
 *
 * Written as a function of values rather than of `IncomingMessage` so the whole
 * decision path is testable without a socket, a Penpot, or a homeserver — the
 * same split that makes jam-sync's connection logic unit-testable. The transport
 * shell around it does IO and nothing else.
 */

export interface ProxyRequest {
  readonly method: string;
  /** The Penpot RPC method name, taken from the path. */
  readonly rpcMethod: string;
  readonly query: URLSearchParams;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
  /** The ticket, already pulled from Authorization or the WS subprotocol. */
  readonly ticket: string | undefined;
}

export interface ProxyResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | number | undefined>;
  readonly body: string;
}

export interface ProxyDeps {
  readonly tickets: Tickets;
  /**
   * Re-derive the grant. `fresh` is true for anything that mutates or subscribes
   * — those must not be authorised from a cached grade, or a revocation would not
   * land until the cache expired.
   */
  readonly grade: (
    userId: string,
    boardId: string,
    opts: { fresh: boolean },
  ) => Promise<GrantLike | null>;
  /** The board→file mapping as it is NOW, for comparison against the ticket. */
  readonly mappingVersion: (boardId: string) => Promise<string>;
  /** The room whose ACL governs a board (board-identity's `scopeOf`). */
  readonly roomOf: (boardId: string) => string | null;
  /** Resolve an indirect resource id to its owning file. */
  readonly ownerOf?: (resourceId: string) => Promise<string | undefined>;
  /** The server-side Penpot credential to inject for this user. */
  readonly credentialFor: (userId: string) => Promise<string>;
  /** The Penpot profile this user maps to, named in the signed scope context. */
  readonly profileFor?: (userId: string) => Promise<string>;
  /**
   * Mints the signed scope context (§6.3). Optional only so the pipeline is
   * testable in isolation; a deployment without it loses the one check Penpot
   * performs on our behalf — the cross-file media copy.
   */
  readonly scopeContext?: ScopeContext;
  readonly forward: (init: {
    rpcMethod: string;
    method: string;
    query: URLSearchParams;
    headers: Record<string, string | string[] | number | undefined>;
    body: string;
  }) => Promise<ProxyResponse>;
}

/**
 * Which methods must be graded against a freshly derived grant.
 *
 * Read from the policy entry, not inferred from the method's name. A naming rule
 * would fit today's table and silently misclassify the first method that broke
 * the convention — and misclassifying a mutation as a read is precisely the bug
 * that lets a revoked user's next write through.
 *
 * An unknown method is going to be denied anyway; grading it fresh costs one
 * derivation and keeps the unknown case on the strict side.
 */
const needsFreshGrade = (rpcMethod: string): boolean => lookup(rpcMethod)?.freshGrade ?? true;

const deny = (reason: string): ProxyResponse => ({
  status: 403,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ error: "forbidden", reason }),
});

/** A denied-but-quiet method's benign, empty transit response (see QUIET_DENY_STUBS). */
const quietDeny = (body: string): ProxyResponse => ({
  status: 200,
  headers: { "content-type": "application/transit+json" },
  body,
});

const unauthorised = (reason: string): ProxyResponse => ({
  status: 401,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ error: "unauthorized", reason }),
});

/**
 * Retryable. Distinct from a denial on purpose: a homeserver that cannot answer
 * must not read as "you are not allowed", or every board slams shut on a blip —
 * and the opposite mistake would let an outage grant access.
 */
const unavailable = (reason: string): ProxyResponse => ({
  status: 503,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ error: "unavailable", reason }),
});

interface TransitMap {
  get(key: unknown): unknown;
  set(key: unknown, value: unknown): unknown;
}

const withEditPermission = (body: string, canEdit: boolean): string => {
  let team: TransitMap;
  try {
    team = transit.reader("json").read(body) as TransitMap;
  } catch {
    return body;
  }
  const permissions = team.get(transit.keyword("permissions")) as TransitMap | null | undefined;
  if (permissions === null || permissions === undefined) return body;
  permissions.set(transit.keyword("can-edit"), canEdit);
  return transit.writer("json").write(team);
};

export const handleProxyRequest = async (
  deps: ProxyDeps,
  request: ProxyRequest,
): Promise<ProxyResponse> => {
  if (request.ticket === undefined || request.ticket.length === 0) {
    return unauthorised("no design ticket presented");
  }

  let claims;
  try {
    claims = deps.tickets.verify(request.ticket);
  } catch (cause) {
    if (cause instanceof TicketError) return unauthorised(cause.message);
    throw cause;
  }

  // Methods the editor calls on boot that the policy denies for data-leak/ownership
  // reasons get a BENIGN EMPTY response — still a denial (never forwarded to Penpot),
  // just quiet, so the embed renders without logging a failed request. No grant or
  // scope is needed: the body carries no data whatever the caller's authority.
  const stub = QUIET_DENY_STUBS.get(request.rpcMethod);
  if (stub !== undefined) return quietDeny(stub);

  const roomId = deps.roomOf(claims.boardId);
  if (roomId === null) return deny("the ticket's board id names no room");

  // Grade before anything touches upstream. Mutations force a fresh derivation.
  let grant: GrantLike | null;
  try {
    grant = await deps.grade(claims.userId, claims.boardId, {
      fresh: needsFreshGrade(request.rpcMethod),
    });
  } catch {
    return unavailable("the authorisation service did not answer");
  }

  let mappingVersion: string;
  try {
    mappingVersion = await deps.mappingVersion(claims.boardId);
  } catch {
    return unavailable("the board mapping could not be read");
  }

  // Scope extraction can fail on a malformed or self-contradicting request; that
  // is a refusal, not a crash.
  let touchedFileIds: readonly string[];
  try {
    const entryProbe = authorise({
      claims,
      method: request.rpcMethod,
      touchedFileIds: [claims.root],
      grant,
      subject: { userId: claims.userId, roomId, resourceId: claims.boardId },
      mappingVersion,
    });
    // A method that is not allowlisted is refused before its body is parsed.
    if (entryProbe.kind === "deny") return deny(entryProbe.reason);
    if (entryProbe.kind === "unavailable") return unavailable(entryProbe.reason);

    const entry = entryProbe.entry;
    if (entry.scopeKind === "self") {
      // get-profile: names only the injected credential, which is this user's own
      // provisioned profile. It touches no foreign file, so the ticket's own root
      // is the only file it can be said to reach — the file loop passes trivially.
      touchedFileIds = [claims.root];
    } else if (entry.scopeKind === "team") {
      // get-team: allowed iff it names the ONE team the ticket was minted for.
      // That equality IS the scope; a mismatch is a cross-board reach and denied.
      const teamId = extractTeamId({
        params: entry.teamParams ?? {},
        query: request.query,
        body: request.body,
        contentType: String(request.headers["content-type"] ?? ""),
      });
      if (teamId === undefined) return deny("this call names no team");
      if (teamId !== claims.teamId) {
        return deny("this call reaches a team outside the ticket's board");
      }
      // The team is in scope and no file is touched; root satisfies the file loop.
      touchedFileIds = [claims.root];
    } else {
      const scope = extractScope({
        entry,
        query: request.query,
        body: request.body,
        contentType: String(request.headers["content-type"] ?? ""),
      });

      const resolved: string[] = [...scope.fileIds];
      for (const resourceId of scope.indirectResourceIds) {
        if (deps.ownerOf === undefined) {
          // An entry that declares an indirect resource and has no resolver cannot
          // be authorised. Refusing beats guessing.
          return deny("this call names a resource whose owning file cannot be resolved");
        }
        const owner = await deps.ownerOf(resourceId);
        if (owner === undefined) return deny("a referenced resource has no resolvable owner");
        resolved.push(owner);
      }
      touchedFileIds = resolved;
    }
  } catch (cause) {
    if (cause instanceof ScopeError) return deny(cause.message);
    throw cause;
  }

  // The real decision, now over every file the call actually touches.
  const decision: Decision = authorise({
    claims,
    method: request.rpcMethod,
    touchedFileIds,
    grant,
    subject: { userId: claims.userId, roomId, resourceId: claims.boardId },
    mappingVersion,
  });
  if (decision.kind === "deny") return deny(decision.reason);
  if (decision.kind === "unavailable") return unavailable(decision.reason);

  const credential = await deps.credentialFor(claims.userId);

  // Client headers are filtered to an allowlist, then OUR credential is attached.
  // Nothing the browser sent can influence how Penpot authenticates this.
  const upstreamHeaders: Record<string, string | string[] | number | undefined> = {
    ...filterRequestHeaders(request.headers),
    authorization: `Bearer ${credential}`,
  };

  // The one fact Penpot is told, for the one check it makes on our behalf: the
  // board scope, so its media-copy refuses a reference to another board's file.
  // A native read check cannot catch that, because one profile is admitted to
  // every board its user opens.
  if (deps.scopeContext !== undefined && deps.profileFor !== undefined) {
    upstreamHeaders[SCOPE_CONTEXT_HEADER] = deps.scopeContext.issue({
      profileId: await deps.profileFor(claims.userId),
      root: claims.root,
      targetFileId: touchedFileIds[0] ?? claims.root,
      method: request.rpcMethod,
    });
  }

  const call =
    request.rpcMethod === "get-font-variants"
      ? { method: "GET", query: new URLSearchParams({ "file-id": claims.root }), body: "" }
      : { method: request.method, query: request.query, body: request.body };
  const response = await deps.forward({
    rpcMethod: request.rpcMethod,
    headers: upstreamHeaders,
    ...call,
  });

  // And the response is filtered on the way back, so an upstream Set-Cookie or
  // auth header cannot hand the browser a profile-wide Penpot credential.
  const headers = filterResponseHeaders(
    response.headers as Record<string, string | string[] | undefined>,
  );
  const contentType = String(response.headers["content-type"] ?? "");
  if (
    request.rpcMethod === "get-team" &&
    response.status === 200 &&
    contentType.includes("transit") &&
    grant !== null
  ) {
    const body = withEditPermission(response.body, isWritable(grant));
    delete headers["content-length"];
    delete headers["content-encoding"];
    delete headers.etag;
    return { status: response.status, headers, body };
  }
  return { status: response.status, headers, body: response.body };
};

export { grantFingerprint };
