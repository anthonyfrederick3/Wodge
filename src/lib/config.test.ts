import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import {
  DEFAULT_CONFIG,
  configFallback,
  isValidForgeOrigin,
  loadRuntimeConfig,
  parseRuntimeConfig,
  resolveForgeOrigin,
  resolveWorkspaceOrigin,
} from "./config";

describe("DEFAULT_CONFIG", () => {
  it("ships commercial-friendly defaults", () => {
    expect(DEFAULT_CONFIG.homeserver.pinned).toBe(false);
    // Local Synapse as the pre-filled starting URL — editable, not pinned.
    expect(DEFAULT_CONFIG.homeserver.defaultUrl).toBe("http://localhost:8008");
    expect(DEFAULT_CONFIG.branding.appName).toBe("AstroNote");
    expect(DEFAULT_CONFIG.features.allowPasswordLogin).toBe(true);
    expect(DEFAULT_CONFIG.features.allowSso).toBe(false);
  });

  it("offers sign-up in production only when config.json turns it on", () => {
    const raw = (features: object) => ({
      homeserver: { pinned: true, defaultUrl: "https://chat.agency.gov" },
      features: { allowPasswordLogin: true, allowSso: false, ...features },
    });
    expect(parseRuntimeConfig(raw({}), true).features.allowSignUp).toBe(false);
    expect(parseRuntimeConfig(raw({ allowSignUp: "yes" }), true).features.allowSignUp).toBe(false);
    expect(parseRuntimeConfig(raw({ allowSignUp: true }), true).features.allowSignUp).toBe(true);
    expect(parseRuntimeConfig(raw({ allowSignUp: false })).features.allowSignUp).toBe(false);
    expect(parseRuntimeConfig(raw({})).features.allowSignUp).toBe(true);
  });
});

describe("parseRuntimeConfig", () => {
  it("overrides only the fields present, keeping defaults for the rest", () => {
    const cfg = parseRuntimeConfig({
      homeserver: { pinned: true, defaultUrl: "https://chat.agency.gov" },
      features: { allowSso: true },
    });
    expect(cfg.homeserver).toEqual({ pinned: true, defaultUrl: "https://chat.agency.gov" });
    expect(cfg.features.allowSso).toBe(true);
    // Untouched fields fall back to defaults.
    expect(cfg.features.allowPasswordLogin).toBe(DEFAULT_CONFIG.features.allowPasswordLogin);
    expect(cfg.branding.appName).toBe(DEFAULT_CONFIG.branding.appName);
  });

  it("pins the homeserver when a URL is supplied", () => {
    const cfg = parseRuntimeConfig({
      homeserver: { pinned: true, defaultUrl: "https://hs.gov" },
      branding: { appName: "Agency Chat" },
    });
    expect(cfg.homeserver).toEqual({ pinned: true, defaultUrl: "https://hs.gov" });
    expect(cfg.branding.appName).toBe("Agency Chat");
  });

  it("ignores a pinned homeserver with no URL (the type's forbidden state)", () => {
    const cfg = parseRuntimeConfig({ homeserver: { pinned: true } });
    expect(cfg.homeserver).toEqual(DEFAULT_CONFIG.homeserver);
  });

  it("falls back to defaults for malformed fields (wrong types)", () => {
    const cfg = parseRuntimeConfig({
      homeserver: "nope",
      branding: { appName: 42 },
      features: { allowSso: "yes", allowPasswordLogin: null },
    });
    expect(cfg).toEqual(DEFAULT_CONFIG);
  });

  it("returns defaults for a non-object (null / string / number)", () => {
    expect(parseRuntimeConfig(null)).toEqual(DEFAULT_CONFIG);
    expect(parseRuntimeConfig("x")).toEqual(DEFAULT_CONFIG);
  });

  it("rejects a non-https, non-loopback homeserver URL (drops the pin → default)", () => {
    const cfg = parseRuntimeConfig({
      homeserver: { pinned: true, defaultUrl: "http://evil.example" },
    });
    expect(cfg.homeserver).toEqual(DEFAULT_CONFIG.homeserver);
  });

  it("rejects a javascript: homeserver URL (drops the URL)", () => {
    const cfg = parseRuntimeConfig({
      homeserver: { pinned: false, defaultUrl: "javascript:alert(1)" },
    });
    expect(cfg.homeserver).toEqual({ pinned: false });
  });

  it("accepts https and http-on-loopback URLs", () => {
    expect(
      parseRuntimeConfig({ homeserver: { pinned: true, defaultUrl: "https://hs.gov" } }).homeserver,
    ).toEqual({ pinned: true, defaultUrl: "https://hs.gov" });
    expect(
      parseRuntimeConfig({ homeserver: { pinned: false, defaultUrl: "http://localhost:8008" } })
        .homeserver,
    ).toEqual({ pinned: false, defaultUrl: "http://localhost:8008" });
  });
});

