import { handleForge, handleSession, type ForgeProxyDeps, type SessionDeps } from "./handler.js";
import type { Identities } from "./identity.js";
import { ForgeTicketError, type Tickets } from "./ticket.js";

const okTickets = (userId = "@alice:hs"): Tickets => ({
  issue: () => ({ token: "TKT", expiresAt: 123 }),
  verify: () => ({ userId }),
});
const okIdentities = (username = "mx-alice"): Identities => ({
  forUser: () => Promise.resolve({ username }),
});
const withCode = (code: string): Error => Object.assign(new Error(code), { code });

describe("handleSession", () => {
  const base = (over: Partial<SessionDeps> = {}): SessionDeps => ({
    verifyMatrixToken: () => Promise.resolve("@alice:hs"),
    identities: okIdentities(),
    tickets: okTickets(),
    cookieName: "forge_ticket",
    cookieSecure: false,
    ttlMs: 300_000,
    ...over,
  });

  it("401s with no token", async () => {
    expect((await handleSession(base(), { matrixToken: undefined })).status).toBe(401);
  });

  it("401s on an invalid Matrix token", async () => {
    const deps = base({
      verifyMatrixToken: () => Promise.reject(withCode("invalid-token")),
    });
    expect((await handleSession(deps, { matrixToken: "x" })).status).toBe(401);
  });

  it("503s when the homeserver is unavailable (not the user's fault)", async () => {
    const deps = base({ verifyMatrixToken: () => Promise.reject(withCode("unavailable")) });
    expect((await handleSession(deps, { matrixToken: "x" })).status).toBe(503);
  });

  it("mints an HttpOnly ticket cookie scoped to /forge on success", async () => {
    const res = await handleSession(base(), { matrixToken: "x" });
    expect(res.status).toBe(200);
    expect(res.setCookie).toContain("forge_ticket=TKT");
    expect(res.setCookie).toContain("HttpOnly");
    expect(res.setCookie).toContain("Path=/forge");
    expect(res.setCookie).toContain("SameSite=Lax");
  });

  it("adds Secure only when configured", async () => {
    expect(
      (await handleSession(base({ cookieSecure: true }), { matrixToken: "x" })).setCookie,
    ).toContain("Secure");
    expect(
      (await handleSession(base({ cookieSecure: false }), { matrixToken: "x" })).setCookie,
    ).not.toContain("Secure");
  });
});

describe("handleForge", () => {
  const capturing = () => {
    const calls: { path: string; headers: Record<string, string> }[] = [];
    const forward: NonNullable<ForgeProxyDeps["forward"]> = (_origin, req) => {
      calls.push({ path: req.path, headers: req.headers });
      return Promise.resolve({ status: 200, headers: {}, body: Buffer.from("ok") });
    };
    return { forward, calls };
  };
  const base = (over: Partial<ForgeProxyDeps> = {}): ForgeProxyDeps => ({
    tickets: okTickets(),
    identities: okIdentities("mx-alice-abc"),
    upstreamOrigin: "http://forgejo:3000",
    webauthHeader: "X-WEBAUTH-USER",
    cookieName: "forge_ticket",
    ...over,
  });

  it("401s with no ticket", async () => {
    const res = await handleForge(base(), {
      method: "GET",
      path: "/forge/",
      headers: {},
      ticket: undefined,
    });
    expect(res.status).toBe(401);
  });

  it("401s on a bad ticket", async () => {
    const deps = base({
      tickets: {
        issue: () => ({ token: "", expiresAt: 0 }),
        verify: () => {
          throw new ForgeTicketError("nope");
        },
      },
    });
    const res = await handleForge(deps, {
      method: "GET",
      path: "/forge/",
      headers: {},
      ticket: "bad",
    });
    expect(res.status).toBe(401);
  });

  it("503s when the identity cannot be resolved", async () => {
    const deps = base({ identities: { forUser: () => Promise.reject(new Error("down")) } });
    const res = await handleForge(deps, {
      method: "GET",
      path: "/forge/",
      headers: {},
      ticket: "good",
    });
    expect(res.status).toBe(503);
  });

  it("injects the gateway's X-WEBAUTH-USER, strips a client-spoofed one, forwards unchanged", async () => {
    const { forward, calls } = capturing();
    const res = await handleForge(base({ forward }), {
      method: "GET",
      path: "/forge/issues",
      headers: { "x-webauth-user": "@mallory:hs", accept: "text/html" },
      ticket: "good",
    });
    expect(res.status).toBe(200);
    expect(calls[0]?.path).toBe("/issues");
    // The gateway's mapped username, NEVER the client's spoofed header.
    expect(calls[0]?.headers["x-webauth-user"]).toBe("mx-alice-abc");
    // The human display name (Matrix localpart) is asserted so Forgejo shows it.
    expect(calls[0]?.headers["x-webauth-fullname"]).toBe("alice");
    expect(calls[0]?.headers["accept"]).toBe("text/html");
    // Forgejo is asked for uncompressed bytes so the re-buffered response stays valid.
    expect(calls[0]?.headers["accept-encoding"]).toBe("identity");
  });
});
