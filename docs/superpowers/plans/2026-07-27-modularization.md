# Modularization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Decompose the Chat client into layered npm workspace packages so a host application can mount any subset of features, without changing runtime behaviour.

**Architecture:** Convert the repo to npm workspaces with libraries under `packages/*` and the app staying at the repo root as the workspace consumer. Packages are extracted bottom-up in dependency order (`contracts` → `primitives` → `runtime` → adapters → features), so the app builds and all suites pass after every task. Packages are consumed as TypeScript source — no per-package build step — resolved through each package's `exports` map and the workspace symlink, with no `tsconfig` path aliases. Layer violations are caught by an ESLint zone rule, not by review.

**Tech Stack:** npm workspaces (Node ≥22), TypeScript 5.7 (`moduleResolution: "bundler"`), Vite 6, Vitest 3, ESLint 9 flat config, Tailwind 4.

**Spec:** `specs/2026-07-27-chat-board-system-design.md` (§8 module topology)

> **Still valid — with two amendments.** The spec was revised to a two-engine
> board system after this plan was written. Tasks 1 and 3–13 are unaffected:
> extracting `contracts`, `primitives`, `runtime`, the three adapters, and the
> six feature packages is identical work either way, and remains a prerequisite
> for Stage 0 of the new spec.
>
> **Amendment 1 — Task 2 zone rule.** The feature-package list must gain
> `boards`, `engine-jam` and `engine-design`, and needs one additional
> restriction: `engine-jam` and `engine-design` must not import each other.
> That is spec §1's corollary — "do not make Jam and Design share editing
> internals" — made structural. Add a fixture test for it alongside the
> existing three.
>
> **Amendment 2 — package inventory.** The topology now includes `boards`
> (the engine-agnostic shell) and the two engine packages beneath it. They are
> created by the board-system plan, not extracted here, but the layer rule must
> know their names before they exist.

## Global Constraints

- **Layer rule:** imports point down a layer only; nothing imports a sibling at the same layer. Layers are L0 `contracts` → L1 `runtime`/adapters → L2 `primitives` → L3 features → L4 app.
- **L0 imports nothing outside L0.** Pure functions over contract types are permitted (`effectiveTools`, `indexToSearchText`, `findNode`); React, SDKs, platform APIs, I/O and any cross-package dependency are not. This is the amended rule from spec §8 — the original "no runtime code at all" was narrowed to what it actually protected, because `effectiveTools` is needed by both the shell and the engines and has no lower home. Consequence: `@chat/contracts` cannot be excluded wholesale from coverage as types-only; exclusions name individual type-only files.
- **Platform branching occurs in `@chat/runtime` alone.** No other package may reference `window.__TAURI__`.
- **No barrel re-exports across packages.** Each package declares an explicit `exports` map; deep imports into another package's internals are a build error.
- **Resolution comes from `exports` maps, never `tsconfig` `paths`.** Each package declares its own `exports`; the workspace symlink plus `moduleResolution: "bundler"` is what makes `@chat/*` resolve for TypeScript, Vite and Rollup alike. Adding a `paths` alias restates the manifest somewhere it can silently drift. A new package therefore needs: its manifest, `npm install`, and an `optimizeDeps.exclude` entry — **no `tsconfig` change at all**, since `include: ["src", "packages"]` already covers everything under `packages/`. A package declares its entry point in `exports` and nowhere else — no `types` field, which merely restates `exports["."]` for resolution modes this repo does not use.
- **Adapters must pass `@chat/contracts/conformance`.** Adding a contract method means updating every implementation or failing CI.
- **Package namespace is `@chat/*`** — see spec §11.2. This is a placeholder pending a namespace decision. If it changes, it must change before Task 1 lands, not after twelve packages exist.
- **No behaviour change.** This entire plan is a refactor. Any test that must be edited to keep passing is a signal that a boundary is wrong — stop and re-examine, do not weaken the test.
- **Coverage gates stay green:** aggregate 80% lines/branches/functions/statements (`vite.config.ts`), plus the 40% per-file statement floor (`scripts/check-coverage-floor.mjs`).
- **`archival-bot/` is out of scope.** It is a standalone Node package with its own toolchain that gates itself, and it is deliberately excluded from the workspace.
- **CI/pipeline changes are batched** for a session where the run can be watched on the work machine (standing project constraint). Tasks below change local tooling only; `.github/workflows/` edits are collected in Task 13.

---

## File Structure

```
packages/
  contracts/        # L0 — was shared-types/. Types, pure helpers, conformance suites.
    src/
      index.ts              # root barrel — added in Stage 0, not Task 1
      data-layer.ts         # MatrixDataLayer
      events.ts  audit.ts
      dtos/  search/
      conformance/
        index.ts            # exported as @chat/contracts/conformance
        data-layer-suite.ts # was src/data/__contract__/*
  primitives/       # L2 — Button, Input, Modal, Sheet, Toast, Avatar + tokens
  runtime/          # L1 — ChatRuntime provider, selectDataLayer, query client, event router
  data-memory/      # L1 — in-memory adapter (test double + host-app demos)
  data-web/         # L1 — matrix-js-sdk adapter
  data-tauri/       # L1 — Tauri IPC adapter
  auth/  encryption/  search/  spaces/  admin/  messaging/   # L3 features

src/                # L4 — the app. Stays at repo root; consumes packages/* as deps.
archival-bot/       # untouched, not a workspace member
```

The app deliberately stays at the repo root rather than moving to `packages/app`. Moving it would churn every import path, the Vite config, the Tauri `distDir`, Playwright paths, and the Dockerfile for no architectural gain — the app is the workspace _consumer_, and consumers do not need to be workspace members.

`src/components/` and `src/hooks/` are the extraction sources. Note the current asymmetry: `search` and `spaces` exist as `hooks/` only with no matching `components/` directory, so those two packages ship hooks alone.

---

### Task 1: Enable npm workspaces and extract `@chat/contracts`

Establishes the workspace and validates it end-to-end with the one package that has zero inbound dependencies — a move plus a resolution change.

Note `shared-types/search/` carries real runtime code (`fuzzy`, `matcher`, `query-parser`) with co-located tests. This package is therefore _not_ types-only, and never was.