describe("parseRuntimeConfig — strict (production) mode", () => {
  const validHs = { pinned: true, defaultUrl: "https://hs.gov" };
  const validFeatures = { allowPasswordLogin: false, allowSso: true };

  it("throws on a missing or invalid homeserver (no silent localhost fallback)", () => {
    expect(() => parseRuntimeConfig({ features: validFeatures }, true)).toThrow(/homeserver/i);
    expect(() =>
      parseRuntimeConfig(
        {
          homeserver: { pinned: true, defaultUrl: "http://evil.example" },
          features: validFeatures,
        },
        true,
      ),
    ).toThrow(/homeserver/i);
  });

  it("throws on a weak homeserver shape (no URL, or a non-boolean pinned)", () => {
    // Empty editable server in prod.
    expect(() =>
      parseRuntimeConfig({ homeserver: { pinned: false }, features: validFeatures }, true),
    ).toThrow(/homeserver/i);
    // A typo'd `pinned` must not silently downgrade a locked deployment to editable.
    expect(() =>
      parseRuntimeConfig(
        { homeserver: { pinned: "yes", defaultUrl: "https://hs.gov" }, features: validFeatures },
        true,
      ),
    ).toThrow(/homeserver/i);
  });

  it("accepts an explicit unpinned homeserver with a valid URL", () => {
    const cfg = parseRuntimeConfig(
      { homeserver: { pinned: false, defaultUrl: "https://hs.gov" }, features: validFeatures },
      true,
    );
    expect(cfg.homeserver).toEqual({ pinned: false, defaultUrl: "https://hs.gov" });
  });

  it("throws on a missing or malformed auth flag (no silent password-on default)", () => {
    expect(() =>
      parseRuntimeConfig({ homeserver: validHs, features: { allowSso: true } }, true),
    ).toThrow(/allowPasswordLogin/);
    expect(() =>
      parseRuntimeConfig(
        { homeserver: validHs, features: { allowPasswordLogin: "yes", allowSso: true } },
        true,
      ),
    ).toThrow(/allowPasswordLogin/);
  });

  it("accepts a fully-valid strict config", () => {
    const cfg = parseRuntimeConfig({ homeserver: validHs, features: validFeatures }, true);
    expect(cfg.homeserver).toEqual(validHs);
    expect(cfg.features).toEqual({ ...validFeatures, allowSignUp: false });
  });
});

