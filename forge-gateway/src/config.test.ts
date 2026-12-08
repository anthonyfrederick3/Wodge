import { parseConfig } from "./config.js";

const KEY = Buffer.alloc(32, 3).toString("base64");
const base = {
  FORGE_UPSTREAM_ORIGIN: "http://forgejo:3000",
  HOMESERVER_URL: "http://localhost:8008",
  FORGE_TICKET_KEY: KEY,
};

describe("parseConfig", () => {
  it("reads the required config and applies defaults", () => {
    const c = parseConfig({ ...base });
    expect(c.upstreamOrigin).toBe("http://forgejo:3000");
    expect(c.homeserver).toBe("http://localhost:8008");
    expect(c.port).toBe(8790);
    expect(c.ticketTtlMs).toBe(300_000);
    expect(c.webauthHeader).toBe("X-WEBAUTH-USER");
    expect(c.cookieName).toBe("forge_ticket");
    expect(c.ticketKey.length).toBe(32);
    expect(c.adminToken).toBeUndefined();
  });

  it("throws when a required var is missing", () => {
    expect(() => parseConfig({ HOMESERVER_URL: "h", FORGE_TICKET_KEY: KEY })).toThrow(
      /FORGE_UPSTREAM_ORIGIN/,
    );
    expect(() => parseConfig({ FORGE_UPSTREAM_ORIGIN: "http://x", FORGE_TICKET_KEY: KEY })).toThrow(
      /HOMESERVER_URL/,
    );
    expect(() => parseConfig({ FORGE_UPSTREAM_ORIGIN: "http://x", HOMESERVER_URL: "h" })).toThrow(
      /FORGE_TICKET_KEY/,
    );
  });

  it("rejects a ticket key under 32 bytes", () => {
    expect(() =>
      parseConfig({ ...base, FORGE_TICKET_KEY: Buffer.alloc(16).toString("base64") }),
    ).toThrow(/at least 32 bytes/);
  });

  it("rejects a non-http upstream origin", () => {
    expect(() => parseConfig({ ...base, FORGE_UPSTREAM_ORIGIN: "ftp://x" })).toThrow(/http/);
  });

  it("rejects malformed or out-of-range ports", () => {
    expect(parseConfig({ ...base, PORT: "9001" }).port).toBe(9001);
    expect(() => parseConfig({ ...base, PORT: "abc" })).toThrow(/integer/);
    expect(() => parseConfig({ ...base, PORT: "70000" })).toThrow(/between 1 and 65535/);
  });

  it("enables admin provisioning only when a non-empty token is set", () => {
    expect(parseConfig({ ...base, FORGE_ADMIN_TOKEN: "tok" }).adminToken).toBe("tok");
    expect(parseConfig({ ...base, FORGE_ADMIN_TOKEN: "" }).adminToken).toBeUndefined();
  });
});