**Files:**

- Modify: `package.json` (add `workspaces`)
- Create: `packages/contracts/package.json`
- Move: `shared-types/*` → `packages/contracts/src/*`
- Modify: `tsconfig.app.json` (`include` only — no `paths`)
- Modify: `vite.config.ts` (test include, coverage globs, optimizeDeps)

**Interfaces:**

- Consumes: nothing.
- Produces: package `@chat/contracts` with wildcard subpath exports (`@chat/contracts/data-layer`, `@chat/contracts/dtos/*`, `@chat/contracts/search/*`) plus an explicit `./conformance` entry for Task 5. No root barrel yet — Stage 0 Task 1 adds it. No type is renamed by this task.

- [ ] **Step 1: Add the workspace declaration**

In `package.json`, after `"engines"`:

```json
  "workspaces": [
    "packages/*"
  ],
```

`archival-bot` is intentionally omitted — it has its own toolchain and its own dependency set, and hoisting it would change how it resolves `matrix-bot-sdk`.

- [ ] **Step 2: Move the types and create the package manifest**

```bash
mkdir -p packages/contracts/src
git mv shared-types/data-layer.ts shared-types/events.ts shared-types/audit.ts packages/contracts/src/
git mv shared-types/dtos shared-types/search packages/contracts/src/
```

Create `packages/contracts/package.json`:

```json
{
  "name": "@chat/contracts",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": {
    "./conformance": "./src/conformance/index.ts",
    "./*": "./src/*.ts"
  },
  "engines": { "node": ">=22" }
}
```

> **Correction applied during implementation.** This plan originally specified a
> single root barrel (`"." : "./src/index.ts"`) that re-exported everything.
> That was wrong for this repo on two counts: folder-discipline rule 5 says
> _"no barrel re-exports; each import by its full path"_, and there are ~358
> granular import sites whose paths map one-to-one onto subpaths. A wildcard
> subpath export migrates mechanically with no re-export semantics to get wrong
> and no name-collision risk between `dtos/search.ts` and `search/*.ts`.
>
> A root `"."` entry is added later, in Stage 0 Task 1, when the board contracts
> give it something cohesive to export.

The explicit `"./conformance"` entry must sit **before** the wildcard and must point at the directory barrel `./src/conformance/index.ts`. The wildcard alone would resolve `@chat/contracts/conformance` to `./src/conformance.ts`, which never exists. The target file is not created until Task 5; an exports entry pointing at a not-yet-existing file is inert as long as nothing imports it.

No `index.ts` is created in this task — there is nothing cohesive for a root barrel to export yet, and every existing consumer imports a specific module. Stage 0 Task 1 adds `src/index.ts` and the `"."` export entry when the board contracts land.

**Note this package was never types-only.** `src/search/{fuzzy,matcher,query-parser}.ts` carry real runtime code with co-located tests, and predate this work. That makes the amended L0 rule — _imports nothing outside L0; pure functions permitted_ — a description of what this repo already does, not a relaxation introduced for `effectiveTools`. The coverage `exclude` list must therefore name the individual types-only files (`dtos/**`, `data-layer.ts`, `events.ts`, `audit.ts`) and must **not** exclude the package wholesale, or `search/` silently stops being measured.

- [ ] **Step 3: Bring the package into the typecheck**

In `tsconfig.app.json`, extend the `include` array. That is the only change — resolution itself comes from the package's `exports` map, not from `tsconfig`:

```json
    "exactOptionalPropertyTypes": true,
    "types": ["vitest/globals", "@testing-library/jest-dom"]
  },
  "include": ["src", "packages"]
}
```

**Only `include` changes — do not add `paths` aliases.** With `moduleResolution: "bundler"`, TypeScript resolves `@chat/contracts/*` through the node_modules symlink and the package's own `exports` map, exactly as Vite and Rollup do. A `paths` block would restate the manifest in a second place that can drift out of agreement with it.

Verified by isolation: typecheck, the full 1729-test suite and the production build all pass with **no** `paths` entries at all, and all fail when an `exports` entry is missing. The manifest is the single source of truth for resolution — which is why the `"./conformance"` entry must be explicit there (a bare `./*` wildcard would resolve `@chat/contracts/conformance` to `src/conformance.ts`, a file that never exists, since the barrel is a directory).

`include` must gain `packages` or nothing in the new package is typechecked at all.

- [ ] **Step 4: Point Vite and Vitest at the package**

In `vite.config.ts`, add workspace packages to `optimizeDeps.exclude` — they are TypeScript source behind a symlink and must not be pre-bundled:

```ts
  optimizeDeps: {
    exclude: ["@matrix-org/matrix-sdk-crypto-wasm", "@chat/contracts"],
  },
```

Update the test globs, replacing every `shared-types` reference:

```ts
    include: ["src/**/*.test.{ts,tsx}", "packages/**/*.test.{ts,tsx}"],
```

and in `coverage`:

```ts
      include: ["src/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
```

In `coverage.exclude`, replace the four `shared-types/*` entries with their new paths:

```ts
        "packages/contracts/src/dtos/**",
        "packages/contracts/src/data-layer.ts",
        "packages/contracts/src/events.ts",
        "packages/contracts/src/audit.ts",
        "packages/contracts/src/index.ts",
```

- [ ] **Step 5: Install and rewrite imports**

```bash
npm install
```

This creates the `node_modules/@chat/contracts` symlink. Then rewrite every import, **preserving the subpath** — there is no root barrel to collapse into:

| Old                                      | New                                   |
| ---------------------------------------- | ------------------------------------- |
| `../../../shared-types/data-layer`       | `@chat/contracts/data-layer`          |
| `../../../shared-types/dtos/rooms`       | `@chat/contracts/dtos/rooms`          |
| `../../shared-types/search/query-parser` | `@chat/contracts/search/query-parser` |

A regex over the relative prefix does the whole job (358 sites across 214 files in practice):