describe("parseRuntimeConfig — board thresholds", () => {
  const validHs = { pinned: true, defaultUrl: "https://hs.gov" };
  const validFeatures = { allowPasswordLogin: false, allowSso: true };
  const valid = { homeserver: validHs, features: validFeatures };

  it("defaults to the collaborative policy when no block is given", () => {
    // Every deployment ran this way before the block existed, and a room still
    // has to opt into boards, so absence must not fail a production boot.
    expect(parseRuntimeConfig(valid, true).boards).toEqual({
      editPowerLevel: 0,
      managerPowerLevel: 50,
    });
  });

  it("carries a read-mostly policy through", () => {
    expect(
      parseRuntimeConfig({ ...valid, boards: { editPowerLevel: 50, managerPowerLevel: 100 } }, true)
        .boards,
    ).toEqual({ editPowerLevel: 50, managerPowerLevel: 100 });
  });

  it("accepts thresholds the Matrix spec allows but a UI would not", () => {
    // Power levels are any integer. A parser that clamped to 0-100 would be
    // inventing a rule the protocol does not have.
    expect(
      parseRuntimeConfig({ ...valid, boards: { editPowerLevel: -1, managerPowerLevel: 1000 } })
        .boards,
    ).toEqual({ editPowerLevel: -1, managerPowerLevel: 1000 });
  });

  it("throws in strict mode when the block is present but not an object", () => {
    // Each of these is something an operator TYPED. Treating them as "no block
    // given" is how a deployment that meant to restrict editing boots with it
    // open at PL 0.
    for (const boards of [null, "restricted", 50, true, [], ["editPowerLevel", 50]]) {
      // The message names the BLOCK, not a field inside it. An array would
      // otherwise fail one key at a time and send an operator hunting for a
      // missing `editPowerLevel` in something that was never an object.
      expect(() => parseRuntimeConfig({ ...valid, boards }, true)).toThrow(
        /'boards' must be an object/,
      );
    }
  });

  it("still defaults in lenient mode for a malformed block", () => {
    expect(parseRuntimeConfig({ boards: null }).boards).toEqual(DEFAULT_CONFIG.boards);
    expect(parseRuntimeConfig({ boards: "restricted" }).boards).toEqual(DEFAULT_CONFIG.boards);
    expect(parseRuntimeConfig({ boards: [] }).boards).toEqual(DEFAULT_CONFIG.boards);
  });

  it("distinguishes an absent block from an explicit null", () => {
    // The whole point of the split: one is a documented default, the other is
    // a typo that must not resolve to "collaborative" in production.
    expect(parseRuntimeConfig(valid, true).boards).toEqual(DEFAULT_CONFIG.boards);
    expect(() => parseRuntimeConfig({ ...valid, boards: null }, true)).toThrow(/boards/);
  });

  it("throws in strict mode on a half-written block", () => {
    // The dangerous typo: an operator meant to restrict editing, mistyped the
    // key, and would otherwise ship with editing open at PL 0.
    expect(() => parseRuntimeConfig({ ...valid, boards: { editPowerLevel: 50 } }, true)).toThrow(
      /boards\.managerPowerLevel/,
    );
    expect(() =>
      parseRuntimeConfig(
        { ...valid, boards: { editPowerlevel: 50, managerPowerLevel: 100 } },
        true,
      ),
    ).toThrow(/boards\.editPowerLevel/);
  });

  it("throws in strict mode on a non-integer threshold", () => {
    expect(() =>
      parseRuntimeConfig(
        { ...valid, boards: { editPowerLevel: "50", managerPowerLevel: 100 } },
        true,
      ),
    ).toThrow(/boards\.editPowerLevel/);
    expect(() =>
      parseRuntimeConfig(
        { ...valid, boards: { editPowerLevel: 1.5, managerPowerLevel: 100 } },
        true,
      ),
    ).toThrow(/boards\.editPowerLevel/);
  });

  it("falls back per key in lenient mode", () => {
    expect(parseRuntimeConfig({ boards: { editPowerLevel: 50 } }).boards).toEqual({
      editPowerLevel: 50,
      managerPowerLevel: 50,
    });
  });
});

