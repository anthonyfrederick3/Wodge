import { parseConfig } from "./config.js";

const KEY = Buffer.alloc(32, 3).toString("base64");
const base = {
  FORGE_UPSTREAM_ORIGIN: "http://forgejo:3000",
  HOMESERVER_URL: "http://localhost:8008",
  FORGE_TICKET_KEY: KEY,
  FORGE_APP_ORIGIN: "http://app.localhost:5173",
  FORGE_ORIGIN: "http://forge.localhost:5174",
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
    // The forge access gate is OFF by default (global view preserved).
    expect(c.accessRoom).toBeUndefined();
  });

  it("reads the optional forge access room, treating empty as unset", () => {
    expect(parseConfig({ ...base, FORGE_ACCESS_ROOM: "!ops:hs" }).accessRoom).toBe("!ops:hs");
    expect(parseConfig({ ...base, FORGE_ACCESS_ROOM: "" }).accessRoom).toBeUndefined();
    expect(parseConfig({ ...base }).accessRoom).toBeUndefined();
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

  it("parses and pins the app and forge origins", () => {
    const c = parseConfig({ ...base });
    expect(c.appOrigin).toBe("http://app.localhost:5173");
    expect(c.forgeOrigin).toBe("http://forge.localhost:5174");
  });

  it("rejects missing, non-http, non-bare, or equal origins", () => {
    expect(() => parseConfig({ ...base, FORGE_APP_ORIGIN: "" })).toThrow(/FORGE_APP_ORIGIN/);
    expect(() => parseConfig({ ...base, FORGE_ORIGIN: "ftp://x" })).toThrow(/http/);
    expect(() => parseConfig({ ...base, FORGE_ORIGIN: "http://forge.localhost:5174/x" })).toThrow(
      /bare origin/,
    );
    // URL parsing would normalise these to a bare origin — must still be rejected.
    expect(() => parseConfig({ ...base, FORGE_ORIGIN: "http://forge.localhost:5174/%2e" })).toThrow(
      /bare origin/,
    );
    expect(() => parseConfig({ ...base, FORGE_ORIGIN: "http://forge.localhost:5174?" })).toThrow(
      /bare origin/,
    );
    expect(() => parseConfig({ ...base, FORGE_ORIGIN: "http://app.localhost:5173" })).toThrow(
      /must differ/,
    );
  });

  it("requires https origins in production", () => {
    expect(() =>
      parseConfig({ ...base, NODE_ENV: "production", FORGE_APP_ORIGIN: "http://app.example" }),
    ).toThrow(/https in production/);
  });
});