```bash
python3 - <<'PY'
import re, pathlib
pat = re.compile(r'(["\'])((?:\.\./)+)shared-types/([^"\']+)\1')
for root in ["src", "e2e", "packages", "scripts"]:
    for p in pathlib.Path(root).rglob("*"):
        if p.suffix not in {".ts", ".tsx", ".mjs", ".js"} or not p.is_file(): continue
        s = p.read_text()
        new, n = pat.subn(lambda m: f'{m.group(1)}@chat/contracts/{m.group(3)}{m.group(1)}', s)
        if n: p.write_text(new)
PY
```

Then sweep for **non-import** references the regex cannot see — comments, and runtime file reads:

```bash
grep -rn "shared-types" src/ e2e/ packages/ scripts/ knip.jsonc vite.config.ts
```

`src/data/tauri/dto-parity.test.ts` is the one that matters: it reads DTO files by path at runtime (`repoFile("shared-types/dtos/auth.ts")`) to compare Rust and TypeScript shapes. Those strings are invisible to an import rewrite and the test fails at runtime if they are missed. `knip.jsonc`'s `project` glob also needs updating, or the new package escapes dead-code analysis.

- [ ] **Step 6: Verify the full suite is green**

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

Expected: all pass. This is a pure move — a failure here means a path was missed, not that behaviour changed.

- [ ] **Step 7: Verify coverage gates still pass**

```bash
npm run test:coverage
```

Expected: aggregate thresholds met and `[coverage-floor] OK`. If a `packages/contracts` file appears in the floor report, its coverage `exclude` entry from Step 4 is wrong or missing.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/contracts into an npm workspace"
```

---

### Task 2: Enforce the layer rule with an ESLint zone rule

Makes the governing constraint a build failure. Written before the remaining packages exist so that every later extraction is checked as it lands.

**Files:**

- Modify: `eslint.config.js`
- Create: `packages/contracts/src/layer-zones.test.ts`

**Interfaces:**

- Consumes: `@chat/contracts` from Task 1.
- Produces: an ESLint config block that fails builds on cross-layer and cross-sibling imports. No runtime export.

- [ ] **Step 1: Write the failing test**

Create `packages/contracts/src/layer-zones.test.ts`:

```ts
import { ESLint } from "eslint";

const lintSource = async (filePath: string, code: string) => {
  const eslint = new ESLint({ cwd: process.cwd() });
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.map((m) => m.message).join("\n");
};

it("rejects a feature package importing a sibling feature package", async () => {
  const messages = await lintSource(
    "packages/messaging/src/Timeline.tsx",
    `import { SpaceTree } from "@chat/spaces";\nexport const x = SpaceTree;\n`,
  );
  expect(messages).toMatch(/sibling/i);
});

it("rejects a feature package importing a concrete adapter", async () => {
  const messages = await lintSource(
    "packages/messaging/src/Timeline.tsx",
    `import { createWebDataLayer } from "@chat/data-web";\nexport const x = createWebDataLayer;\n`,
  );
  expect(messages).toMatch(/adapter/i);
});

it("allows a feature package importing runtime, contracts and primitives", async () => {
  const messages = await lintSource(
    "packages/messaging/src/Timeline.tsx",
    `import { useDataLayer } from "@chat/runtime";\nimport { Button } from "@chat/primitives";\nexport const x = [useDataLayer, Button];\n`,
  );
  expect(messages).not.toMatch(/sibling|adapter/i);
});

it("rejects one engine importing the other", async () => {
  const messages = await lintSource(
    "packages/engine-jam/src/mount.tsx",
    `import { thing } from "@chat/engine-design";\nexport const x = thing;\n`,
  );
  expect(messages).toMatch(/engines must not import each other/i);
});

it("rejects an engine importing the board shell that mounts it", async () => {
  const messages = await lintSource(
    "packages/engine-jam/src/mount.tsx",
    `import { BoardHost } from "@chat/boards";\nexport const x = BoardHost;\n`,
  );
  expect(messages).toMatch(/must not import it/i);
});

it("allows an engine importing contracts and primitives", async () => {
  const messages = await lintSource(
    "packages/engine-jam/src/mount.tsx",
    `import type { MatrixDataLayer } from "@chat/contracts/data-layer";\nimport { Button } from "@chat/primitives";\nexport const x: [MatrixDataLayer | null, typeof Button] = [null, Button];\n`,
  );
  expect(messages).not.toMatch(/must not import/i);
});
```

**Use a subpath, not the root `@chat/contracts`.** This task runs _before_ Stage 0, and Task 1 deliberately ships the package with subpath exports only — there is no root barrel and no `effectiveTools` yet. `@chat/contracts/data-layer` exists from Task 1 onward, so the fixture stays valid at the point it is written.

- [ ] **Step 2: Run the test to verify it fails**

```bash
npx vitest run packages/contracts/src/layer-zones.test.ts
```

Expected: FAIL — the first two assertions find no matching message, because no zone rule exists yet.

- [ ] **Step 3: Add the zone rule**

In `eslint.config.js`, insert this block after the main `**/*.{ts,tsx}` block:

```js
  {
    // Layer rule (spec §3): features may consume contracts, runtime and
    // primitives, but never each other and never a concrete adapter. The
    // workspace symlinks every package into node_modules, so module resolution
    // alone cannot enforce this — it has to be linted.
    files: [
      "packages/{auth,encryption,search,spaces,admin,messaging,boards,engine-jam,engine-design}/**/*.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@chat/auth",
                "@chat/encryption",
                "@chat/search",
                "@chat/spaces",
                "@chat/admin",
                "@chat/messaging",
                "@chat/boards",
              ],
              message:
                "Layer rule: feature packages must not import a sibling feature. Move the shared piece down a layer (runtime, primitives or contracts).",
            },
            {
              group: ["@chat/data-web", "@chat/data-tauri", "@chat/data-memory"],
              message:
                "Layer rule: features consume the adapter interface via @chat/runtime, never a concrete adapter.",
            },
          ],
        },
      ],
    },
  },
  {
    // Spec §1 corollary, made structural: Jam and Design share board
    // infrastructure, never editing internals. Engines must not reach for each
    // other, and must not import the shell that mounts them — they receive
    // everything they need through the BoardEngine contract in L0.
    files: ["packages/engine-{jam,design}/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@chat/engine-jam", "@chat/engine-design"],
              message:
                "Layer rule: engines must not import each other. Jam stays fast and loose; Design stays precise. Shared pieces belong in @chat/contracts.",
            },
            {
              group: ["@chat/boards", "@chat/boards/*"],
              message:
                "Layer rule: engines are mounted BY the board shell and must not import it. Everything an engine needs arrives through BoardEngine's MountOptions.",
            },
          ],
        },
      ],
    },
  },
