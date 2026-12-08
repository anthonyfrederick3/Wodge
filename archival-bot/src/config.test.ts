import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig, validateHomeserverUrl } from "./config.js";

const base = { ARCHIVAL_BOT_HOMESERVER: "https://chat.agency.gov" };

describe("validateHomeserverUrl", () => {
  it("accepts https and normalizes a trailing slash", () => {
    expect(validateHomeserverUrl("https://chat.agency.gov/")).toBe("https://chat.agency.gov");
  });

  it("allows http only for loopback hosts", () => {
    expect(validateHomeserverUrl("http://localhost:8008")).toBe("http://localhost:8008");
    expect(validateHomeserverUrl("http://127.0.0.1:8008")).toBe("http://127.0.0.1:8008");
  });

  it("rejects http for a non-loopback host (downgrade/MITM)", () => {
    expect(() => validateHomeserverUrl("http://chat.agency.gov")).toThrow(ConfigError);
  });

  it("rejects non-http(s) and garbage", () => {
    expect(() => validateHomeserverUrl("javascript:alert(1)")).toThrow(ConfigError);
    expect(() => validateHomeserverUrl("not a url")).toThrow(ConfigError);
  });
});

describe("parseConfig", () => {
  it("requires a homeserver", () => {
    expect(() => parseConfig({ ARCHIVAL_BOT_ACCESS_TOKEN: "t" })).toThrow(
      /ARCHIVAL_BOT_HOMESERVER/,
    );
  });

  it("takes an access token", () => {
    const c = parseConfig({ ...base, ARCHIVAL_BOT_ACCESS_TOKEN: "syt_abc" });
    expect(c.auth).toEqual({ kind: "token", accessToken: "syt_abc" });
  });

  it("falls back to username + password", () => {
    const c = parseConfig({
      ...base,
      ARCHIVAL_BOT_USERNAME: "archivist",
      ARCHIVAL_BOT_PASSWORD: "pw",
    });
    expect(c.auth).toEqual({ kind: "password", username: "archivist", password: "pw" });
  });

  it("prefers a token when both are present", () => {
    const c = parseConfig({
      ...base,
      ARCHIVAL_BOT_ACCESS_TOKEN: "syt_abc",
      ARCHIVAL_BOT_USERNAME: "archivist",
      ARCHIVAL_BOT_PASSWORD: "pw",
    });
    expect(c.auth.kind).toBe("token");
  });

  it("requires SOME auth", () => {
    expect(() => parseConfig({ ...base })).toThrow(/ACCESS_TOKEN.*USERNAME/s);
  });

  it("defaults storage, archive path, and auto-join", () => {
    const c = parseConfig({ ...base, ARCHIVAL_BOT_ACCESS_TOKEN: "t" });
    expect(c.storageDir).toBe("./data");
    expect(c.archivePath).toBe("data/archive.ndjson");
    expect(c.autoJoin).toBe(true);
    expect(c.roomAllowlist).toBeNull();
  });

  it("parses an explicit room allowlist (comma-separated), null when empty", () => {
    expect(
      parseConfig({ ...base, ARCHIVAL_BOT_ACCESS_TOKEN: "t", ARCHIVAL_BOT_ROOMS: "!a:x, !b:x" })
        .roomAllowlist,
    ).toEqual(["!a:x", "!b:x"]);
    expect(
      parseConfig({ ...base, ARCHIVAL_BOT_ACCESS_TOKEN: "t", ARCHIVAL_BOT_ROOMS: " , " })
        .roomAllowlist,
    ).toBeNull();
  });

  it("parses auto-join booleans and rejects garbage", () => {
    expect(
      parseConfig({ ...base, ARCHIVAL_BOT_ACCESS_TOKEN: "t", ARCHIVAL_BOT_AUTO_JOIN: "false" })
        .autoJoin,
    ).toBe(false);
    expect(() =>
      parseConfig({ ...base, ARCHIVAL_BOT_ACCESS_TOKEN: "t", ARCHIVAL_BOT_AUTO_JOIN: "maybe" }),
    ).toThrow(ConfigError);
  });
});