describe("forgeOrigin (isolation-pinned)", () => {
  it("parses a valid bare origin; drops absent/malformed/non-bare values to null", () => {
    expect(parseRuntimeConfig({ forgeOrigin: "https://forge.agency.gov" }).forgeOrigin).toBe(
      "https://forge.agency.gov",
    );
    expect(parseRuntimeConfig({}).forgeOrigin).toBeNull();
    expect(parseRuntimeConfig({ forgeOrigin: 123 }).forgeOrigin).toBeNull();
    expect(parseRuntimeConfig({ forgeOrigin: "https://forge.gov/x" }).forgeOrigin).toBeNull();
    expect(parseRuntimeConfig({ forgeOrigin: "http://forge.example.com" }).forgeOrigin).toBeNull();
  });

  it("isValidForgeOrigin: bare http(s); https except on loopback; no path/creds/normalised junk", () => {
    expect(isValidForgeOrigin("https://forge.agency.gov")).toBe(true);
    expect(isValidForgeOrigin("http://forge.localhost:5174")).toBe(true);
    expect(isValidForgeOrigin("http://forge.localtest.me:8790")).toBe(true); // loopback dev domain
    expect(isValidForgeOrigin("http://forge.example.com")).toBe(false);
    expect(isValidForgeOrigin("https://u:p@forge.gov")).toBe(false);
    expect(isValidForgeOrigin("https://forge.gov/path")).toBe(false);
    expect(isValidForgeOrigin("https://forge.gov/%2e")).toBe(false);
    expect(isValidForgeOrigin("not a url")).toBe(false);
  });

  it("resolveForgeOrigin fails closed: null for app-equal OR invalid origins (use-time re-validation)", () => {
    // A same-origin forge would defeat isolation — treat as unconfigured.
    expect(
      resolveForgeOrigin({ ...DEFAULT_CONFIG, forgeOrigin: window.location.origin }),
    ).toBeNull();
    // Re-validated at use, even when the config wasn't produced by parseRuntimeConfig.
    expect(
      resolveForgeOrigin({ ...DEFAULT_CONFIG, forgeOrigin: "https://forge.gov/x" }),
    ).toBeNull();
    expect(
      resolveForgeOrigin({ ...DEFAULT_CONFIG, forgeOrigin: "http://forge.example.com" }),
    ).toBeNull();
    expect(resolveForgeOrigin({ ...DEFAULT_CONFIG, forgeOrigin: "https://forge.agency.gov" })).toBe(
      "https://forge.agency.gov",
    );
    expect(resolveForgeOrigin(DEFAULT_CONFIG)).toBeNull();
  });

  it("resolveForgeOrigin canonicalizes: an app-origin with a trailing slash is refused", () => {
    // A bare trailing slash passes isValidForgeOrigin but is not string-equal to
    // window.location.origin — canonicalizing must still catch it as app-equal.
    expect(
      resolveForgeOrigin({ ...DEFAULT_CONFIG, forgeOrigin: `${window.location.origin}/` }),
    ).toBeNull();
  });
});