```

- [ ] **Step 4: Run the test to verify it passes**

```bash
npx vitest run packages/contracts/src/layer-zones.test.ts
```

Expected: PASS, all three cases.

Note the first block's `group` deliberately includes the package's own name. A package importing itself by name rather than by relative path is also a violation, and catching it is free.

- [ ] **Step 5: Verify the rule did not break the existing tree**

```bash
npm run lint
```

Expected: pass. Nothing in `packages/` imports a feature yet.

- [ ] **Step 6: Commit**

```bash
git add eslint.config.js packages/contracts/src/layer-zones.test.ts
git commit -m "feat(lint): fail builds on cross-layer and sibling package imports"
```

---

### Task 3: Extract `@chat/primitives`

L2. Depends on React only, so it is the second-safest extraction and unblocks every feature package.

**Files:**

- Create: `packages/primitives/package.json`, `packages/primitives/src/index.ts`
- Move: `src/components/primitives/*` → `packages/primitives/src/*`
- Move: `src/styles/*` → `packages/primitives/src/styles/*`
- Modify: `vite.config.ts` (optimizeDeps)

**Interfaces:**

- Consumes: nothing from earlier tasks.
- Produces: `@chat/primitives` exporting every component currently in `src/components/primitives/`, under unchanged names, plus the design tokens and Tailwind base from `src/styles/`.

- [ ] **Step 1: Move the files**

```bash
mkdir -p packages/primitives/src
git mv src/components/primitives/* packages/primitives/src/
git mv src/styles packages/primitives/src/styles
```

- [ ] **Step 2: Create the manifest and barrel**

`packages/primitives/package.json`:

```json
{
  "name": "@chat/primitives",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./styles.css": "./src/styles/index.css"
  },
  "peerDependencies": {
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  }
}
```

Create `packages/primitives/src/index.ts` re-exporting each component that now lives in that directory. List them explicitly — one `export { X } from "./X.tsx";` line per component. Do not use `export *`: the export map is the package's public API and must be legible.

- [ ] **Step 3: Wire resolution**

Add `"@chat/primitives"` to `optimizeDeps.exclude` in `vite.config.ts`, then `npm install` to create the workspace symlink.

**No `tsconfig` entry.** Resolution comes from the package's own `exports` map plus the symlink; `include: ["src", "packages"]` from Task 1 already covers every package under `packages/`.

- [ ] **Step 4: Rewrite imports**

```bash
npm install
grep -rl 'components/primitives\|src/styles' src/ --include=*.ts --include=*.tsx --include=*.css
```

Replace component imports with `@chat/primitives`. Replace the stylesheet import in `src/main.tsx` (or `index.html`, whichever currently pulls `src/styles`) with `@chat/primitives/styles.css`.

- [ ] **Step 5: Verify**

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

Expected: all pass. If Tailwind class names vanish from the built CSS, the Tailwind v4 content scan is not reaching `packages/` — add it to the `@source` directives in the primitives stylesheet.

- [ ] **Step 6: Verify the app still renders**

```bash
npm run dev
```

Open <http://localhost:5173> and confirm the sign-in screen renders with styling intact. Tailwind content-scanning problems are invisible to the unit suite and only show up in a browser.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/primitives"
```

---

### Task 4: Extract `@chat/runtime`

L1. The provider, the data-layer selection point, the query client and the event router. After this task, `window.__TAURI__` appears in exactly one package.

**Files:**

- Create: `packages/runtime/package.json`, `packages/runtime/src/index.ts`
- Move: `src/data/data-layer-provider.tsx`, `src/data/data-layer-context.ts`, `src/data/data-layer-boot.tsx`, `src/data/select-data-layer.ts`, `src/lib/query.ts`, `src/lib/error-presentation.ts`, `src/lib/retry.ts` → `packages/runtime/src/`
- Move: matching `*.test.ts(x)` files alongside
- Modify: `vite.config.ts`

**Interfaces:**

- Consumes: `@chat/contracts` (Task 1).
- Produces: `@chat/runtime` exporting `ChatRuntime` (the provider component), `useDataLayer()`, `selectDataLayer()`, `createQueryClient()`, and the error-presentation mapping — all under their existing names. `useBoardTransport()` is added later by the jam plan, not here.

- [ ] **Step 1: Move the files with their tests**

```bash
mkdir -p packages/runtime/src
git mv src/data/data-layer-provider.tsx src/data/data-layer-context.ts \
       src/data/data-layer-context.test.ts src/data/data-layer-boot.tsx \
       src/data/data-layer-boot.test.tsx src/data/select-data-layer.ts \
       src/data/select-data-layer.test.ts packages/runtime/src/
git mv src/lib/query.ts src/lib/error-presentation.ts src/lib/retry.ts packages/runtime/src/
```

Move any co-located `*.test.ts` for the three `lib/` files if they exist — check with `ls src/lib/`.

- [ ] **Step 2: Create the manifest and barrel**

`packages/runtime/package.json`:

```json
{
  "name": "@chat/runtime",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@chat/contracts": "*",
    "@tanstack/react-query": "^5.62.0"
  },
  "peerDependencies": {
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  }
}
```

`packages/runtime/src/index.ts` exports the provider, the hooks, `selectDataLayer`, `createQueryClient`, and the error-presentation mapping. One explicit export line each.

- [ ] **Step 3: Wire resolution and rewrite imports**

Add `"@chat/runtime"` to `optimizeDeps.exclude` in `vite.config.ts`, then:

```bash
npm install
grep -rl 'data-layer-provider\|data-layer-context\|select-data-layer\|lib/query\|error-presentation\|lib/retry' src/ --include=*.ts --include=*.tsx
```

Replace each with `@chat/runtime`.

- [ ] **Step 4: Assert the platform-branching rule holds**

```bash
grep -rn "__TAURI__" packages/ src/ --include=*.ts --include=*.tsx
```

Expected: matches only inside `packages/runtime/src/select-data-layer.ts`. Any other hit is a violation of the global constraint and must be moved into the runtime before proceeding.

- [ ] **Step 5: Verify**

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/runtime"
```

---

### Task 5: Extract `@chat/data-memory` and publish the conformance suite

Promotes the in-memory layer from a test fixture to a real package, and lifts the contract suite into `@chat/contracts/conformance` so every adapter runs the same assertions. Doing this before the two real adapters means they are extracted against a published conformance gate rather than an ad-hoc one.

**Files:**

- Create: `packages/data-memory/package.json`, `packages/data-memory/src/index.ts`
- Move: `src/data/in-memory-data-layer*.ts` → `packages/data-memory/src/`
- Move: `src/data/__contract__/*` → `packages/contracts/src/conformance/`
- Create: `packages/contracts/src/conformance/index.ts`
- Modify: `vite.config.ts` (coverage excludes)

**Interfaces:**

- Consumes: `@chat/contracts` (Task 1).
- Produces: `@chat/data-memory` exporting the in-memory factory under its current name; `@chat/contracts/conformance` exporting `runDataLayerConformance(factory)` — a function taking a `() => MatrixDataLayer` factory and registering the full contract suite against it.

- [ ] **Step 1: Move the in-memory layer**

```bash
mkdir -p packages/data-memory/src
git mv src/data/in-memory-data-layer.ts src/data/in-memory-data-layer.*.test.ts \
       src/data/in-memory-data-layer.test.ts packages/data-memory/src/
git mv src/data/pagination.ts src/data/event-emitter.ts src/data/event-emitter.test.ts \
       src/data/errors.ts src/data/errors.test.ts packages/data-memory/src/
```

`pagination.ts`, `event-emitter.ts` and `errors.ts` are shared helpers, not memory-specific. Verify with `grep -rn "from \".*\(pagination\|event-emitter\|errors\)\"" src/ packages/` — if `data-web` or `data-tauri` import them, move them into `packages/contracts/src/` as runtime-free helpers instead, or into `@chat/runtime` if they carry logic. Decide before moving; do not leave them in a sibling adapter.

- [ ] **Step 2: Move the conformance suite**

```bash
mkdir -p packages/contracts/src/conformance
git mv src/data/__contract__/* packages/contracts/src/conformance/
```

- [ ] **Step 3: Write the conformance entry point**

Create `packages/contracts/src/conformance/index.ts`. It must export a single function that takes an adapter factory and registers every existing contract block against it:

```ts
import type { MatrixDataLayer } from "../data-layer.ts";

export type DataLayerFactory = () => Promise<MatrixDataLayer> | MatrixDataLayer;

export const runDataLayerConformance = (name: string, createLayer: DataLayerFactory): void => {
  describe(`${name} — MatrixDataLayer conformance`, () => {
    // Call each existing contract block here, passing createLayer.
    // One line per *-contract.ts file already in this directory.
  });
};
```

Fill the body by calling each `*-contract.ts` block already present. The existing files export assertion blocks — reuse them unchanged; this task only adds the registration wrapper.

- [ ] **Step 4: Create the memory package manifest**

`packages/data-memory/package.json`:

```json
{
  "name": "@chat/data-memory",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": { "@chat/contracts": "*" }
}
```

`packages/data-memory/src/index.ts` exports the in-memory factory only.

- [ ] **Step 5: Run conformance against the memory adapter**

Create `packages/data-memory/src/conformance.test.ts`:

```ts
import { runDataLayerConformance } from "@chat/contracts/conformance";
import { createInMemoryDataLayer } from "./index.ts";

runDataLayerConformance("data-memory", () => createInMemoryDataLayer());
```

Use whatever the factory is actually named in `in-memory-data-layer.ts` — do not rename it in this task.

- [ ] **Step 6: Wire the package and update coverage excludes**

Two edits in `vite.config.ts`:

1. Add `"@chat/data-memory"` to `optimizeDeps.exclude`, per the global resolution rule — every new workspace package needs this, and it is easy to miss here because the task's headline work is the conformance suite rather than the package itself.
2. In `coverage.exclude`, replace `"src/data/__contract__/**"` with `"packages/contracts/src/conformance/**"`. Remove `"src/test-utils/**"` only if `data-layer-mock.ts` moved; otherwise leave it.

- [ ] **Step 7: Verify**

```bash
npm install
npm run typecheck && npm run lint && npm test
```

Expected: all pass, and the conformance suite appears in the output under the `data-memory — MatrixDataLayer conformance` describe block.

`npm install` must run **after** the manifest exists, or the `node_modules/@chat/data-memory` symlink is never created and `@chat/data-memory` fails to resolve from any consumer.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/data-memory + publish conformance suite"
```

---

### Task 6: Extract `@chat/data-web`

**Files:**

- Create: `packages/data-web/package.json`, `packages/data-web/src/index.ts`, `packages/data-web/src/conformance.test.ts`
- Move: `src/data/web/*` → `packages/data-web/src/*`
- Modify: `vite.config.ts`

**Interfaces:**

- Consumes: `@chat/contracts`, `@chat/contracts/conformance` (Tasks 1, 5).
- Produces: `@chat/data-web` exporting the web data-layer factory under its current name.

- [ ] **Step 1: Move the files**

```bash
mkdir -p packages/data-web
git mv src/data/web packages/data-web/src
```

- [ ] **Step 2: Create the manifest**

```json
{
  "name": "@chat/data-web",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@chat/contracts": "*",
    "matrix-js-sdk": "^41.8.0"
  }
}
```

Create `src/index.ts` exporting the factory only. Every adapter internal — `adapters/`, `store-config.ts`, `sliding-sync.ts`, `admin-helpers.ts` — stays private.

- [ ] **Step 3: Add the conformance test**

`packages/data-web/src/conformance.test.ts`:

```ts
import { runDataLayerConformance } from "@chat/contracts/conformance";
import { createWebDataLayer } from "./index.ts";

runDataLayerConformance("data-web", () => createWebDataLayer(/* existing test args */));
```

Use the same construction the current `WebDataLayer.test.ts` uses for its fake client. If the existing tests already cover conformance under a different harness, replace that harness call rather than adding a second one — the suite must not run twice.

- [ ] **Step 4: Wire resolution and rewrite imports**

Add the `optimizeDeps.exclude` entry, then:

```bash
npm install
grep -rn 'data/web' src/ packages/
```

Expected: the only remaining reference is the dynamic `import()` inside `packages/runtime/src/select-data-layer.ts`. Update it to `import("@chat/data-web")`.

- [ ] **Step 5: Verify the lazy chunk survived**

```bash
npm run build
```

Expected: build passes and matrix-js-sdk still lands in its own dynamically-imported chunk. If the SDK moved into the main bundle, `select-data-layer.ts` lost its dynamic `import()` — the `chunkSizeWarningLimit: 1000` comment in `vite.config.ts` documents why that matters.

- [ ] **Step 6: Verify the rest**

```bash
npm run typecheck && npm run lint && npm test
```

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/data-web"
```

