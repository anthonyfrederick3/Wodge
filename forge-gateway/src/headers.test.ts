import {
  enforceFrameAncestors,
  filterRequestHeaders,
  filterResponseHeaders,
  redact,
} from "./headers.js";

describe("filterRequestHeaders", () => {
  it("strips authorization and EVERY x-webauth-* header (spoof/over-grant prevention)", () => {
    const out = filterRequestHeaders(
      {
        "x-webauth-user": "@mallory:hs",
        "x-webauth-email": "a@b.c",
        "x-webauth-groups": "admins",
        authorization: "Bearer x",
        accept: "text/html",
      },
      "forge_ticket",
    );
    expect(out["x-webauth-user"]).toBeUndefined();
    expect(out["x-webauth-email"]).toBeUndefined();
    expect(out["x-webauth-groups"]).toBeUndefined();
    expect(out["authorization"]).toBeUndefined();
    expect(out["accept"]).toBe("text/html");
  });

  it("drops the gateway's own cookie but keeps Forgejo's", () => {
    const out = filterRequestHeaders(
      { cookie: "forge_ticket=abc; i_like_gitea=xyz" },
      "forge_ticket",
    );
    expect(out["cookie"]).toBe("i_like_gitea=xyz");
  });

  it("removes the cookie header entirely when only the gateway cookie was present", () => {
    const out = filterRequestHeaders({ cookie: "forge_ticket=abc" }, "forge_ticket");
    expect(out["cookie"]).toBeUndefined();
  });

  it("strips hop-by-hop and host headers", () => {
    const out = filterRequestHeaders(
      { connection: "keep-alive", host: "x", "content-type": "application/json" },
      "forge_ticket",
    );
    expect(out["connection"]).toBeUndefined();
    expect(out["host"]).toBeUndefined();
    expect(out["content-type"]).toBe("application/json");
  });
});

describe("filterResponseHeaders", () => {
  it("passes Forgejo's set-cookie through; strips hop-by-hop + stale encoding/length", () => {
    const out = filterResponseHeaders({
      "set-cookie": ["i_like_gitea=1", "_csrf=2"],
      "transfer-encoding": "chunked",
      "content-encoding": "gzip",
      "content-length": "123",
      "content-type": "text/html",
    });
    expect(out["set-cookie"]).toEqual(["i_like_gitea=1", "_csrf=2"]);
    expect(out["transfer-encoding"]).toBeUndefined();
    // fetch already decoded the body + we re-buffer it, so these no longer apply.
    expect(out["content-encoding"]).toBeUndefined();
    expect(out["content-length"]).toBeUndefined();
    expect(out["content-type"]).toBe("text/html");
  });

  it("strips upstream Access-Control-* so the proxy is never a CORS-readable surface", () => {
    const out = filterResponseHeaders({
      "access-control-allow-origin": "https://evil.example",
      "access-control-allow-credentials": "true",
      "content-type": "text/html",
    });
    expect(out["access-control-allow-origin"]).toBeUndefined();
    expect(out["access-control-allow-credentials"]).toBeUndefined();
    expect(out["content-type"]).toBe("text/html");
  });
});

describe("enforceFrameAncestors", () => {
  const APP = "https://app.example";

  it("drops X-Frame-Options and sets our frame-ancestors when there is no upstream CSP", () => {
    const out = enforceFrameAncestors(
      { "x-frame-options": "SAMEORIGIN", "content-type": "text/html" },
      APP,
    );
    expect(out["x-frame-options"]).toBeUndefined();
    expect(out["content-security-policy"]).toBe(`frame-ancestors ${APP}`);
    expect(out["content-type"]).toBe("text/html");
  });

  it("keeps other directives but replaces frame-ancestors in a single upstream policy", () => {
    const out = enforceFrameAncestors(
      { "content-security-policy": "default-src 'self'; frame-ancestors 'none'" },
      APP,
    );
    expect(out["content-security-policy"]).toEqual([
      "default-src 'self'",
      `frame-ancestors ${APP}`,
    ]);
  });

  it("keeps MULTIPLE upstream CSP policies distinct (no flattening) and appends ours", () => {
    const out = enforceFrameAncestors(
      { "content-security-policy": ["default-src 'self'", "img-src *; frame-ancestors 'none'"] },
      APP,
    );
    expect(out["content-security-policy"]).toEqual([
      "default-src 'self'",
      "img-src *",
      `frame-ancestors ${APP}`,
    ]);
  });
});

describe("redact", () => {
  it("hides credential-bearing headers, leaves the rest", () => {
    const out = redact({
      authorization: "Bearer secret",
      cookie: "forge_ticket=abc",
      accept: "text/html",
    });
    expect(out["authorization"]).toBe("<redacted>");
    expect(out["cookie"]).toBe("<redacted>");
    expect(out["accept"]).toBe("text/html");
  });
});