describe("grouped addons block", () => {
  const grouped = {
    homeserver: { pinned: false, defaultUrl: "https://hs.example" },
    features: { allowPasswordLogin: true, allowSso: false },
    addons: {
      boards: { serviceUserId: "@jam:hs.example", editPowerLevel: 10, managerPowerLevel: 60 },
      design: { serviceUserId: "@design:hs.example" },
      forge: { origin: "https://forge.example" },
      workspace: { origin: "https://ws.example" },
    },
  };

  it("parses every tier from the addons block", () => {
    const c = parseRuntimeConfig(grouped);
    expect(c.boardServiceUserId).toBe("@jam:hs.example");
    expect(c.boards.editPowerLevel).toBe(10);
    expect(c.boards.managerPowerLevel).toBe(60);
    expect(c.designServiceUserId).toBe("@design:hs.example");
    expect(c.forgeOrigin).toBe("https://forge.example");
    expect(c.workspaceOrigin).toBe("https://ws.example");
  });

  it("an absent sub-block means that tier is off (no legacy fallback)", () => {
    // Supplying a legacy key alongside `addons` deliberately trips the deprecation
    // warn — silence the expected line rather than leak it to the test output.
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    const c = parseRuntimeConfig({
      ...grouped,
      addons: { forge: { origin: "https://forge.example" } },
      // A legacy flat key present alongside `addons` MUST be ignored.
      boardServiceUserId: "@jam:hs.example",
    });
    warn.mockRestore();
    expect(c.forgeOrigin).toBe("https://forge.example");
    expect(c.boardServiceUserId).toBeNull();
    expect(c.designServiceUserId).toBeNull();
    expect(c.workspaceOrigin).toBeNull();
  });

  it("still parses the legacy flat keys when addons is absent", () => {
    const c = parseRuntimeConfig({
      boardServiceUserId: "@jam:hs.example",
      designServiceUserId: "@design:hs.example",
      forgeOrigin: "https://forge.example",
    });
    expect(c.boardServiceUserId).toBe("@jam:hs.example");
    expect(c.designServiceUserId).toBe("@design:hs.example");
    expect(c.forgeOrigin).toBe("https://forge.example");
  });

  it("warns once when both an addons block and a legacy key are supplied", () => {
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    parseRuntimeConfig({ ...grouped, forgeOrigin: "https://legacy.example" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/legacy add-on keys/i);
    warn.mockRestore();
  });

  it("drops malformed addon wiring to off even in strict mode", () => {
    const c = parseRuntimeConfig(
      { ...grouped, addons: { design: { serviceUserId: "not-an-mxid" } } },
      true,
    );
    expect(c.designServiceUserId).toBeNull();
  });

  it("a present-but-shapeless boards policy still throws in strict mode", () => {
    expect(() =>
      parseRuntimeConfig(
        {
          ...grouped,
          addons: {
            boards: { serviceUserId: "@jam:hs.example", editPowerLevel: "x" },
          },
        },
        true,
      ),
    ).toThrow(/editPowerLevel/);
  });

  it("treats a malformed addons value as an empty block — every tier off, legacy ignored", () => {
    // A written-but-malformed `addons` is still authoritative: it must NOT fall back
    // to the legacy flat keys (which would silently re-enable a tier).
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    for (const bad of [null, "typo", 42]) {
      const c = parseRuntimeConfig({ addons: bad, forgeOrigin: "https://forge.example" });
      expect(c.forgeOrigin).toBeNull();
      expect(c.boardServiceUserId).toBeNull();
      expect(c.designServiceUserId).toBeNull();
      expect(c.workspaceOrigin).toBeNull();
    }
    warn.mockRestore();
  });

  it("throws in strict mode on a present-but-shapeless addons.boards policy", () => {
    for (const bad of [null, "policy"]) {
      expect(() => parseRuntimeConfig({ ...grouped, addons: { boards: bad } }, true)).toThrow(
        /boards/,
      );
    }
  });
});

describe("workspaceOrigin (reserved CryptPad tier, isolation-pinned)", () => {
  it("parses a valid bare origin; drops absent/malformed/non-bare values to null", () => {
    expect(
      parseRuntimeConfig({ workspaceOrigin: "https://workspace.agency.gov" }).workspaceOrigin,
    ).toBe("https://workspace.agency.gov");
    expect(parseRuntimeConfig({}).workspaceOrigin).toBeNull();
    expect(parseRuntimeConfig({ workspaceOrigin: 123 }).workspaceOrigin).toBeNull();
    expect(parseRuntimeConfig({ workspaceOrigin: "https://ws.gov/x" }).workspaceOrigin).toBeNull();
    expect(
      parseRuntimeConfig({ workspaceOrigin: "http://ws.example.com" }).workspaceOrigin,
    ).toBeNull();
  });

  it("defaults to null (workspace tier off)", () => {
    expect(DEFAULT_CONFIG.workspaceOrigin).toBeNull();
  });

  it("resolveWorkspaceOrigin fails closed: null for app-equal OR invalid origins", () => {
    // A same-origin workspace would defeat isolation — treat as unconfigured.
    expect(
      resolveWorkspaceOrigin({ ...DEFAULT_CONFIG, workspaceOrigin: window.location.origin }),
    ).toBeNull();
    expect(
      resolveWorkspaceOrigin({ ...DEFAULT_CONFIG, workspaceOrigin: "https://ws.gov/x" }),
    ).toBeNull();
    expect(
      resolveWorkspaceOrigin({
        ...DEFAULT_CONFIG,
        workspaceOrigin: "https://workspace.agency.gov",
      }),
    ).toBe("https://workspace.agency.gov");
    expect(resolveWorkspaceOrigin(DEFAULT_CONFIG)).toBeNull();
    // Canonicalizes, so an app-origin with a trailing slash is still refused.
    expect(
      resolveWorkspaceOrigin({ ...DEFAULT_CONFIG, workspaceOrigin: `${window.location.origin}/` }),
    ).toBeNull();
  });
});

describe("the shipped deployment example", () => {
  /** Both copyable examples: the file operators mount, and the README's fence. */
  const examples = (): string[] => {
    const readme = readFileSync("deploy/README.md", "utf8");
    const fence = /```json\n([\s\S]*?)```/.exec(readme);
    expect(fence).not.toBeNull();
    return [readFileSync("deploy/config.example.json", "utf8"), fence?.[1] ?? ""];
  };

  it("is valid strict JSON", () => {
    // `/config.json` is loaded with JSON.parse, and production FAILS CLOSED on
    // a parse error. A jsonc-style trailing comma in something we tell people
    // to copy would stop their deployment from booting.
    for (const example of examples()) {
      expect(() => JSON.parse(example) as unknown).not.toThrow();
    }
  });

  it("satisfies the production parser", () => {
    // Shipping an example that our own strict mode rejects would send an
    // operator debugging their homeserver instead of our documentation.
    for (const example of examples()) {
      expect(() => parseRuntimeConfig(JSON.parse(example) as unknown, true)).not.toThrow();
    }
  });

  it("documents every add-on tier (grouped addons shape)", () => {
    // The example is the operator's copyable reference; if a tier is missing they
    // can't discover how to turn it on. Every tier must parse to a live value.
    for (const example of examples()) {
      const c = parseRuntimeConfig(JSON.parse(example) as unknown, true);
      expect(c.boardServiceUserId).not.toBeNull();
      expect(c.designServiceUserId).not.toBeNull();
      expect(c.forgeOrigin).not.toBeNull();
      expect(c.workspaceOrigin).not.toBeNull();
    }
  });
});

describe("configFallback", () => {
  it("returns compiled defaults in dev (no deploy-time config.json)", () => {
    expect(configFallback(false, "HTTP 404")).toEqual(DEFAULT_CONFIG);
  });

  it("fails closed (throws) in prod rather than reverting to insecure defaults", () => {
    expect(() => configFallback(true, "HTTP 404")).toThrow(/production deployment must serve/i);
  });
});

describe("loadRuntimeConfig", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches and applies /config.json when present", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ branding: { appName: "Agency Chat" } }), { status: 200 }),
    );
    const cfg = await loadRuntimeConfig();
    expect(cfg.branding.appName).toBe("Agency Chat");
  });

  it("falls back to defaults when /config.json is absent (404)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 404 }));
    expect(await loadRuntimeConfig()).toEqual(DEFAULT_CONFIG);
  });

  it("falls back to defaults on a network error", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    expect(await loadRuntimeConfig()).toEqual(DEFAULT_CONFIG);
  });

  it("falls back to defaults when the SPA shell (non-JSON) is served instead", async () => {
    // A missing config.json that falls through to index.html → HTML, not JSON.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<!doctype html><title>app</title>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );
    expect(await loadRuntimeConfig()).toEqual(DEFAULT_CONFIG);
  });
});

