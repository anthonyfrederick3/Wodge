# Modular Add-on Registry — Design

**Date:** 2026-08-16
**Status:** Approved to build (autonomous run; Codex is the review gate)
**Scope:** Sub-project **A** of "make the add-on tiers modular." Unifies the four
optional add-on tiers (Boards, Design, Forge, Workspace) behind one registry.
The real CryptPad **Workspace** backend is **sub-project B** and is out of scope
here — A only _reserves the slot_ so B drops in without re-touching consumers.

---

## 1. Problem

The app has four optional "add-on tiers." Today each is gated by its own ad-hoc
signal, read a different way in each place, with no single answer to "which tiers
are on":

| Tier                        | Today's gate                                                                 | How it's read                                                                                              | What "off" does today                                               |
| --------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| **Boards** (jam/Excalidraw) | `config.boardServiceUserId: string \| null` (+ `config.boards` power levels) | `useRuntimeConfig()` in `RoomView`, **prop-threaded** into `ActivitiesPanel` → `createMatrixBoardBindings` | Surface still shows; only the sync-relay invite plumbing is skipped |
| **Design** (Penpot)         | `config.designServiceUserId: string \| null`                                 | same prop-thread                                                                                           | Surface still shows; only the persist-invite is skipped             |
| **Forge** (Forgejo)         | `config.forgeOrigin` via `resolveForgeOrigin(config)`                        | helper **imported directly** in `ActivityHub`                                                              | Whole surface → "not connected" placeholder                         |
| **Workspace** (CryptPad)    | _does not exist_                                                             | —                                                                                                          | —                                                                   |

Consequences: adding the fourth tier means threading a new bespoke field through
every surface; `deploy/config.example.json` documents only `boardServiceUserId`
(an operator can't discover `designServiceUserId` / `forgeOrigin` without reading
source); and "off" means three different things across tiers.

`serviceAccountIds(config)` (`config.ts:299`) is the only existing unifier, and it
unifies just the two service-account MXIDs (boards + design) for roster math — it
knows nothing about forge, workspace, or "enabled".

## 2. Decisions (locked)

These were decided with the user before this spec (the switch model, the meaning
of "off", the sequencing) and are the fixed points the design builds on:

1. **Unified registry, `enabled = wiring present`.** One registry is the single
   source of truth for every tier's on/off state and wiring. A tier is **on iff
   its wiring is configured** — no separate `enabled` boolean to keep in sync.
