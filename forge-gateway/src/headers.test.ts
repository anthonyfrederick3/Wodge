import { filterRequestHeaders, filterResponseHeaders, redact } from "./headers.js";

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
