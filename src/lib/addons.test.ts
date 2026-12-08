import { describe, it, expect } from "vitest";
import { addonRegistry, serviceAccountIds } from "./addons";
import { DEFAULT_CONFIG, parseRuntimeConfig, type RuntimeConfig } from "./config";

const cfg = (over: Partial<RuntimeConfig>): RuntimeConfig => ({ ...DEFAULT_CONFIG, ...over });

describe("addonRegistry", () => {
  it("boards enabled carries the service id (thresholds stay on config.boards)", () => {
    const r = addonRegistry(
      cfg({ boardServiceUserId: "@jam:x", boards: { editPowerLevel: 5, managerPowerLevel: 55 } }),
    );
    expect(r.boards.enabled).toBe(true);
    if (r.boards.enabled) {
      expect(r.boards.wiring.serviceUserId).toBe("@jam:x");
      // The board power-level policy is NOT tier wiring — it is read from config.boards.
      expect(r.boards.wiring).not.toHaveProperty("editPowerLevel");
    }
    expect(r.boards.surface).toBe("room");
  });

  it("boards off has null wiring", () => {
    const r = addonRegistry(cfg({ boardServiceUserId: null }));
    expect(r.boards.enabled).toBe(false);
    expect(r.boards.wiring).toBeNull();
  });

  it("design enabled carries the service id", () => {
    const r = addonRegistry(cfg({ designServiceUserId: "@design:x" }));
    expect(r.design.enabled).toBe(true);
    if (r.design.enabled) expect(r.design.wiring.serviceUserId).toBe("@design:x");
    expect(r.design.surface).toBe("room");
  });

  it("forge enabled when a cross-origin value resolves", () => {
    const r = addonRegistry(parseRuntimeConfig({ forgeOrigin: "https://forge.example" }));
    expect(r.forge.enabled).toBe(true);
    if (r.forge.enabled) expect(r.forge.wiring.origin).toBe("https://forge.example");
    expect(r.forge.surface).toBe("activity");
  });

  it("forge off for an app-equal origin (isolation)", () => {
    const r = addonRegistry(cfg({ forgeOrigin: window.location.origin }));
    expect(r.forge.enabled).toBe(false);
  });

  it("workspace off by default, on for a cross-origin value", () => {
    expect(addonRegistry(DEFAULT_CONFIG).workspace.enabled).toBe(false);
    const r = addonRegistry(parseRuntimeConfig({ workspaceOrigin: "https://ws.example" }));
    expect(r.workspace.enabled).toBe(true);
    if (r.workspace.enabled) expect(r.workspace.wiring.origin).toBe("https://ws.example");
    // An ACTIVITY-hub tier: documents are user-owned objects in gateway custody,
    // so the tier's primary surface is one place showing the whole corpus. A room's
    // Activities panel lists the documents shared into it — a view of the same
    // corpus, not a second tier.
    expect(r.workspace.surface).toBe("activity");
  });
});

describe("serviceAccountIds", () => {
  it("collects the boards + design MXIDs, excludes forge/workspace", () => {
    const ids = serviceAccountIds(
      parseRuntimeConfig({
        boardServiceUserId: "@jam:x",
        designServiceUserId: "@design:x",
        forgeOrigin: "https://forge.example",
        workspaceOrigin: "https://ws.example",
      }),
    );
    expect([...ids].sort()).toEqual(["@design:x", "@jam:x"]);
  });

  it("is empty when both service tiers are off", () => {
    expect(serviceAccountIds(DEFAULT_CONFIG).size).toBe(0);
  });
});
