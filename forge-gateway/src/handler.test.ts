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

const APP_ORIGIN = "http://app.localhost:5173";
const FORGE_ORIGIN = "http://forge.localhost:5174";

describe("handleSession", () => {
  const base = (over: Partial<SessionDeps> = {}): SessionDeps => ({
    verifyMatrixToken: () => Promise.resolve("@alice:hs"),
    identities: okIdentities(),
    tickets: okTickets(),
    cookieName: "forge_ticket",
    cookieSecure: false,
    ttlMs: 300_000,
    appOrigin: APP_ORIGIN,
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

  it("attaches pinned-origin CORS headers to the mint (exact origin, credentials, Vary)", async () => {
    const res = await handleSession(base(), { matrixToken: "x" });
    expect(res.headers?.["access-control-allow-origin"]).toBe(APP_ORIGIN);
    expect(res.headers?.["access-control-allow-origin"]).not.toBe("*");
    expect(res.headers?.["access-control-allow-credentials"]).toBe("true");
    expect(res.headers?.["vary"]).toBe("Origin");
  });

  it("still attaches CORS on an unauthorized mint so the browser can read the 401", async () => {
    const res = await handleSession(base(), { matrixToken: undefined });
    expect(res.status).toBe(401);
    expect(res.headers?.["access-control-allow-origin"]).toBe(APP_ORIGIN);
  });

  // --- Forge ACCESS GATE (audit S-01) ---------------------------------------
  describe("forge access gate", () => {
    it("admits a member — mints a ticket when checkForgeAccess resolves true", async () => {
      const checkForgeAccess = vi.fn().mockResolvedValue(true);
      const res = await handleSession(base({ checkForgeAccess }), { matrixToken: "x" });
      expect(res.status).toBe(200);
      expect(res.setCookie).toContain("forge_ticket=TKT");
      // Checked with the user's OWN token and verified identity.
      expect(checkForgeAccess).toHaveBeenCalledWith("x", "@alice:hs");
    });

    it("403s a non-member — no ticket when checkForgeAccess resolves false", async () => {
      const checkForgeAccess = vi.fn().mockResolvedValue(false);
      const res = await handleSession(base({ checkForgeAccess }), { matrixToken: "x" });
      expect(res.status).toBe(403);
      expect(res.setCookie).toBeUndefined();
      // The 403 still carries CORS so the framed app can read the reason.
      expect(res.headers?.["access-control-allow-origin"]).toBe(APP_ORIGIN);
    });

    it("admits everyone when the gate is UNSET — global behaviour preserved exactly", async () => {
      const res = await handleSession(base(), { matrixToken: "x" });
      expect(res.status).toBe(200);
      expect(res.setCookie).toContain("forge_ticket=TKT");
    });

    it("503s (not 403) when the membership check could not be answered", async () => {
      const checkForgeAccess = vi.fn().mockRejectedValue(new Error("homeserver down"));
      const res = await handleSession(base({ checkForgeAccess }), { matrixToken: "x" });
      expect(res.status).toBe(503);
      expect(res.setCookie).toBeUndefined();
    });

    it("does not run the gate when the Matrix token is invalid (401 first)", async () => {
      const checkForgeAccess = vi.fn().mockResolvedValue(true);
      const deps = base({
        checkForgeAccess,
        verifyMatrixToken: () => Promise.reject(withCode("invalid-token")),
      });
      const res = await handleSession(deps, { matrixToken: "x" });
      expect(res.status).toBe(401);
      expect(checkForgeAccess).not.toHaveBeenCalled();
    });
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
    appOrigin: APP_ORIGIN,
    forgeOrigin: FORGE_ORIGIN,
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

  it("re-frames every response: drops upstream X-Frame-Options, sets CSP frame-ancestors <app>", async () => {
    const forward: NonNullable<ForgeProxyDeps["forward"]> = () =>
      Promise.resolve({
        status: 200,
        headers: {
          "x-frame-options": "SAMEORIGIN",
          "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
        },
        body: Buffer.from("ok"),
      });
    const res = await handleForge(base({ forward }), {
      method: "GET",
      path: "/forge/",
      headers: {},
      ticket: "good",
    });
    const csp = res.headers["content-security-policy"];
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(csp).toContain(`frame-ancestors ${APP_ORIGIN}`);
    expect(csp).not.toContain("frame-ancestors 'none'"); // upstream frame-ancestors dropped
    expect(csp).toContain("default-src 'self'"); // rest of Forgejo's policy kept
  });

  it("frames even a gateway error response (401 with no ticket carries frame-ancestors)", async () => {
    const res = await handleForge(base(), {
      method: "GET",
      path: "/forge/",
      headers: {},
      ticket: undefined,
    });
    expect(res.status).toBe(401);
    expect(res.headers["content-security-policy"]).toContain(`frame-ancestors ${APP_ORIGIN}`);
  });

  it("403s a request whose Origin is neither pinned origin (a sibling can't drive the proxy)", async () => {
    const res = await handleForge(base(), {
      method: "POST",
      path: "/forge/",
      headers: { origin: "http://evil.localhost:5173" },
      ticket: "good",
    });
    expect(res.status).toBe(403);
  });

  it("allows the app and forge origins as request Origin", async () => {
    for (const origin of [APP_ORIGIN, FORGE_ORIGIN]) {
      const { forward } = capturing();
      const res = await handleForge(base({ forward }), {
        method: "GET",
        path: "/forge/",
        headers: { origin },
        ticket: "good",
      });
      expect(res.status).toBe(200);
    }
  });
});
