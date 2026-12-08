# Modular Add-on Registry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Unify the four optional add-on tiers (Boards, Design, Forge, Workspace) behind one config-derived registry so a deployment turns each on/off cleanly, and reserve the Workspace slot for the later CryptPad tier.

**Architecture:** A grouped `addons` config block (with legacy flat-field back-compat) parses into the existing flat `RuntimeConfig`; a new `addonRegistry(config)` derives a typed `{ boards, design, forge, workspace }` state (`enabled = wiring present`); `useAddon(id)` is the single way every surface reads a tier. Room-surface tiers (boards/design) hide their UI when off; activity-hub tiers (forge/workspace) show a uniform placeholder.

**Tech Stack:** TypeScript, React 19, vitest (globals, jsdom), `@testing-library/react`, matrix-js-sdk config context.

## Global Constraints

- **Enabled = wiring present.** No separate `enabled` boolean anywhere. A tier is on iff its wiring (`serviceUserId` for boards/design, `origin` for forge/workspace) is configured.
- **Fail closed, unchanged.** `parseRuntimeConfig` strict throws stay scoped to `homeserver` + auth flags; malformed add-on wiring drops that tier to **off**, never a boot failure. A **present** boards power-level block that is shapeless still throws in strict mode.
- **Legacy config still boots.** When the `addons` block is absent, the legacy flat keys (`boardServiceUserId`, `designServiceUserId`, `forgeOrigin`, `boards`) parse exactly as today. When `addons` is present it is the sole authority for every tier (absent sub-block = off; flat keys ignored).
- **No emoji glyphs** in product UI — SVG icons from `src/components/primitives/icons.tsx` only.
- **Origin isolation.** `resolveForgeOrigin`/`resolveWorkspaceOrigin` refuse an origin equal to `window.location.origin`.
- **Commits:** conventional, short, no `Co-Authored-By` trailer.
- **Out of scope:** the CryptPad backend (gateway/embed/mint) — sub-project B. Workspace's _on_ rendering is a placeholder here.

## File Structure

- `src/lib/config.ts` (modify) — `workspaceOrigin` field, `resolveWorkspaceOrigin`, generalized `parseBareOrigin`, grouped `addons` parsing; **remove** `serviceAccountIds` (moves to `addons.ts`).
- `src/lib/config.test.ts` (modify) — parse tests for the above.
- `src/lib/addons.ts` (create) — registry types, `addonRegistry(config)`, relocated `serviceAccountIds(config)`.
- `src/lib/addons.test.ts` (create) — registry derivation + parity tests.
- `src/lib/use-addons.ts` (create) — `useAddonRegistry()`, `useAddon(id)`.
- `src/lib/use-addons.test.tsx` (create) — hook tests.
- `src/components/activity/ActivityHub.tsx` (modify) + `ActivityHub.test.tsx` (modify) — forge via registry, workspace placeholder tile.
- `src/components/rooms/RoomView.tsx` (modify) — read `useAddon`, pass wiring down.
- `src/board/ActivitiesPanel.tsx` (modify) — gate create affordances on enabled.
- `src/board/matrix-boards.ts` (modify) — filter catalogue by enabled kinds.
- `src/components/rooms/useServiceAccounts.ts` (modify) — import `serviceAccountIds` from `addons.ts`.
- `src/board/ceremonies/wiring.ts` (modify, if it imports `serviceAccountIds`) — import path only.
- `deploy/config.example.json`, `public/config.json`, `deploy/README.md` (modify) — grouped-shape migration + uniform docs.

---

### Task 1: config — `workspaceOrigin` field + `resolveWorkspaceOrigin`

**Files:**

- Modify: `src/lib/config.ts`
- Test: `src/lib/config.test.ts`

**Interfaces:**

