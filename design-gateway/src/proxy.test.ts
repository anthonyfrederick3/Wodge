import { describe, expect, it, vi } from "vitest";
import { grantFingerprint, type GrantLike } from "./grant.js";
import { handleProxyRequest, type ProxyDeps, type ProxyRequest } from "./proxy.js";
import { createScopeContext, SCOPE_CONTEXT_HEADER } from "./scope-context.js";
import { createTickets, type TicketClaims } from "./ticket.js";

const KEY = Buffer.alloc(32, 3);
const ROOT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const TEAM = "33333333-3333-3333-3333-333333333333";
const OTHER_TEAM = "44444444-4444-4444-4444-444444444444";
const USER = "@alice:example.org";
const ROOM = "!room:example.org";
const BOARD = `${ROOM}|b1`;

const tickets = createTickets({ key: KEY, ttlMs: 60_000 });

const grant = (
  caps: readonly string[] = ["view", "comment", "export", "inspect", "edit"],
): GrantLike => ({
  allowed: true,
  capabilities: new Set(caps),
  canManage: false,
  lifecycle: "active",
});

const claimsFor = (g: GrantLike): TicketClaims => ({
  userId: USER,
  boardId: BOARD,
  root: ROOT,
  teamId: TEAM,
  capabilities: [...g.capabilities],
  grantFingerprint: grantFingerprint({ userId: USER, roomId: ROOM, resourceId: BOARD }, g),
  mappingVersion: "mv-1",
});

const transitBody = (pairs: Record<string, string>): string =>
  JSON.stringify(["^ ", ...Object.entries(pairs).flatMap(([k, v]) => [`~:${k}`, `~u${v}`])]);

const deps = (over: Partial<ProxyDeps> = {}): ProxyDeps & { forward: ReturnType<typeof vi.fn> } => {
  const forward = vi.fn(async () => ({
    status: 200,
    headers: {
      "content-type": "application/transit+json",
      // Upstream hands back a credential — the gateway must not relay it.
      "set-cookie": ["auth-token=penpot-session; Path=/"],
      authorization: "Bearer penpot-internal",
    },
    body: "ok",
  }));
  return {
    tickets,
    grade: async () => grant(),
    mappingVersion: async () => "mv-1",
    roomOf: () => ROOM,
    credentialFor: async () => "penpot-credential",
    forward,
    ...over,
  } as ProxyDeps & { forward: ReturnType<typeof vi.fn> };
};

const request = (over: Partial<ProxyRequest> = {}): ProxyRequest => ({
  method: "GET",
  rpcMethod: "get-file",
  query: new URLSearchParams({ id: ROOT }),
  headers: {},
  body: "",
  ticket: tickets.issue(claimsFor(grant())).token,
  ...over,
});

describe("ticket handling", () => {
  it("refuses a request with no ticket", async () => {
    expect((await handleProxyRequest(deps(), request({ ticket: undefined }))).status).toBe(401);
  });

  it("refuses a forged ticket", async () => {
    const other = createTickets({ key: Buffer.alloc(32, 9), ttlMs: 60_000 });
    const forged = other.issue(claimsFor(grant())).token;
    expect((await handleProxyRequest(deps(), request({ ticket: forged }))).status).toBe(401);
  });
});

describe("policy", () => {
  it("forwards an allowlisted read", async () => {
    const d = deps();
    const response = await handleProxyRequest(d, request());
    expect(response.status).toBe(200);
    expect(d.forward).toHaveBeenCalledOnce();
  });

  it("refuses a method that is not allowlisted, without forwarding", async () => {
    const d = deps();
    const response = await handleProxyRequest(d, request({ rpcMethod: "get-teams" }));
    expect(response.status).toBe(403);
    expect(d.forward).not.toHaveBeenCalled();
  });
});

describe("boot reads", () => {
  it("forwards get-profile — the caller's own credential names no file", async () => {
    const d = deps();
    const response = await handleProxyRequest(
      d,
      request({ rpcMethod: "get-profile", query: new URLSearchParams() }),
    );
    expect(response.status).toBe(200);
    expect(d.forward).toHaveBeenCalledOnce();
  });

  it("forwards get-team for the ticket's own team", async () => {
    const d = deps();
    const response = await handleProxyRequest(
      d,
      request({ rpcMethod: "get-team", query: new URLSearchParams({ id: TEAM }) }),
    );
    expect(response.status).toBe(200);
    expect(d.forward).toHaveBeenCalledOnce();
  });

  it("refuses get-team for a different team, without forwarding", async () => {
    const d = deps();
    const response = await handleProxyRequest(
      d,
      request({ rpcMethod: "get-team", query: new URLSearchParams({ id: OTHER_TEAM }) }),
    );
    expect(response.status).toBe(403);
    expect(d.forward).not.toHaveBeenCalled();
  });

  it("forwards get-font-variants for the ticket's own team (named by team-id)", async () => {
    const d = deps();
    const response = await handleProxyRequest(
      d,
      request({ rpcMethod: "get-font-variants", query: new URLSearchParams({ "team-id": TEAM }) }),
    );
    expect(response.status).toBe(200);
    expect(d.forward).toHaveBeenCalledOnce();
  });

  it("refuses get-font-variants for a different team", async () => {
    const d = deps();
    const response = await handleProxyRequest(
      d,
      request({
        rpcMethod: "get-font-variants",
        query: new URLSearchParams({ "team-id": OTHER_TEAM }),
      }),
    );
    expect(response.status).toBe(403);
    expect(d.forward).not.toHaveBeenCalled();
  });

  it("refuses get-team that names no team", async () => {
    const d = deps();
    const response = await handleProxyRequest(
      d,
      request({ rpcMethod: "get-team", query: new URLSearchParams() }),
    );
    expect(response.status).toBe(403);
    expect(d.forward).not.toHaveBeenCalled();
  });

  it("get-teams (plural) stays denied", async () => {
    const d = deps();
    const response = await handleProxyRequest(d, request({ rpcMethod: "get-teams" }));
    expect(response.status).toBe(403);
    expect(d.forward).not.toHaveBeenCalled();
  });
});

