# Repository map

A directory-level guide — where things live and which architecture page explains
them. Kept coarse-grained on purpose (file-level detail drifts; directory
purposes don't). For the authoritative shape of anything, read the code.

## Top level

| Path                                                       | What it is                                                                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| [`src/`](../../src/)                                       | The React frontend (web UI + the client-side data layers). → [frontend.md](frontend.md)                                      |
| [`src-tauri/`](../../src-tauri/)                           | The native desktop app: Rust backend + Tauri shell. → [native.md](native.md)                                                 |
| [`packages/contracts/src/`](../../packages/contracts/src/) | **The contract** — `MatrixDataLayer` + all DTOs. The source of truth. → [data-layer.md](data-layer.md)                       |
| [`archival-bot/`](../../archival-bot/)                     | Standalone Node service: the E2EE compliance archival member. → [e2ee-and-data-at-rest.md](e2ee-and-data-at-rest.md)         |
| [`e2e/`](../../e2e/)                                       | Playwright end-to-end specs (three projects). → [testing-and-ci.md](testing-and-ci.md)                                       |
| [`verification/`](../../verification/)                     | By-hand live-server verification: Synapse compose + runbook, the `tauri-spike` Rust probes, and an opt-in integration suite. |
| [`deploy/`](../../deploy/)                                 | Deployment assets: `config.example.json`, nginx conf, Dockerfile. → [go-live.md](../go-live.md)                              |
| [`docs/`](../)                                             | Design decisions + this architecture folder + the roadmap.                                                                   |
| [`scripts/`](../../scripts/)                               | Build/utility scripts (icon generation, coverage-floor check, …).                                                            |
| [`public/`](../../public/)                                 | Static web assets served as-is.                                                                                              |
| [`.github/workflows/`](../../.github/workflows/)           | CI: `ci` → `gate`, `security`, `release`. → [testing-and-ci.md](testing-and-ci.md)                                           |

Root config files: `package.json`, `vite.config.ts` (build + Vitest),
`playwright.config.ts`, the `tsconfig.*` project references, `eslint.config.js`,
`prettier.config.js`, `knip.jsonc` (dead-code), `osv-scanner.toml` (CVE
exceptions), `docker-compose.yml` (local Synapse for dev/e2e).

## `src/` (frontend)

| Path                                                     | What it is                                                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [`src/main.tsx`](../../src/main.tsx), `App.tsx`          | Boot + provider stack + top-level routing.                                                                               |
| [`src/data/`](../../src/data/)                           | The data layer: `select-data-layer.ts`, the event bus, error types, pagination, and the implementations below.           |
| `src/data/web/`                                          | `WebDataLayer` (matrix-js-sdk) + its collaborators (search, shields, crypto engine, crypto-store locks, audit recorder). |
| `src/data/tauri/`                                        | `TauriDataLayer` — the TS shim over the Rust bridge + the DTO-parity test.                                               |
| `src/data/in-memory-data-layer.ts`, `src/data/e2e/`      | The seeded in-memory layer (dev + e2e; DCE'd from prod).                                                                 |
| [`src/data/__contract__/`](../../src/data/__contract__/) | The cross-layer contract suite.                                                                                          |
| [`src/hooks/`](../../src/hooks/)                         | TanStack Query hooks — the only thing components call.                                                                   |
| [`src/components/`](../../src/components/)               | UI, grouped by area (auth, rooms, messages, spaces, members/admin, primitives).                                          |
| [`src/lib/`](../../src/lib/)                             | Cross-cutting: runtime config, the query client + event→invalidation wiring, logging, SSO helpers, RBAC/format utils.    |
| `src/styles/`                                            | Tailwind + global CSS.                                                                                                   |

## `src-tauri/` (native)

| Path                                                       | What it is                                                       |
| ---------------------------------------------------------- | ---------------------------------------------------------------- |
| [`src-tauri/src/commands/`](../../src-tauri/src/commands/) | The ~82 `#[tauri::command]` functions, by area.                  |
| `src-tauri/src/state.rs`                                   | `AppState` + the session lifecycle (generation-guarded install). |
| `src-tauri/src/crypto.rs`                                  | Persistent session (keychain / temp file) + device-id reuse.     |
| `src-tauri/src/dto.rs`                                     | serde DTO mirrors (`camelCase`), parity-gated against TS.        |
| `src-tauri/src/bridge.rs`                                  | The sync loop + Tauri event forwarding.                          |
| `src-tauri/src/error.rs`                                   | SDK/HTTP → typed `AppError` mapping.                             |
| `src-tauri/src/lib.rs`                                     | Command registration + app setup.                                |

## `packages/contracts/src/` (the contract)

| Path                                                                                 | What it is                                                                  |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| [`packages/contracts/src/data-layer.ts`](../../packages/contracts/src/data-layer.ts) | `MatrixDataLayer` — the interface every layer implements.                   |
| [`packages/contracts/src/dtos/`](../../packages/contracts/src/dtos/)                 | The DTOs: auth, rooms, spaces, timeline, admin, search, push, page, errors. |
| `packages/contracts/src/audit.ts`, `events.ts`, `search/`                            | Audit schema, data-layer event types, search query model.                   |

## `docs/`

| Path                                                                                           | What it is                                                                      |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [`docs/architecture/`](.)                                                                      | This folder — how the system is built and why.                                  |
| [`docs/ROADMAP.md`](../ROADMAP.md)                                                             | Canonical status/tracker.                                                       |
| [`docs/data-at-rest-posture.md`](../data-at-rest-posture.md)                                   | The governing IL‑4 at-rest decision.                                            |
| [`docs/crypto-store-at-rest-decision.md`](../crypto-store-at-rest-decision.md)                 | The browser crypto-store carve-out.                                             |
| [`docs/crypto-recovery-and-archival-decision.md`](../crypto-recovery-and-archival-decision.md) | Admin-mediated recovery + the archival member.                                  |
| [`docs/audit-trail-architecture.md`](../audit-trail-architecture.md)                           | The audit record-of-record.                                                     |
| [`docs/security-scanning.md`](../security-scanning.md)                                         | Supply-chain / CVE posture.                                                     |
| [`docs/go-live.md`](../go-live.md)                                                             | Deployment handoff guide.                                                       |
| [`docs/tauri-spike.md`](../tauri-spike.md)                                                     | Native foundation spike notes.                                                  |
| [`docs/implementation-inventory.md`](../implementation-inventory.md)                           | **Superseded** — a historical pre-build plan (kept as a drift cautionary tale). |
