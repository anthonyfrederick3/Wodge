import { describe, it, expect } from "vitest";
import { parseConfig } from "./config.js";

const full = {
  CHAT_IDENTITY_LINK_HOMESERVER: "http://hs",
  CHAT_IDENTITY_LINK_ADMIN_TOKEN: "tok",
  CHAT_IDENTITY_LINK_AUTH_PROVIDER: "oidc-keycloak",
  CHAT_IDENTITY_LINK_ISSUER: "http://idp/realms/chat-dev",
  CHAT_IDENTITY_LINK_CALLER_KEY: Buffer.alloc(32, 1).toString("base64"),
};

describe("parseConfig", () => {
  it("parses a complete environment", () => {
    const c = parseConfig(full);
    expect(c.authProvider).toBe("oidc-keycloak");
    expect(c.callerKey.length).toBe(32);
    expect(c.port).toBe(8791);
  });

  // Each of these would otherwise fail silently at request time.
  for (const key of Object.keys(full)) {
    it(`refuses to start without ${key}`, () => {
      const partial = { ...full } as Record<string, string>;
      delete partial[key];
      expect(() => parseConfig(partial)).toThrow(new RegExp(key));
    });
  }

  it("rejects a caller key shorter than 32 bytes", () => {
    expect(() =>
      parseConfig({ ...full, CHAT_IDENTITY_LINK_CALLER_KEY: Buffer.alloc(16).toString("base64") }),
    ).toThrow(/32 bytes/);
  });
});