2. **Off hides the surface**, per surface class (§6): a room-create tier that is
   off shows _none_ of its UI; an activity-hub tier that is off shows the uniform
   "not connected" placeholder (Forge's current behavior).
3. **Registry first, then CryptPad.** This sub-project (A) ships the registry and
   reserves the Workspace slot. Wiring a real CryptPad backend is sub-project B.
4. **Config keeps failing closed.** The meticulous fail-closed posture of
   `parseRuntimeConfig` is preserved exactly (§5). Add-on wiring that is malformed
   drops the tier to **off** (today's behavior), never a boot failure; the strict
   throws stay scoped to `homeserver` + the auth flags.

## 3. Architecture overview

```
config.json ──parse──► RuntimeConfig (flat internal model, + workspaceOrigin)
                              │
                              ▼
                    addonRegistry(config) ──► AddonRegistry
                              │                 { boards, design, forge, workspace }
                              ▼                  each: { id,label,surface,enabled,wiring }
        useAddonRegistry() / useAddon(id)  ◄── the ONE way every surface reads a tier
                              │
      ┌───────────────┬───────┴────────┬──────────────────┐
      ▼               ▼                ▼                  (workspace: reserved at
  RoomView/         RoomView/       ActivityHub           config/registry level;
  ActivitiesPanel   ActivitiesPanel  (forge tile)         no hub surface until B)
  (boards surface)  (design surface)
```

Two new modules, one changed module, and a handful of refactored consumers.

- **`src/lib/config.ts`** (changed): adds the `workspaceOrigin` field + its
  `resolveWorkspaceOrigin` isolation guard, teaches `parseRuntimeConfig` the
  grouped `addons` wire block (with legacy flat-field back-compat), and **moves**
  `serviceAccountIds` out to `addons.ts`. No `addons.ts` import here → no cycle.
- **`src/lib/addons.ts`** (new): the registry types + `addonRegistry(config)` +
  the relocated `serviceAccountIds(config)`. Imports only _types_ from `config.ts`
  plus the two runtime resolvers (`resolveForgeOrigin`, `resolveWorkspaceOrigin`).
- **`src/lib/use-addons.ts`** (new): `useAddonRegistry()` and `useAddon(id)` hooks
  over `useRuntimeConfig()`. Hooks-only file (satisfies `react-refresh`).

## 4. The registry contract

```ts
// src/lib/addons.ts
export type AddonId = "boards" | "design" | "forge" | "workspace";
export type AddonSurface = "room" | "activity";

export interface BoardsWiring {
  serviceUserId: string; // the jam-sync relay MXID
}
// The board edit/manage POWER LEVELS are NOT tier wiring: they are management policy
// that applies to design boards too and must hold even when the jam tier is off, so
// they stay on `config.boards` and are read from there directly (see §6/§7).
export interface DesignWiring {
  serviceUserId: string;
} // the design-gateway MXID
export interface ForgeWiring {
  origin: string;
} // already isolation-validated
export interface WorkspaceWiring {
  origin: string;
} // reserved for CryptPad (B)

// wiring is non-null iff enabled — expressed as a discriminated union so a
// consumer that checks `enabled` gets the wiring narrowed to non-null for free.
export type AddonState<W> =
  | { id: AddonId; label: string; surface: AddonSurface; enabled: true; wiring: W }
  | { id: AddonId; label: string; surface: AddonSurface; enabled: false; wiring: null };

export interface AddonRegistry {
  boards: AddonState<BoardsWiring>;
  design: AddonState<DesignWiring>;
  forge: AddonState<ForgeWiring>;
  workspace: AddonState<WorkspaceWiring>;
}

export function addonRegistry(config: RuntimeConfig): AddonRegistry;
export function serviceAccountIds(config: RuntimeConfig): ReadonlySet<string>; // moved here
```

```ts
// src/lib/use-addons.ts
export function useAddonRegistry(): AddonRegistry; // = addonRegistry(useRuntimeConfig())
export function useAddon<K extends AddonId>(id: K): AddonRegistry[K]; // typed per id
```

**Derivation** (`addonRegistry`):

| Tier      | `enabled`                                 | `wiring` when enabled                                                      | `surface`  |
| --------- | ----------------------------------------- | -------------------------------------------------------------------------- | ---------- |
| boards    | `config.boardServiceUserId !== null`      | `{ serviceUserId }` (the edit/manage power levels stay on `config.boards`) | `room`     |
| design    | `config.designServiceUserId !== null`     | `{ serviceUserId }`                                                        | `room`     |
| forge     | `resolveForgeOrigin(config) !== null`     | `{ origin }` (the resolved, app-origin-isolated value)                     | `activity` |
| workspace | `resolveWorkspaceOrigin(config) !== null` | `{ origin }`                                                               | `activity` |

Notes:

- `forge.enabled` folds in the app-origin isolation check (`resolveForgeOrigin`
  refuses an origin equal to `window.location.origin`). `addonRegistry` therefore
  reads `window` transitively, exactly as `ActivityHub` does today; in a non-DOM
  test it degrades the same way `resolveForgeOrigin` already does.
- `serviceAccountIds` is **relocated** to `addons.ts` (same signature, same result)
  and reads the boards + design MXIDs directly (`config.boardServiceUserId` /
  `config.designServiceUserId` when non-null) — the exact rule the registry uses for
  those tiers' `enabled`. It deliberately does **not** call `addonRegistry`, so it
  stays pure and never triggers forge/workspace's `window`-reading isolation check.
  `useServiceAccounts` keeps its public shape and memo keys.
- Usage pattern is type-safe: `const a = useAddon("design"); if (a.enabled) use a.wiring.serviceUserId`.

## 5. Config schema

### 5.1 Internal model (`RuntimeConfig`)

Stays flat; gains exactly one field:

```ts
interface RuntimeConfig {
  /* …unchanged: homeserver, branding, features, boards,
     boardServiceUserId, designServiceUserId, forgeOrigin… */
  workspaceOrigin: string | null; // NEW — reserved Workspace (CryptPad) origin
}
```

`DEFAULT_CONFIG.workspaceOrigin = null`. `resolveWorkspaceOrigin(config)` mirrors
`resolveForgeOrigin` verbatim (re-validate `isValidForgeOrigin` grammar at the use
boundary and refuse an app-equal origin — the same cross-origin isolation the
Workspace embed will need in B). Origin grammar is identical to the forge's, so it
reuses `isValidForgeOrigin`/`parseForgeOrigin`.

### 5.2 Wire format — grouped `addons` block (canonical) + legacy back-compat

`config.json` gains a grouped, self-documenting block that names every tier the
same way:

```json
{
  "addons": {
    "boards": {
      "serviceUserId": "@jam-sync:your.server",
      "editPowerLevel": 0,
      "managerPowerLevel": 50
    },
    "design": { "serviceUserId": "@design-sync:your.server" },
    "forge": { "origin": "https://forge.your.server" },
    "workspace": { "origin": "https://workspace.your.server" }
  }
}
```

Every sub-block is **optional**; an absent block = that tier off. `parseRuntimeConfig`:

1. If `r.addons` is present, it is the **sole authority for every tier**: parse each
   tier from it into the flat internal fields using the **existing validators**
   (`parseBoardServiceUserId`, `parseBoards`, `parseForgeOrigin`, and the new
   workspace parse). An **absent sub-block** within a present `addons` means that
   tier is **off** — it does _not_ fall back to a legacy flat key. Legacy flat keys
   are ignored entirely when `addons` is present (a one-line deprecation
   `console.warn` fires if both appear).
2. If `r.addons` is absent, read the **legacy flat keys** (`boardServiceUserId`,
   `designServiceUserId`, `forgeOrigin`, `boards`) exactly as today. This keeps
   every already-deployed `config.json` (dev `public/config.json`, Railway,
   the training fork) booting unchanged.

Fail-closed rules are unchanged and per-field: malformed add-on wiring drops that
tier to **off** even in strict mode (today's behavior); a **present** `boards`
power-level block that is shapeless still throws in strict mode (today's behavior);
the strict throws for `homeserver` + auth flags are untouched.

### 5.3 Operator docs

- `deploy/config.example.json`: switch to the grouped `addons` block showing all
  four tiers (previously showed only `boardServiceUserId`).
- `public/config.json` (dev): migrate to the grouped shape (models the canonical
  form; the tiers dev turns on are unchanged).
- `deploy/README.md`: one uniform table — tier → wiring key → effect when set/unset
  — replacing the scattered per-tier prose.

## 6. Off-state UX (per surface class)

The registry gives one `enabled` flag; each surface class renders "off" one
consistent way:

- **`surface: "room"` (Boards, Design)** — off ⇒ the tier's create affordance and
  catalogue entries are **not rendered**. Concretely, in `ActivitiesPanel` the
  "New jam board" / "New design board" menu items and the tier's engine wiring are
  gated on `enabled`; a room in a deployment with that tier off shows no trace of
  it. **Behavior change from today**, and the intended one: relay-less local boards
  / engine-only design no longer appear when the tier is unwired. A deployment that
  wants boards configures the jam-sync relay (dev-up already provisions it); one
  that wants design configures the design-gateway MXID.
- **`surface: "activity"` (Forge, Workspace)** — Forge off ⇒ the Activity hub shows
  its uniform **"not connected" placeholder**; Forge on ⇒ the embedded forge fills
  the pane (unchanged). **Workspace renders no hub surface in sub-project A**: the
  tier is reserved at the config/registry/type level (proven by tests), and a
  non-functional "not connected" teaser for a tier that cannot be connected yet
  would be misleading. Its hub tile — and the multi-surface layout that shows it
  alongside an embedded forge — ship with sub-project B, which fills the reserved
  slot with **zero** registry/config changes.

## 7. Consumer refactors

| File                                         | Change                                                                                                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/components/activity/ActivityHub.tsx`    | Read `useAddon("forge")` instead of importing `resolveForgeOrigin`; drive the forge tile from `forge.enabled` + `forge.wiring.origin`. (Workspace renders no hub surface in A — reserved at the registry level; see §6.) |
| `src/components/rooms/RoomView.tsx`          | Read `useAddon("boards")` + `useAddon("design")`; pass their `enabled` + wiring down (replacing the raw `boardServiceUserId` / `designServiceUserId` / `boards` props).                                                  |
| `src/board/ActivitiesPanel.tsx`              | Gate the "New jam board" / "New design board" menu items + catalogue entries + engine wiring on the tier's `enabled`; keep threading the service MXID for invites when enabled.                                          |
| `src/board/matrix-boards.ts`                 | Its `boardService` / `designService` deps already build only when the MXID is defined; align them to consume the registry wiring (no behavior change beyond sourcing).                                                   |
| `src/lib/config.ts`                          | `workspaceOrigin` + `resolveWorkspaceOrigin` + grouped `addons` parsing; **move** `serviceAccountIds` out.                                                                                                               |
| `src/components/rooms/useServiceAccounts.ts` | Import `serviceAccountIds` from `addons.ts`; otherwise unchanged.                                                                                                                                                        |
| `src/board/ceremonies/*` (service-id set)    | Import path follows `serviceAccountIds` to `addons.ts`; behavior unchanged.                                                                                                                                              |

## 8. Testing strategy

- **`config.ts` parse tests** (extend existing): grouped `addons` block parses each
  tier; legacy flat keys still parse (back-compat); `addons` wins when both present
  (+ deprecation warn); per-field drop-to-off on malformed; strict-mode carry-over
  (homeserver/auth still throw; a present-but-shapeless `boards` block still throws);
  `workspaceOrigin` parse + app-origin isolation.
- **`addons.ts` tests** (new): each tier's `enabled` derivation on/off; forge/
  workspace app-equal-origin ⇒ off; typed wiring values; `serviceAccountIds` parity
  (boards+design MXIDs, forge/workspace excluded) matching the pre-move behavior.
- **`use-addons.ts` test** (new): `useAddon` returns the per-id state; throws
  without a provider (inherits `useRuntimeConfig`).
- **Consumer tests**: `ActivityHub` — forge embed path when enabled, placeholder
  when off, and NO Workspace hub surface (reserved at the registry level).
  `ActivitiesPanel`/`RoomView` — the boards/design create affordances render when
  enabled and are absent when off.
- **Parity**: existing `useServiceAccounts` / roster / member-count tests stay green
  unchanged (the public surface didn't move).

## 9. Out of scope (sub-project B)

The CryptPad Workspace **backend** and its entire hub surface: the workspace
gateway, the origin-isolated embed, the data-layer session mint, provisioning, the
Workspace hub tile, and the multi-surface layout that shows it alongside an embedded
forge. A reserves the config field, the registry descriptor, and the `activity`
surface slot; B fills them with the tile and surface.

## 10. File-by-file impact

**New:** `src/lib/addons.ts`, `src/lib/addons.test.ts`, `src/lib/use-addons.ts`,
`src/lib/use-addons.test.tsx`.
**Changed (src):** `config.ts` (+ `config.test.ts`), `use-addons` consumers listed
in §7, `useServiceAccounts.ts`, `ActivityHub.tsx` (+ test), `RoomView.tsx`,
`ActivitiesPanel.tsx`, `matrix-boards.ts`, `board/ceremonies/*` import path.
**Changed (deploy/docs):** `deploy/config.example.json`, `public/config.json`,
`deploy/README.md`.
**Untouched:** the three data layers' method bodies (registry is a config/UI
concern, not a data-layer one), the Tauri/Rust side, the board-kit packages.

## 11. Success criteria

- One registry (`addonRegistry` / `useAddon`) is the sole way every surface reads a
  tier's on/off + wiring; no consumer imports `resolveForgeOrigin` or a raw
  `*ServiceUserId` field directly.
- A grouped, fully-documented `addons` config block; every already-deployed
  `config.json` still boots (legacy back-compat).
- Toggling a tier off (removing its wiring) cleanly removes its surface, uniformly
  by surface class; the Workspace slot is reserved at the config/registry level and
  ready for B to fill with its tile + surface.
- Full local gate green (lint, typecheck, format, unit tests, build) + Codex review
  clean, every finding worked.
