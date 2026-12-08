# Architecture

This folder explains **how AstroNote is built and why** — the structure, the data
flow, the invariants, and the reasoning behind the big decisions. It is written
to survive: it deliberately does **not** enumerate every method, component, or
file, because a hand-maintained mirror of typed, contract-tested code always
drifts (see the superseded [`../implementation-inventory.md`](../implementation-inventory.md)
for proof). For anything that _can_ drift, this doc points at the living source
of truth instead.

## What AstroNote is

AstroNote is a **Matrix client for an IL‑4 / CUI DoD secure-messaging posture**. It
speaks the [Matrix](https://spec.matrix.org/) protocol to a Synapse homeserver,
with **end-to-end encryption on by default**. It ships as both a **web app** and
a **native desktop app** (Tauri), from a single React codebase, by putting every
backend interaction behind **one typed contract** with three interchangeable
implementations.

The defining constraint is the **data-at-rest posture** (["protect at rest, not
store nothing"](../data-at-rest-posture.md)): the browser holds CUI and
credentials in memory only; the native app may persist, protected by the OS
keychain / full-disk encryption. Nearly every architectural choice traces back
to that line.

## The one big idea: one contract, three data layers

Everything the UI needs from a backend is expressed as a single interface —
[`packages/contracts/src/data-layer.ts`](../../packages/contracts/src/data-layer.ts) (`MatrixDataLayer`,
~88 methods). The React app is written **only** against that interface and never
imports a Matrix SDK directly. At boot, `selectDataLayer` picks one concrete
implementation:

| Layer                   | Backs it with                                    | Used for                                              |
| ----------------------- | ------------------------------------------------ | ----------------------------------------------------- |
| **`WebDataLayer`**      | `matrix-js-sdk` (memory store, IndexedDB crypto) | the browser deploy                                    |
| **`TauriDataLayer`**    | `matrix-rust-sdk` over Tauri IPC                 | the native desktop app                                |
| **`InMemoryDataLayer`** | a seeded fake, no network                        | dev + Playwright e2e (dead-code-eliminated from prod) |

The three are kept honest against each other by an **executable contract suite**
([`src/data/__contract__/`](../../src/data/__contract__/)) that runs the same
behavioral assertions across implementations. This is why the same UI, hooks,
and tests work on web and native unchanged. → [data-layer.md](data-layer.md)

```
                         React UI  (components + hooks)
                                │  depends ONLY on the interface
                                ▼
                     MatrixDataLayer  (packages/contracts/src/data-layer.ts)
              ┌─────────────────┼──────────────────┐
              ▼                 ▼                  ▼
        WebDataLayer      TauriDataLayer     InMemoryDataLayer
       (matrix-js-sdk)   (IPC → Rust →       (seeded fake,
        MemoryStore +     matrix-rust-sdk)    dev/e2e only)
        IndexedDB crypto        │
              │                 ▼
              │           src-tauri/  (Rust: commands, AppState,
              │            sync bridge, sqlite crypto store)
              ▼                 ▼
                    Synapse homeserver  (Matrix C-S API, E2EE)
                                │
                                ▼   (server-side, separate trust domain)
                 SIEM / WORM audit  +  compliance archival bot
```

## Tech stack

- **Frontend:** React + TypeScript, [TanStack Query](https://tanstack.com/query)
  (server-state/cache over the data layer), TanStack Virtual (list windowing),
  Radix UI primitives, Tailwind, Vite.
- **Web backend:** `matrix-js-sdk` with a memory sync store + WASM Rust crypto.
- **Native:** Tauri v2 + `matrix-rust-sdk` 0.17 / `matrix-sdk-ui` (Rust),
  reached from TS via `@tauri-apps/api` `invoke`.
- **Compliance archival:** a standalone Node service ([`archival-bot/`](../../archival-bot/))
  using `matrix-bot-sdk` + the official rust-sdk crypto.
- **Quality:** Vitest (+ `fast-check` property tests), Playwright (three e2e
  projects), `knip` (dead code), CycloneDX (SBOM), osv-scanner/Trivy (CVEs).

## Read next

- **[data-layer.md](data-layer.md)** — the core pattern: the contract, the three
  implementations, `selectDataLayer`, DTOs, the event bus, the contract suite.
- **[frontend.md](frontend.md)** — the React app: boot sequence, config, the
  query/hook seam, components, the Shell.
- **[native.md](native.md)** — the Tauri/Rust layer: the IPC bridge, `AppState`,
  the session lifecycle, the sync forwarder, DTO parity.
- **[e2ee-and-data-at-rest.md](e2ee-and-data-at-rest.md)** — encryption, the
  invisible-key UX, recovery, and how the IL‑4 at-rest posture shapes storage.
- **[testing-and-ci.md](testing-and-ci.md)** — the test pyramid (unit → contract
  → e2e → live verification) and the CI gates.
- **[repository-map.md](repository-map.md)** — a directory-by-directory guide.

## Living sources of truth (these can't drift — trust them over any prose)

- **The contract:** [`packages/contracts/src/data-layer.ts`](../../packages/contracts/src/data-layer.ts)
  plus the DTOs in [`packages/contracts/src/`](../../packages/contracts/src/).
- **Contract behavior:** [`src/data/__contract__/`](../../src/data/__contract__/).
- **Status / roadmap:** [`docs/ROADMAP.md`](../ROADMAP.md).
- **Ratified decisions:** the design docs in [`docs/`](../) — data-at-rest,
  audit-trail, crypto-recovery-and-archival, crypto-store-at-rest,
  security-scanning.