---

### Task 7: Extract `@chat/data-tauri`

**Files:**

- Create: `packages/data-tauri/package.json`, `packages/data-tauri/src/index.ts`, `packages/data-tauri/src/conformance.test.ts`
- Move: `src/data/tauri/*` → `packages/data-tauri/src/*`
- Modify: `vite.config.ts`

**Interfaces:**

- Consumes: `@chat/contracts`, `@chat/contracts/conformance` (Tasks 1, 5).
- Produces: `@chat/data-tauri` exporting the Tauri data-layer factory under its current name.

- [ ] **Step 1: Move the files**

```bash
mkdir -p packages/data-tauri
git mv src/data/tauri packages/data-tauri/src
```

- [ ] **Step 2: Create the manifest**

```json
{
  "name": "@chat/data-tauri",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@chat/contracts": "*",
    "@tauri-apps/api": "^2.11.1"
  }
}
```

Create `src/index.ts` exporting the factory only; `event-router.ts` stays private.

- [ ] **Step 3: Add the conformance test**

```ts
import { runDataLayerConformance } from "@chat/contracts/conformance";
import { createTauriDataLayer } from "./index.ts";

runDataLayerConformance("data-tauri", () => createTauriDataLayer(/* existing invoke mock */));
```

Reuse the `invoke`/`listen` mock the current `TauriDataLayer.test.ts` sets up.