describe("scope", () => {
  it("refuses a read of another file", async () => {
    const d = deps();
    const response = await handleProxyRequest(
      d,
      request({ query: new URLSearchParams({ id: OTHER }) }),
    );
    expect(response.status).toBe(403);
    expect(d.forward).not.toHaveBeenCalled();
  });

  /**
   * Penpot merges the body over the query, so this is the shape of the bypass
   * the gateway has to refuse: the ticket's file in the query, another in the body.
   */
  it("refuses a request that shows the gateway one file and Penpot another", async () => {
    const d = deps();
    const response = await handleProxyRequest(
      d,
      request({
        method: "POST",
        rpcMethod: "update-file",
        query: new URLSearchParams({ id: ROOT }),
        headers: { "content-type": "application/transit+json" },
        body: transitBody({ id: OTHER }),
      }),
    );
    expect(response.status).toBe(403);
    expect(d.forward).not.toHaveBeenCalled();
  });
});

describe("revocation", () => {
  it("refuses a mutation once the live grant drops edit", async () => {
    const d = deps({ grade: async () => grant(["view"]) });
    const response = await handleProxyRequest(
      d,
      request({
        method: "POST",
        rpcMethod: "update-file",
        headers: { "content-type": "application/transit+json" },
        body: transitBody({ id: ROOT }),
      }),
    );
    expect(response.status).toBe(403);
    expect(d.forward).not.toHaveBeenCalled();
  });

  /** Mutations must be graded against a freshly derived grant, not a cached one. */
  it("forces a fresh grade for a mutation and allows a cached one for a read", async () => {
    const grade = vi.fn(async () => grant());
    const d = deps({ grade });
    await handleProxyRequest(d, request());
    expect(grade).toHaveBeenLastCalledWith(USER, BOARD, { fresh: false });

    await handleProxyRequest(
      d,
      request({
        method: "POST",
        rpcMethod: "update-file",
        headers: { "content-type": "application/transit+json" },
        body: transitBody({ id: ROOT }),
      }),
    );
    expect(grade).toHaveBeenLastCalledWith(USER, BOARD, { fresh: true });
  });

  it("reports 503, not 403, when the grant cannot be derived", async () => {
    const d = deps({
      grade: async () => {
        throw new Error("homeserver down");
      },
    });
    expect((await handleProxyRequest(d, request())).status).toBe(503);
  });

  it("refuses when the board now maps to a different file", async () => {
    const d = deps({ mappingVersion: async () => "mv-2" });
    expect((await handleProxyRequest(d, request())).status).toBe(403);
  });
});

describe("credential containment", () => {
  it("injects the server-side credential and never the client's headers", async () => {
    const d = deps();
    await handleProxyRequest(
      d,
      request({
        headers: { cookie: "auth-token=stolen", authorization: "Bearer client-supplied" },
      }),
    );
    const sent = d.forward.mock.calls[0]?.[0] as { headers: Record<string, unknown> };
    expect(sent.headers["authorization"]).toBe("Bearer penpot-credential");
    expect(sent.headers["cookie"]).toBeUndefined();
  });

  /**
   * The one fact Penpot is told. Without it, the fork's media-copy check falls
   * back to a native read — which passes for a user who legitimately has both
   * boards, and lets board B's media be copied into board A.
   */
  it("injects a signed scope context bound to the board and the request", async () => {
    const scopeContext = createScopeContext({
      key: Buffer.alloc(32, 4),
      audience: "penpot-test",
      ttlMs: 10_000,
    });
    const d = deps({ scopeContext, profileFor: async () => "profile-1" });
    await handleProxyRequest(d, request());
    const sent = d.forward.mock.calls[0]?.[0] as { headers: Record<string, string> };
    const verified = scopeContext.verify(sent.headers[SCOPE_CONTEXT_HEADER]!);
    expect(verified).toMatchObject({
      profileId: "profile-1",
      root: ROOT,
      targetFileId: ROOT,
      method: "get-file",
    });
  });

  it("never lets a client-supplied scope context reach upstream", async () => {
    const scopeContext = createScopeContext({
      key: Buffer.alloc(32, 4),
      audience: "penpot-test",
      ttlMs: 10_000,
    });
    const d = deps({ scopeContext, profileFor: async () => "profile-1" });
    await handleProxyRequest(d, request({ headers: { [SCOPE_CONTEXT_HEADER]: "forged.context" } }));
    const sent = d.forward.mock.calls[0]?.[0] as { headers: Record<string, string> };
    expect(sent.headers[SCOPE_CONTEXT_HEADER]).not.toBe("forged.context");
    expect(() => scopeContext.verify(sent.headers[SCOPE_CONTEXT_HEADER]!)).not.toThrow();
  });

  it("strips an upstream Set-Cookie and auth header from the response", async () => {
    const response = await handleProxyRequest(deps(), request());
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["authorization"]).toBeUndefined();
    expect(response.headers["content-type"]).toBe("application/transit+json");
  });
});
