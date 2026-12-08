import { describe, it, expect } from "vitest";
import { normalizeUrl } from "./web-utils";

describe("normalizeUrl", () => {
  it("accepts https and defaults a bare host to https", () => {
    expect(normalizeUrl("https://chat.agency.gov")).toBe("https://chat.agency.gov/");
    expect(normalizeUrl("chat.agency.gov")).toBe("https://chat.agency.gov/");
  });

  it("accepts http on loopback (dev)", () => {
    expect(normalizeUrl("http://localhost:8008")).toBe("http://localhost:8008/");
  });

  it("rejects a cleartext non-loopback homeserver — TLS at the login boundary", () => {
    // An unpinned deployment must not steer login / the SSO window.open to a
    // cleartext (or attacker) homeserver.
    expect(() => normalizeUrl("http://evil.example")).toThrow(/https/i);
  });

  it("rejects an empty server URL", () => {
    expect(() => normalizeUrl("   ")).toThrow(/required/i);
  });
});