- [ ] **Step 4: Wire resolution and rewrite imports**

Add the `optimizeDeps.exclude` entry, run `npm install`, and update the dynamic `import()` in `select-data-layer.ts` to `import("@chat/data-tauri")`.

- [ ] **Step 5: Verify**

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

- [ ] **Step 6: Verify `src/data/` is now empty of adapters**

```bash
ls src/data/
```

Expected: only `e2e/` remains (the Playwright seed layer, which is app-scoped, not a published adapter). If anything else is left, it was missed by Tasks 4–7.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/data-tauri"
```

---

### Task 8: Extract `@chat/auth`

First feature package. Establishes the shape the remaining five follow.

**Files:**

- Create: `packages/auth/package.json`, `packages/auth/src/index.ts`
- Move: `src/components/auth/*` and `src/hooks/auth/*` → `packages/auth/src/`
- Modify: `vite.config.ts`

**Interfaces:**

- Consumes: `@chat/contracts`, `@chat/runtime`, `@chat/primitives`.
- Produces: `@chat/auth` exporting the sign-in components and auth hooks under their existing names.

- [ ] **Step 1: Move the files**

```bash
mkdir -p packages/auth/src
git mv src/components/auth/* packages/auth/src/
git mv src/hooks/auth/* packages/auth/src/
```

Components and hooks land in one flat package directory. The `components/` ⇄ `hooks/` mirror rule was a navigation aid within a single app tree; inside a feature package the two belong together, and files that change together should live together.

- [ ] **Step 2: Create the manifest and barrel**

```json
{
  "name": "@chat/auth",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@chat/contracts": "*",
    "@chat/primitives": "*",
    "@chat/runtime": "*"
  },
  "peerDependencies": { "react": "^19.0.0" }
}
```

`src/index.ts` exports each public component and hook explicitly.

- [ ] **Step 3: Wire resolution and rewrite imports**

Add `"@chat/auth"` to `optimizeDeps.exclude`, then `npm install` and rewrite `src/` imports of `components/auth` and `hooks/auth` to `@chat/auth`.

- [ ] **Step 4: Verify the layer rule caught nothing**

```bash
npm run lint
```

Expected: pass. A `no-restricted-imports` error here means the auth code reaches into a sibling feature — fix by moving the shared piece down a layer, never by adding an exception.

- [ ] **Step 5: Verify**

```bash
npm run typecheck && npm test && npm run build
```

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/auth"
```

---

### Task 9: Extract `@chat/encryption`

**Files:**

- Create: `packages/encryption/package.json`, `packages/encryption/src/index.ts`
- Move: `src/components/encryption/*` and `src/hooks/encryption/*` → `packages/encryption/src/`

**Interfaces:**

- Consumes: `@chat/contracts`, `@chat/runtime`, `@chat/primitives`.
- Produces: `@chat/encryption` exporting `DevicesDialog`, `RecoveryCodeDialog`, `RecoveryKeyEntryDialog`, `ResetEncryptionDialog`, `SecretConfirmField`, and the hooks `useDevices`, `useEncryption`, `useRecoveryKeySetup`.

- [ ] **Step 1: Move the files**

```bash
mkdir -p packages/encryption/src
git mv src/components/encryption/* packages/encryption/src/
git mv src/hooks/encryption/* packages/encryption/src/
```

- [ ] **Step 2: Create the manifest and barrel**

```json
{
  "name": "@chat/encryption",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@chat/contracts": "*",
    "@chat/primitives": "*",
    "@chat/runtime": "*"
  },
  "peerDependencies": { "react": "^19.0.0" }
}
```

`src/index.ts` exports the five components and three hooks named above.

- [ ] **Step 3: Wire resolution and rewrite imports**

Add the `optimizeDeps.exclude` entry, `npm install`, then rewrite `src/` imports of `components/encryption` and `hooks/encryption` to `@chat/encryption`.

- [ ] **Step 4: Verify**

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

The E2EE WASM exclusion in `optimizeDeps` is unrelated to this package and must be left in place — removing it silently disables crypto at runtime, as the comment in `vite.config.ts` records.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/encryption"
```

---

### Task 10: Extract `@chat/search` and `@chat/spaces`

Both are hooks-only today — there is no `src/components/search/` or `src/components/spaces/`. They are extracted together because each is small and neither has a component surface to verify separately.

**Files:**

- Create: `packages/search/package.json`, `packages/search/src/index.ts`
- Create: `packages/spaces/package.json`, `packages/spaces/src/index.ts`
- Move: `src/hooks/search/*` → `packages/search/src/`
- Move: `src/hooks/spaces/*` → `packages/spaces/src/`

**Interfaces:**

- Consumes: `@chat/contracts`, `@chat/runtime`.
- Produces: `@chat/search` exporting `useSearchRooms` and the other search hooks; `@chat/spaces` exporting `useCreateSpace`, `useSpaceChildren`, and the other space hooks. Names unchanged.

- [ ] **Step 1: Move both sets of files**

```bash
mkdir -p packages/search/src packages/spaces/src
git mv src/hooks/search/* packages/search/src/
git mv src/hooks/spaces/* packages/spaces/src/
```

Check for stragglers: `useSearchRooms.ts` currently sits in `src/hooks/rooms/`, not `src/hooks/search/`. Move it to `packages/search/src/` — it is a search concern that happens to return rooms, and leaving it in messaging would force a sibling import.

- [ ] **Step 2: Create both manifests**

Each of `packages/search/package.json` and `packages/spaces/package.json`:

```json
{
  "name": "@chat/search",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@chat/contracts": "*",
    "@chat/runtime": "*"
  },
  "peerDependencies": { "react": "^19.0.0" }
}
```

Change `name` to `@chat/spaces` for the second. Neither depends on `@chat/primitives` — they ship no components. If a later task adds one, add the dependency then.

- [ ] **Step 3: Wire resolution and rewrite imports**

Add both `optimizeDeps.exclude` entries, `npm install`, then rewrite `src/` imports.

- [ ] **Step 4: Verify**

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/search and @chat/spaces"
```

---

### Task 11: Extract `@chat/admin`

**Files:**

- Create: `packages/admin/package.json`, `packages/admin/src/index.ts`
- Move: `src/components/admin/*`, `src/hooks/admin/*`, `src/hooks/audit/*` → `packages/admin/src/`

**Interfaces:**

- Consumes: `@chat/contracts`, `@chat/runtime`, `@chat/primitives`.
- Produces: `@chat/admin` exporting the moderation and server-admin components plus the admin and audit hooks, under existing names.

- [ ] **Step 1: Move the files**

```bash
mkdir -p packages/admin/src
git mv src/components/admin/* packages/admin/src/
git mv src/hooks/admin/* src/hooks/audit/* packages/admin/src/
```

`hooks/audit` joins admin: the audit log view is an admin surface, and the alternative is a standalone package with one consumer.

- [ ] **Step 2: Create the manifest and barrel**

```json
{
  "name": "@chat/admin",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@chat/contracts": "*",
    "@chat/primitives": "*",
    "@chat/runtime": "*"
  },
  "peerDependencies": { "react": "^19.0.0" }
}
```

- [ ] **Step 3: Wire resolution and rewrite imports**

Add the `optimizeDeps.exclude` entry, `npm install`, rewrite `src/` imports.

- [ ] **Step 4: Verify, including E2E**

```bash
npm run typecheck && npm run lint && npm test && npm run build
npm run e2e
```

The admin console has Playwright coverage (`test(e2e): cover the server-admin mutations in the manage console`). Run it here — this is the first extraction with meaningful E2E surface, and a broken import path that the unit suite tolerates will fail in a real browser.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/admin"
```

---

### Task 12: Extract `@chat/messaging`

Last and largest. Everything remaining in `components/` and `hooks/` that is not app-level glue.

**Files:**

- Create: `packages/messaging/package.json`, `packages/messaging/src/index.ts`
- Move: `src/components/messages/*`, `src/components/rooms/*`, `src/hooks/rooms/*`, `src/hooks/timeline/*`, `src/hooks/media/*` → `packages/messaging/src/`

**Interfaces:**

- Consumes: `@chat/contracts`, `@chat/runtime`, `@chat/primitives`.
- Produces: `@chat/messaging` exporting the room list, timeline, composer, message bubble and reaction components, plus `useTimeline`, `useSendMessage`, `useReactions`, `useMarkRead`, `useRooms`, `useDms`, `useCreateDm`, `useMembers` and the remaining room/timeline/media hooks, under existing names.

- [ ] **Step 1: Move the files**

```bash
mkdir -p packages/messaging/src
git mv src/components/messages/* src/components/rooms/* packages/messaging/src/
git mv src/hooks/rooms/* src/hooks/timeline/* src/hooks/media/* packages/messaging/src/
```

`useSearchRooms.ts` should already have moved to `@chat/search` in Task 10. If it is still in `src/hooks/rooms/`, move it now rather than letting it land in messaging.

- [ ] **Step 2: Create the manifest and barrel**

```json
{
  "name": "@chat/messaging",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@chat/contracts": "*",
    "@chat/primitives": "*",
    "@chat/runtime": "*",
    "@tanstack/react-virtual": "^3.14.5",
    "frimousse": "^0.3.0"
  },
  "peerDependencies": { "react": "^19.0.0" }
}
```

`@tanstack/react-virtual` (timeline windowing) and `frimousse` (emoji picker) are messaging-specific and move out of the root manifest into this one.

- [ ] **Step 3: Preserve the react-virtual test alias**

`vite.config.ts` aliases `@tanstack/react-virtual` to a render-all double for jsdom. That alias is path-independent and keeps working, but confirm it still resolves:

```bash
npx vitest run packages/messaging/src --reporter=verbose
```

Expected: timeline tests render rows. Zero rows means the alias is no longer being applied to the package's imports.

- [ ] **Step 4: Wire resolution and rewrite imports**

Add the `optimizeDeps.exclude` entry, `npm install`, rewrite `src/` imports.

- [ ] **Step 5: Verify everything**

```bash
npm run typecheck && npm run lint && npm test && npm run build
npm run e2e
```

- [ ] **Step 6: Confirm the app tree is now glue only**

```bash
ls src/components/ src/hooks/
```

Expected: empty or near-empty. Whatever remains must be genuine app-level composition — anything domain-specific belongs in a package.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "refactor(packages): extract @chat/messaging"
```

---

### Task 13: Per-package coverage gates and CI

Batched to the end per the standing constraint that pipeline changes happen where the run can be watched.

**Files:**

- Modify: `vite.config.ts` (Vitest projects)
- Modify: `scripts/check-coverage-floor.mjs`
- Modify: `knip.jsonc`
- Modify: `.github/workflows/*`

**Interfaces:**

- Consumes: every package from Tasks 1–12.
- Produces: no runtime export. Produces a CI gate that fails when any single package drops below the aggregate threshold.

- [ ] **Step 1: Write the failing test**

Add to `scripts/check-coverage-floor.mjs` a second gate — per-package aggregate, not just per-file. First, a test asserting it fails on a starved package. Create `scripts/check-coverage-floor.test.mjs`:

```js
import { computePackageOffenders } from "./check-coverage-floor.mjs";

it("flags a package below the aggregate floor", () => {
  const report = {
    "/repo/packages/jam/src/a.ts": { s: { 0: 0, 1: 0, 2: 0, 3: 1 } },
    "/repo/packages/auth/src/b.ts": { s: { 0: 1, 1: 1, 2: 1, 3: 1 } },
  };
  const offenders = computePackageOffenders(report, "/repo", 80);
  expect(offenders.map((o) => o.pkg)).toEqual(["packages/jam"]);
});
```

- [ ] **Step 2: Run it to verify it fails**

```bash
npx vitest run scripts/check-coverage-floor.test.mjs
```

Expected: FAIL — `computePackageOffenders` is not exported.

- [ ] **Step 3: Implement the per-package gate**

In `check-coverage-floor.mjs`, extract and export the grouping logic:

```js
export const computePackageOffenders = (coverage, cwd, floor) => {
  const byPackage = new Map();
  for (const [file, data] of Object.entries(coverage)) {
    const rel = file.replace(`${cwd}/`, "");
    const match = /^(packages\/[^/]+)\//.exec(rel);
    if (!match) continue;
    const statements = data.s ?? {};
    const total = Object.keys(statements).length;
    if (total === 0) continue;
    const covered = Object.values(statements).filter((hits) => hits > 0).length;
    const acc = byPackage.get(match[1]) ?? { covered: 0, total: 0 };
    byPackage.set(match[1], { covered: acc.covered + covered, total: acc.total + total });
  }
  const offenders = [];
  for (const [pkg, { covered, total }] of byPackage) {
    const pct = (covered / total) * 100;
    if (pct < floor) offenders.push({ pkg, pct, total });
  }
  return offenders.sort((a, b) => a.pct - b.pct);
};
```

Call it from the existing script body after the per-file check, with `floor = 80`, printing offenders and exiting 1 if any exist.

- [ ] **Step 4: Run it to verify it passes**

```bash
npx vitest run scripts/check-coverage-floor.test.mjs
```

Expected: PASS.

- [ ] **Step 5: Run the real gate**

```bash
npm run test:coverage
```

Expected: `[coverage-floor] OK` and no package offenders. A package below 80% here is a genuine gap surfaced by the split — the aggregate was previously hiding it. Add tests; do not lower the floor.

- [ ] **Step 6: Update knip for the workspace**

In `knip.jsonc`, add a `workspaces` block so each package is analysed with its own entry point:

```jsonc
{
  "workspaces": {
    ".": { "entry": ["src/main.tsx"], "project": ["src/**/*.{ts,tsx}"] },
    "packages/*": { "entry": ["src/index.ts"], "project": ["src/**/*.{ts,tsx}"] },
  },
}
```

Then `npm run deadcode` and remove anything it flags — extraction commonly orphans a helper that only the old path used.

- [ ] **Step 7: Update CI**

In `.github/workflows/`, confirm the existing typecheck/lint/test/build/e2e steps still pass unchanged. They invoke root scripts which now cover the workspace, so no per-package matrix is needed. Add `npm run deadcode` if it is not already gated.

- [ ] **Step 8: Watch a full CI run**

Push the branch and watch the pipeline end to end on the work machine. This is the step the standing constraint exists for.

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "ci(packages): per-package coverage gate + workspace-aware knip"
```

