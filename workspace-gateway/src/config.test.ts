import { describe, it, expect } from "vitest";
import { parseConfig } from "./config.js";

const k = Buffer.alloc(32, 1).toString("base64");
const full: Record<string, string> = {
  CHAT_WORKSPACE_DATABASE_URL: "postgres://x",
  CHAT_WORKSPACE_AT_REST_KEY: k,
  CHAT_WORKSPACE_TICKET_KEY: k,
  CHAT_WORKSPACE_HOMESERVER: "http://hs",
  CHAT_WORKSPACE_SERVICE_TOKEN: "svc",
  CHAT_WORKSPACE_IDENTITY_LINK_URL: "http://il",
  CHAT_WORKSPACE_IDENTITY_LINK_KEY: k,
  CHAT_WORKSPACE_KEYCLOAK_URL: "http://kc",
  CHAT_WORKSPACE_KEYCLOAK_REALM: "chat-dev",
  CHAT_WORKSPACE_KEYCLOAK_CLIENT_ID: "wg",
  CHAT_WORKSPACE_KEYCLOAK_CLIENT_SECRET: "s",
  CHAT_WORKSPACE_APP_ORIGIN: "https://app.test",
};

describe("parseConfig", () => {
  it("parses a complete environment", () => {
    const c = parseConfig(full);
    expect(c.port).toBe(8792);
    expect(c.atRestKey.length).toBe(32);
  });

  it("defaults link sharing OFF — an AO may forbid it entirely", () => {
    expect(parseConfig(full).linkSharingEnabled).toBe(false);
    expect(parseConfig({ ...full, CHAT_WORKSPACE_LINK_SHARING: "true" }).linkSharingEnabled).toBe(
      true,
    );
  });

  for (const key of Object.keys(full)) {
    it(`refuses to start without ${key}`, () => {
      const partial = { ...full };
      delete partial[key];
      expect(() => parseConfig(partial)).toThrow();
    });
  }

  it("rejects an at-rest key shorter than 32 bytes", () => {
    expect(() =>
      parseConfig({ ...full, CHAT_WORKSPACE_AT_REST_KEY: Buffer.alloc(16).toString("base64") }),
    ).toThrow(/32 bytes/);
  });
});