- Consumes: existing `isValidForgeOrigin`, `parseForgeOrigin`, `RuntimeConfig`, `DEFAULT_CONFIG`.
- Produces: `RuntimeConfig.workspaceOrigin: string | null`; `resolveWorkspaceOrigin(config: RuntimeConfig): string | null`; generalized `parseBareOrigin(raw: unknown): string | null` (the body of today's `parseForgeOrigin`, now shared by forge + workspace).

- [ ] **Step 1: Write failing tests** in `src/lib/config.test.ts`

```ts
describe("workspaceOrigin", () => {
  it("parses a valid https workspace origin", () => {
    const c = parseRuntimeConfig({ workspaceOrigin: "https://workspace.example" });
    expect(c.workspaceOrigin).toBe("https://workspace.example");
  });
  it("drops a malformed workspace origin to null", () => {
    expect(parseRuntimeConfig({ workspaceOrigin: "not a url" }).workspaceOrigin).toBeNull();
    expect(parseRuntimeConfig({ workspaceOrigin: "https://a/b?c" }).workspaceOrigin).toBeNull();
  });
  it("defaults workspaceOrigin to null", () => {
    expect(parseRuntimeConfig({}).workspaceOrigin).toBeNull();
  });
  it("resolveWorkspaceOrigin refuses an app-equal origin", () => {
    const spy = vi.spyOn(window, "location", "get").mockReturnValue({
      origin: "https://workspace.example",
    } as Location);
    const c = parseRuntimeConfig({ workspaceOrigin: "https://workspace.example" });
    expect(resolveWorkspaceOrigin(c)).toBeNull();
    spy.mockRestore();
  });
  it("resolveWorkspaceOrigin returns a valid cross-origin value", () => {
    const c = parseRuntimeConfig({ workspaceOrigin: "https://workspace.example" });
    expect(resolveWorkspaceOrigin(c)).toBe("https://workspace.example");
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm run test -- src/lib/config.test.ts`
Expected: FAIL — `workspaceOrigin` / `resolveWorkspaceOrigin` are not defined.

- [ ] **Step 3: Implement**

In `config.ts`: add `workspaceOrigin: string | null;` to `RuntimeConfig` (doc it as the reserved CryptPad Workspace origin, isolation-guarded at use), add `workspaceOrigin: null` to `DEFAULT_CONFIG`. Generalize the origin parser:

```ts
// Rename parseForgeOrigin's body to a shared bare-origin parser (identical
// grammar for forge + workspace); keep parseForgeOrigin as a thin caller if any
// external reference expects it, or update its one call site.
function parseBareOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const origin = raw.trim();
  return origin !== "" && isValidForgeOrigin(origin) ? new URL(origin).origin : null;
}
```

In `parseRuntimeConfig`, add `workspaceOrigin: parseBareOrigin(r.workspaceOrigin),` and change the forge line to `forgeOrigin: parseBareOrigin(r.forgeOrigin),`. Add the resolver mirroring `resolveForgeOrigin`:

```ts
/**
 * The Workspace (CryptPad) origin to actually use, or null. Mirrors
 * resolveForgeOrigin: re-validate at the use boundary AND refuse an origin equal
 * to the app's own — the Workspace embed (sub-project B) is cross-origin-isolated
 * exactly like the forge, so a same-origin value would defeat the isolation.
 */
export function resolveWorkspaceOrigin(config: RuntimeConfig): string | null {
  const origin = config.workspaceOrigin;
  if (origin === null) return null;
  if (!isValidForgeOrigin(origin)) return null;
  if (typeof window !== "undefined" && origin === window.location.origin) return null;
  return origin;
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `npm run test -- src/lib/config.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/config.ts src/lib/config.test.ts
git commit -m "feat(config): reserve workspaceOrigin + resolveWorkspaceOrigin"
```

---

### Task 2: config — grouped `addons` block with legacy back-compat

**Files:**

- Modify: `src/lib/config.ts`
- Test: `src/lib/config.test.ts`

**Interfaces:**

- Consumes: `parseBareOrigin`, `parseBoardServiceUserId`, `parseBoards`, `requireBool` (unchanged), `RuntimeConfig`.
- Produces: `parseRuntimeConfig` additionally accepts a grouped `addons` block; internal `RuntimeConfig` shape unchanged (flat fields).

- [ ] **Step 1: Write failing tests** in `src/lib/config.test.ts`

```ts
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
    const c = parseRuntimeConfig({
      ...grouped,
      addons: { forge: { origin: "https://forge.example" } },
      // legacy flat key present but MUST be ignored because addons is present:
      boardServiceUserId: "@jam:hs.example",
    });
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
          addons: { boards: { serviceUserId: "@jam:hs.example", editPowerLevel: "x" } },
        },
        true,
      ),
    ).toThrow(/editPowerLevel/);
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm run test -- src/lib/config.test.ts`
Expected: FAIL — the `addons` block is not read yet.

- [ ] **Step 3: Implement** in `parseRuntimeConfig`

Before building the return object, branch on `r.addons`:

```ts
const addons = asRecord(r.addons);
// When the grouped block is present it is the SOLE authority for every tier —
// an absent sub-block is OFF, and legacy flat keys are ignored. A deprecation
// note fires only if a deployment supplies both shapes.
const usingAddons = addons !== undefined;
if (usingAddons && hasAnyLegacyAddonKey(r)) {
  console.warn(
    "config.json: legacy add-on keys (boardServiceUserId/designServiceUserId/" +
      "forgeOrigin/boards) are ignored because an 'addons' block is present.",
  );
}
const boardsSrc = usingAddons ? asRecord(addons.boards) : undefined;
const designSrc = usingAddons ? asRecord(addons.design) : undefined;
const forgeSrc = usingAddons ? asRecord(addons.forge) : undefined;
const workspaceSrc = usingAddons ? asRecord(addons.workspace) : undefined;
```

Then source each field from the grouped block when `usingAddons`, else the legacy key:

```ts
boards: parseBoards(usingAddons ? (boardsSrc ?? undefined) : r.boards, strict),
boardServiceUserId: parseBoardServiceUserId(
  usingAddons ? boardsSrc?.serviceUserId : r.boardServiceUserId,
),
designServiceUserId: parseBoardServiceUserId(
  usingAddons ? designSrc?.serviceUserId : r.designServiceUserId,
),
forgeOrigin: parseBareOrigin(usingAddons ? forgeSrc?.origin : r.forgeOrigin),
workspaceOrigin: parseBareOrigin(usingAddons ? workspaceSrc?.origin : r.workspaceOrigin),
```

Note `parseBoards` already reads `editPowerLevel`/`managerPowerLevel` off the record it's given, so passing `boardsSrc` (which carries them alongside `serviceUserId`) works unchanged; `serviceUserId` is an extra key it ignores. Add the helper:

```ts
function hasAnyLegacyAddonKey(r: Record<string, unknown>): boolean {
  return (
    r.boardServiceUserId !== undefined ||
    r.designServiceUserId !== undefined ||
    r.forgeOrigin !== undefined ||
    r.boards !== undefined
  );
}
```

Guard: when `usingAddons` and `boardsSrc` is undefined (no boards sub-block), `parseBoards(undefined, strict)` returns the default policy (its documented "absent" path) — correct, since boards is off anyway.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run test -- src/lib/config.test.ts`
Expected: PASS (new + existing config tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/config.ts src/lib/config.test.ts
git commit -m "feat(config): parse the grouped addons block with legacy back-compat"
```

---

### Task 3: `addons.ts` — registry + relocated `serviceAccountIds`

**Files:**

- Create: `src/lib/addons.ts`
- Create: `src/lib/addons.test.ts`
- Modify: `src/lib/config.ts` (remove `serviceAccountIds`), `src/components/rooms/useServiceAccounts.ts` and any `serviceAccountIds` importer (import path → `../../lib/addons`).

**Interfaces:**

- Consumes: `type RuntimeConfig`, `resolveForgeOrigin`, `resolveWorkspaceOrigin` from `config.ts`.
- Produces: `AddonId`, `AddonSurface`, `BoardsWiring`, `DesignWiring`, `ForgeWiring`, `WorkspaceWiring`, `AddonState<W>`, `AddonRegistry`, `addonRegistry(config): AddonRegistry`, `serviceAccountIds(config): ReadonlySet<string>`.

- [ ] **Step 1: Write failing tests** in `src/lib/addons.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { addonRegistry, serviceAccountIds } from "./addons";
import { DEFAULT_CONFIG, parseRuntimeConfig, type RuntimeConfig } from "./config";

const cfg = (over: Partial<RuntimeConfig>): RuntimeConfig => ({ ...DEFAULT_CONFIG, ...over });

describe("addonRegistry", () => {
  it("boards enabled carries the service id + power levels", () => {
    const r = addonRegistry(
      cfg({ boardServiceUserId: "@jam:x", boards: { editPowerLevel: 5, managerPowerLevel: 55 } }),
    );
    expect(r.boards.enabled).toBe(true);
    if (r.boards.enabled) {
      expect(r.boards.wiring.serviceUserId).toBe("@jam:x");
      expect(r.boards.wiring.editPowerLevel).toBe(5);
      expect(r.boards.wiring.managerPowerLevel).toBe(55);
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
  });
  it("forge enabled when a cross-origin value resolves", () => {
    const r = addonRegistry(parseRuntimeConfig({ forgeOrigin: "https://forge.example" }));
    expect(r.forge.enabled).toBe(true);
    if (r.forge.enabled) expect(r.forge.wiring.origin).toBe("https://forge.example");
    expect(r.forge.surface).toBe("activity");
  });
  it("workspace off by default", () => {
    const r = addonRegistry(DEFAULT_CONFIG);
    expect(r.workspace.enabled).toBe(false);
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
      }),
    );
    expect([...ids].sort()).toEqual(["@design:x", "@jam:x"]);
  });
  it("is empty when both service tiers are off", () => {
    expect(serviceAccountIds(DEFAULT_CONFIG).size).toBe(0);
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm run test -- src/lib/addons.test.ts`
Expected: FAIL — `./addons` does not exist.

- [ ] **Step 3: Implement** `src/lib/addons.ts`

```ts
import type { RuntimeConfig } from "./config";
import { resolveForgeOrigin, resolveWorkspaceOrigin } from "./config";

export type AddonId = "boards" | "design" | "forge" | "workspace";
export type AddonSurface = "room" | "activity";

export interface BoardsWiring {
  serviceUserId: string;
  editPowerLevel: number;
  managerPowerLevel: number;
}
export interface DesignWiring {
  serviceUserId: string;
}
export interface ForgeWiring {
  origin: string;
}
export interface WorkspaceWiring {
  origin: string;
}

export type AddonState<W> =
  | { id: AddonId; label: string; surface: AddonSurface; enabled: true; wiring: W }
  | { id: AddonId; label: string; surface: AddonSurface; enabled: false; wiring: null };

export interface AddonRegistry {
  boards: AddonState<BoardsWiring>;
  design: AddonState<DesignWiring>;
  forge: AddonState<ForgeWiring>;
  workspace: AddonState<WorkspaceWiring>;
}

function state<W>(
  id: AddonId,
  label: string,
  surface: AddonSurface,
  wiring: W | null,
): AddonState<W> {
  return wiring === null
    ? { id, label, surface, enabled: false, wiring: null }
    : { id, label, surface, enabled: true, wiring };
}

/**
 * The single source of truth for which add-on tiers are on and their wiring.
 * `enabled` is derived purely from whether the wiring is configured — there is
 * no separate flag to drift. Forge/workspace fold in the app-origin isolation
 * check (via resolve*Origin), so this reads `window` transitively exactly as the
 * Activity hub already does; in a non-DOM context it degrades identically.
 */
export function addonRegistry(config: RuntimeConfig): AddonRegistry {
  const forgeOrigin = resolveForgeOrigin(config);
  const workspaceOrigin = resolveWorkspaceOrigin(config);
  return {
    boards: state<BoardsWiring>(
      "boards",
      "Boards",
      "room",
      config.boardServiceUserId === null
        ? null
        : {
            serviceUserId: config.boardServiceUserId,
            editPowerLevel: config.boards.editPowerLevel,
            managerPowerLevel: config.boards.managerPowerLevel,
          },
    ),
    design: state<DesignWiring>(
      "design",
      "Design",
      "room",
      config.designServiceUserId === null ? null : { serviceUserId: config.designServiceUserId },
    ),
    forge: state<ForgeWiring>(
      "forge",
      "Git",
      "activity",
      forgeOrigin === null ? null : { origin: forgeOrigin },
    ),
    workspace: state<WorkspaceWiring>(
      "workspace",
      "Workspace",
      "activity",
      workspaceOrigin === null ? null : { origin: workspaceOrigin },
    ),
  };
}

/**
 * The configured service-account MXIDs (jam relay + design gateway). Reads the
 * two ids directly — the exact rule the registry uses for those tiers' enabled —
 * so it stays pure and never triggers the forge/workspace window isolation check.
 * Relocated here from config.ts so the registry owns every tier's derivation.
 */
export function serviceAccountIds(config: RuntimeConfig): ReadonlySet<string> {
  const ids = new Set<string>();
  if (config.boardServiceUserId !== null) ids.add(config.boardServiceUserId);
  if (config.designServiceUserId !== null) ids.add(config.designServiceUserId);
  return ids;
}
```

Then **remove** `serviceAccountIds` from `config.ts`, and update importers to `from "../../lib/addons"` (or the correct relative path): `src/components/rooms/useServiceAccounts.ts:2`, and grep `serviceAccountIds` for any other (e.g. `src/board/ceremonies/wiring.ts`) and fix the path. The ceremony path builds its own two-id set from props, not via this function, per the map — only fix real importers.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run test -- src/lib/addons.test.ts src/lib/config.test.ts`
Expected: PASS. Also run `npm run typecheck` to catch any missed `serviceAccountIds` importer.

- [ ] **Step 5: Commit**

```bash
git add src/lib/addons.ts src/lib/addons.test.ts src/lib/config.ts src/components/rooms/useServiceAccounts.ts
git commit -m "feat(addons): add-on registry + relocate serviceAccountIds"
```

---

### Task 4: `use-addons.ts` — hooks

**Files:**

- Create: `src/lib/use-addons.ts`
- Create: `src/lib/use-addons.test.tsx`

**Interfaces:**

- Consumes: `useRuntimeConfig` (`config-context.ts`), `addonRegistry`, `AddonId`, `AddonRegistry` (`addons.ts`).
- Produces: `useAddonRegistry(): AddonRegistry`; `useAddon<K extends AddonId>(id: K): AddonRegistry[K]`.

- [ ] **Step 1: Write failing test** `src/lib/use-addons.test.tsx`

```tsx
import { describe, it, expect } from "vitest";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { ConfigProvider } from "./config-provider";
import { DEFAULT_CONFIG, parseRuntimeConfig } from "./config";
import { useAddon } from "./use-addons";

const wrap =
  (config = DEFAULT_CONFIG) =>
  ({ children }: { children: ReactNode }) => (
    <ConfigProvider config={config}>{children}</ConfigProvider>
  );

describe("useAddon", () => {
  it("returns the per-id state from config", () => {
    const { result } = renderHook(() => useAddon("forge"), {
      wrapper: wrap(parseRuntimeConfig({ forgeOrigin: "https://forge.example" })),
    });
    expect(result.current.enabled).toBe(true);
  });
  it("reports a tier off when unwired", () => {
    const { result } = renderHook(() => useAddon("workspace"), { wrapper: wrap() });
    expect(result.current.enabled).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm run test -- src/lib/use-addons.test.tsx`
Expected: FAIL — `./use-addons` does not exist.

- [ ] **Step 3: Implement** `src/lib/use-addons.ts`

```ts
import { useMemo } from "react";
import { useRuntimeConfig } from "./config-context";
import { addonRegistry, type AddonId, type AddonRegistry } from "./addons";

/** The whole registry for the active deployment, memoised on the config identity. */
export function useAddonRegistry(): AddonRegistry {
  const config = useRuntimeConfig();
  return useMemo(() => addonRegistry(config), [config]);
}

/** One tier's typed state — the single way a surface reads whether it is on. */
export function useAddon<K extends AddonId>(id: K): AddonRegistry[K] {
  return useAddonRegistry()[id];
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npm run test -- src/lib/use-addons.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/use-addons.ts src/lib/use-addons.test.tsx
git commit -m "feat(addons): useAddon / useAddonRegistry hooks"
```

---

### Task 5: ActivityHub — forge via registry + Workspace placeholder tile

**Files:**

- Modify: `src/components/activity/ActivityHub.tsx`
- Test: `src/components/activity/ActivityHub.test.tsx`

**Interfaces:**

- Consumes: `useAddon` (`../../lib/use-addons`), existing `useForgeSession`.
- Produces: no new exports; the hub renders activity-surface tiles from the registry.

- [ ] **Step 1: Write failing tests** in `ActivityHub.test.tsx` (extend existing)

```tsx
it("renders the forge embed path when forge is enabled", () => {
  render(<ActivityHub onBack={() => undefined} />, {
    wrapper: wrapperWithConfig(parseRuntimeConfig({ forgeOrigin: "https://forge.example" })),
  });
  // The connecting/embedded surface owns the "Git" nav label; the placeholder does not.
  expect(screen.getByText(/connecting to the forge/i)).toBeInTheDocument();
});
it("shows the forge not-connected placeholder when forge is off", () => {
  render(<ActivityHub onBack={() => undefined} />, { wrapper: wrapperWithConfig(DEFAULT_CONFIG) });
  expect(screen.getByText(/forgejo is not connected yet/i)).toBeInTheDocument();
});
it("shows a Workspace not-connected placeholder tile", () => {
  render(<ActivityHub onBack={() => undefined} />, { wrapper: wrapperWithConfig(DEFAULT_CONFIG) });
  expect(screen.getByRole("heading", { name: /workspace/i })).toBeInTheDocument();
});
```

(Use the file's existing render/wrapper helper; if none, wrap in `<ConfigProvider>` + a `QueryClientProvider` as the current test does.)

- [ ] **Step 2: Run to verify they fail**

Run: `npm run test -- src/components/activity/ActivityHub.test.tsx`
Expected: FAIL — no Workspace tile; forge still keyed off `resolveForgeOrigin` import.

- [ ] **Step 3: Implement**

Replace the direct helper import/read:

```ts
// remove: import { resolveForgeOrigin } from "../../lib/config";
import { useAddon } from "../../lib/use-addons";
// …
const forge = useAddon("forge");
const forgeOrigin = forge.enabled ? forge.wiring.origin : null;
const forgeSession = useForgeSession(forgeOrigin);
```

Keep the existing `GitSurface` block for `forgeOrigin !== null`. Replace the single-Git placeholder `else` branch with a registry-driven placeholder list that renders one tile per **off** activity tier (Git when forge off, Workspace whenever its origin is unset). Each tile keeps the current markup shape (an `aria-label`/heading + "not connected" copy, no emoji):

```tsx
) : (
  <div className="min-h-0 flex-1 overflow-y-auto p-4">
    <p className="max-w-prose text-sm text-fg-muted">
      Workspace activity and integrations live here. Each connects once its service is configured.
    </p>
    <div className="mt-4 space-y-4">
      <section aria-label="Git" className="rounded-lg border border-border p-4">
        <h2 className="text-sm font-semibold">Git</h2>
        <p className="mt-1 text-sm text-fg-muted">
          Forgejo is not connected yet — this is where repositories and activity will show.
        </p>
      </section>
      {!workspace.enabled && (
        <section aria-label="Workspace" className="rounded-lg border border-border p-4">
          <h2 className="text-sm font-semibold">Workspace</h2>
          <p className="mt-1 text-sm text-fg-muted">
            The collaborative workspace is not connected yet — documents and files will show here
            once it is configured.
          </p>
        </section>
      )}
    </div>
  </div>
)
```

Add `const workspace = useAddon("workspace");` near the forge read. When forge is enabled the hub embeds the forge (unchanged); the Workspace placeholder appears alongside the forge-off placeholder. (Sub-project B replaces the Workspace placeholder with the real embed when `workspace.enabled`.)

- [ ] **Step 4: Run to verify they pass**

Run: `npm run test -- src/components/activity/ActivityHub.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/activity/ActivityHub.tsx src/components/activity/ActivityHub.test.tsx
git commit -m "feat(activity): drive forge tile from the add-on registry + reserve Workspace tile"
```

---

### Task 6: Boards/Design surfaces gated on `enabled`

**Files:**

- Modify: `src/components/rooms/RoomView.tsx`, `src/board/ActivitiesPanel.tsx`, `src/board/matrix-boards.ts`
- Test: `src/board/ActivitiesPanel.test.tsx` (or the nearest existing panel test)

**Interfaces:**

- Consumes: `useAddon` in `RoomView`; `boardServiceUserId?` / `designServiceUserId?` host props in `ActivitiesPanel` (their presence already encodes `enabled`).
- Produces: create affordances + catalogue entries hidden for an off tier.

- [ ] **Step 1: Write failing tests** in the ActivitiesPanel test

```tsx
it("hides 'New jam board' when boards is off (no boardServiceUserId)", async () => {
  renderPanel({ /* host without boardServiceUserId */ designServiceUserId: "@design:x" });
  await openNewMenu();
  expect(screen.queryByRole("menuitem", { name: /new jam board/i })).toBeNull();
  expect(screen.getByRole("menuitem", { name: /new design board/i })).toBeInTheDocument();
});
it("hides 'New design board' when design is off (no designServiceUserId)", async () => {
  renderPanel({ boardServiceUserId: "@jam:x" /* no designServiceUserId */ });
  await openNewMenu();
  expect(screen.getByRole("menuitem", { name: /new jam board/i })).toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: /new design board/i })).toBeNull();
});
```

Use the panel test's existing render harness; `renderPanel` here stands for it. If the panel currently has no such harness, add a minimal one wrapping `<ActivitiesPanel>` with an in-memory layer + `ConfigProvider`, mirroring an existing board test.

- [ ] **Step 2: Run to verify they fail**

Run: `npm run test -- src/board/ActivitiesPanel.test.tsx`
Expected: FAIL — both menu items always render today.

- [ ] **Step 3: Implement**

In `ActivitiesPanel.tsx`, derive the tier flags from the already-threaded host props (their presence = enabled) and gate the two menu items:

```tsx
// Presence of a service id IS the tier's enabled state (registry semantics):
// no relay ⇒ boards off ⇒ no board UI; no design gateway ⇒ design off.
const boardsEnabled = boardServiceUserId !== undefined;
const designEnabled = designServiceUserId !== undefined;
```

Wrap the "New jam board" `<button>` (currently `ActivitiesPanel.tsx:799-811`) in `{boardsEnabled && ( … )}` and the "New design board" `<button>` (`:812-822`) in `{designEnabled && ( … )}`. If **both** are off, also suppress the surrounding "+ New" trigger when there is nothing to create besides retro — keep the trigger when `boardsEnabled || designEnabled || canStartRetro`.

In `matrix-boards.ts`, filter the catalogue read so a disabled tier's boards never list/open/manage (single chokepoint at `createMatrixBoardBindings` `listBoardEvents`, `:128-129`). Derive enabled kinds from the ids already in scope:

```ts
const boardsEnabled = boardServiceUserId !== undefined;
const designEnabled = designServiceUserId !== undefined;
listBoardEvents: async (roomId) =>
  (await layer.listBoardEvents(roomId)).filter((e) => {
    if (e.content.purpose !== undefined) return false;
    const kind = e.content.kind === "design" ? "design" : "jam";
    return kind === "design" ? designEnabled : boardsEnabled;
  }),
```

Verify the board-event content field name for kind at execution (`e.content.kind`); adjust to the actual DTO. This keeps rename/archive/`capabilitiesForBoard` consistent (they resolve through the same read → a disabled-kind board answers NotFound).

In `RoomView.tsx`, source the wiring from the registry instead of raw config (`:158-159`, `:606-611`):

```tsx
const boards = useAddon("boards");
const design = useAddon("design");
const boardPolicy = boards.enabled
  ? { editPowerLevel: boards.wiring.editPowerLevel, managerPowerLevel: boards.wiring.managerPowerLevel }
  : runtimeConfig.boards;
// …props to ActivitiesPanel…
capabilityConfig={boardPolicy}
{...(boards.enabled ? { boardServiceUserId: boards.wiring.serviceUserId } : {})}
{...(design.enabled ? { designServiceUserId: design.wiring.serviceUserId } : {})}
```

`useServiceAccounts()` is unchanged (Task 3 kept its shape). Keep `runtimeConfig` for any non-addon reads it still needs.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run test -- src/board/ActivitiesPanel.test.tsx src/components/rooms`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/rooms/RoomView.tsx src/board/ActivitiesPanel.tsx src/board/matrix-boards.ts src/board/ActivitiesPanel.test.tsx
git commit -m "feat(boards): gate board/design surfaces on the tier's enabled state"
```

---

### Task 7: Deploy docs + config migration

**Files:**

- Modify: `deploy/config.example.json`, `public/config.json`, `deploy/README.md`
- Test: `src/lib/config.test.ts` (asserts the example parses)

**Interfaces:**

- Consumes: `parseRuntimeConfig`.
- Produces: canonical grouped-shape examples + uniform tier docs.

- [ ] **Step 1: Write a failing test** that the shipped example parses to the intended tiers

```ts
import example from "../../deploy/config.example.json";
it("deploy/config.example.json parses with every tier documented", () => {
  const c = parseRuntimeConfig(example);
  expect(c.homeserver.pinned).toBe(true);
  expect(c.boardServiceUserId).not.toBeNull();
  expect(c.designServiceUserId).not.toBeNull();
  expect(c.forgeOrigin).not.toBeNull();
  expect(c.workspaceOrigin).not.toBeNull();
});
```

(Ensure `resolveJsonModule` is on in the test tsconfig; the repo already imports JSON elsewhere — if not, read+`JSON.parse` the file instead.)

- [ ] **Step 2: Run to verify it fails**

Run: `npm run test -- src/lib/config.test.ts`
Expected: FAIL — the current example has no `addons`/design/forge/workspace.

- [ ] **Step 3: Implement** — rewrite `deploy/config.example.json` to the grouped shape:

```json
{
  "homeserver": { "pinned": true, "defaultUrl": "https://REPLACE-WITH-YOUR-HOMESERVER" },
  "branding": { "appName": "Chat" },
  "features": { "allowPasswordLogin": true, "allowSso": false },
  "addons": {
    "boards": {
      "serviceUserId": "@jam-sync:REPLACE-WITH-YOUR-SERVER-NAME",
      "editPowerLevel": 0,
      "managerPowerLevel": 50
    },
    "design": { "serviceUserId": "@design-sync:REPLACE-WITH-YOUR-SERVER-NAME" },
    "forge": { "origin": "https://forge.REPLACE-WITH-YOUR-SERVER-NAME" },
    "workspace": { "origin": "https://workspace.REPLACE-WITH-YOUR-SERVER-NAME" }
  }
}
```

Migrate `public/config.json` (dev) to the grouped `addons` shape, preserving whatever tiers dev currently turns on (read the file first; keep the same effective values, just regrouped). In `deploy/README.md`, replace the scattered per-tier prose with one table: **Tier | `addons` key | Effect when set / unset**, and note the grouped block is canonical while the legacy flat keys remain accepted for back-compat.

- [ ] **Step 4: Run to verify it passes**

Run: `npm run test -- src/lib/config.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add deploy/config.example.json public/config.json deploy/README.md src/lib/config.test.ts
git commit -m "docs(deploy): grouped addons config shape + uniform tier docs"
```

---

### Task 8: Full local gate

**Files:** none (verification only).

- [ ] **Step 1: Run the whole gate**

```bash
npm run lint && npm run typecheck && npm run format:check && npm run test && npm run build
```

Expected: all green. If `format:check` flags files, run `npm run format` and commit. If lint flags an unused `runtimeConfig`/`resolveForgeOrigin` import left behind by the refactor, remove it.

- [ ] **Step 2: Targeted parity re-run**

```bash
npm run test -- src/components/rooms src/board src/lib
```

Expected: existing service-account / roster / member-count / board tests still green (registry sourcing didn't change their behavior).

- [ ] **Step 3: Commit any formatting/lint fixups**

```bash
git add -A && git commit -m "chore(addons): lint/format fixups for the registry refactor"
```

---

## Self-Review

**Spec coverage:** §2 decisions → Tasks 1–7 (registry, enabled=wiring, off-hides-surface, back-compat, reserve slot). §4 contract → Tasks 3–4. §5 config → Tasks 1–2, 7. §6 off-state → Tasks 5–6. §7 consumers → Tasks 5–6, 3. §8 tests → each task's tests + Task 8. §9 out-of-scope (CryptPad backend) → untouched. No gaps.

**Placeholder scan:** the only deferred detail is the board-event `kind` field name in Task 6 (flagged "verify at execution"), which is a lookup against the real DTO, not a hand-wave; every code step carries real code.

**Type consistency:** `AddonState<W>` discriminated union used identically in Tasks 3–6; `useAddon(id)` returns `AddonRegistry[K]` used in Tasks 5–6; `serviceAccountIds` signature unchanged across Task 3 relocation; `resolveWorkspaceOrigin` defined in Task 1, consumed in Task 3; `parseBareOrigin` defined Task 1, used Task 2.