---

## Self-Review

**Spec coverage.** Spec §3 layer rules → Task 2 (enforcement) and Tasks 1–12 (structure). §4 module API surfaces → the barrel and `exports` map in each of Tasks 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12. §9 Phase 0 → Tasks 1 and 13. §9 Phase 1 → Tasks 1 and 3. §9 Phase 2 → Tasks 4–7. §9 Phase 3 → Tasks 8–12. §10 testing delta items 1–2 and 4 → Tasks 13, 5, and 2 respectively.

**Deliberately not covered here.** §5 (`BoardTransport`, `ResourceAcl`), §6 (jam module), §7 (sync service), §8 (ACL bridge), and §10 items 3 and 5 belong to the jam vertical and are planned separately — see "Next plan" below. §11 open decisions are inputs to that plan, not tasks in this one, except §11.2 (namespace), which is called out as a Global Constraint because it must be resolved before Task 1.

**Known sequencing risk.** Task 5's Step 1 moves `pagination.ts`, `event-emitter.ts` and `errors.ts` into `data-memory` only if no other adapter imports them. That check must actually be run — if `data-web` depends on any of the three, moving it into a sibling adapter creates exactly the cross-sibling dependency Task 2 forbids, and Task 6 will fail lint. The step documents the alternative placement.

**Next plan.** `docs/superpowers/plans/YYYY-MM-DD-jam-boards.md` covers spec §5–§8: the two new contracts, `MemoryBoardTransport`, the `board-sync` service, the ACL bridge, `MatrixBoardTransport`, the viewer and editor packages, and the DM/channel entry points. It depends on Task 7 of this plan (all adapters extracted) but not on Tasks 8–12, so the two workstreams can overlap once the runtime layer is done.