describe("boardServiceUserId", () => {
  it("keeps a well-formed Matrix user id, including historical shapes", () => {
    // A valid id silently dropped is a correctly configured deployment whose
    // sweeps never conclude and nobody knows why — so the good list pins the
    // shapes over-strictness rejects first: ports (dev Synapse), IPv6 literals,
    // and the historical localparts Matrix still accepts (uppercase,
    // percent-encoded, unicode).
    for (const good of [
      "@jam-sync:agency.gov",
      "@jam-sync:localhost",
      "@jam-sync:localhost:8008",
      "@jam-sync:[::1]:8008",
      "@Jam-Sync:agency.gov",
      "@a%b[irc]:agency.gov",
      "@\u03c4:agency.gov",
      // Only NUL is historically forbidden; other C0 characters are legal, and
      // a wider exclusion is the over-strictness this list exists to catch.
      "@jam\u0001sync:agency.gov",
    ]) {
      expect(parseRuntimeConfig({ boardServiceUserId: good }).boardServiceUserId).toBe(good);
    }
  });

  it("drops what no homeserver would accept, rather than keeping or crashing", () => {
    // Kept, a shapeless id drives membership and invite calls that can never
    // succeed — enabling silently never provisions and the recovery action
    // cannot recover. Crashed, a typo takes a deployment down over a feature
    // the room has not opted into. The server half is where every observed
    // garbage shape lived; NUL is forbidden even in historical localparts.
    for (const bad of [
      "",
      "   ",
      "jam-sync",
      "@jam-sync",
      "@ spaced:server",
      "@jam::",
      "@jam:server/path",
      "@jam\u0000sync:agency.gov",
      7,
      null,
    ]) {
      expect(parseRuntimeConfig({ boardServiceUserId: bad }).boardServiceUserId).toBeNull();
    }
  });
});
