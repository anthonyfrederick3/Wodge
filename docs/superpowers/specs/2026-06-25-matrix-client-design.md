# Matrix Client — Design Spec

**Status:** Revised after architectural review
**Date:** 2026-06-25 (rev 2)
**Author:** Tomas Pinal (via collaborative brainstorming)

**Rev 2 changes:** Dual data layer architecture (Tauri+`matrix-rust-sdk` on mobile, `matrix-js-sdk` PWA on web) replaces the original single-Rust-core design after review caught the web target's incompatibility with a Rust-only runtime. Build profile clarified as runtime config (single binary per platform). Sliding Sync (MSC3575) made non-optional given DoD-scale federation. Scale-aware design concerns added throughout.

## Table of Contents

1. [Overview and Goals](#1-overview-and-goals)
2. [Stack Decisions](#2-stack-decisions)
3. [High-Level Architecture](#3-high-level-architecture)
4. [Project Structure](#4-project-structure)
5. [Testing Strategy](#5-testing-strategy)
6. [Data Layer Contract](#6-data-layer-contract)
7. [Data Flow](#7-data-flow)
8. [Auth, Identity, and Invisible E2EE](#8-auth-identity-and-invisible-e2ee)
9. [Admin Tools, Audit, and Org Manageability](#9-admin-tools-audit-and-org-manageability)
10. [Responsive Layout Strategy](#10-responsive-layout-strategy)
11. [Push Notifications and Sync Resilience](#11-push-notifications-and-sync-resilience)
12. [Search Architecture](#12-search-architecture)
13. [Error Handling and Observability](#13-error-handling-and-observability)
14. [Build, Distribution, and CTF Posture](#14-build-distribution-and-ctf-posture)
15. [MVP Scope and Deferrals](#15-mvp-scope-and-deferrals)
16. [Glossary](#16-glossary)

---

## 1. Overview and Goals

A cross-platform Matrix chat client with two primary access paths: **web (PWA) for users on org-issued laptops** — the majority — and **native mobile (iOS, Android) for users on org-managed phones**. Designed for DoD-scale deployments where a single homeserver may carry 100k–500k users and federate across services. Designed to be secure, easy to use, and to ship through both commercial app stores and an internal "ATO'd code pipeline" that issues a Certificate to Field (CTF) authorizing use in IL-4 (and potentially higher) DoD environments.

### Primary goals

- **Web-first access via PWA.** "Just navigate to a URL" works on whatever the org issues — no install, no admin rights, no MDM packaging required for the laptop population. PWA install for users who want home-screen mobile access.
- **Native mobile for the minority who use it.** Tauri + `matrix-rust-sdk` on iOS and Android — full battery and Tantivy search advantages for users on managed phones.
- **Secure by design.** Server-side trust boundary; access tokens and recovery secrets are never exposed through UI components or the `MatrixDataLayer` contract (mobile keeps them in Rust; web keeps them in module-scoped state inside `WebDataLayer`); tamper-evident audit; no user-visible cryptography; strict Content Security Policy and XSS hardening enforced on the web build.
- **Easy to use.** No recovery phrases, no key management, no scary crypto language. Federated rooms work invisibly. Joining a room shows historical messages when possible; degrades gracefully when not.
- **Strong chat management.** First-class room and Space administration, friendly RBAC, audit trail, configurable org policy.
- **Responsive across form factors.** Phone, tablet, and desktop browser in both portrait and landscape, with one UI codebase and reusable components.
- **Heavily reusable components.** Domain components are layout-agnostic and data-layer-agnostic; layout components decide arrangement; container queries handle component-internal adaptation.
- **Intuitive code structure.** Symmetric folder layout (`components/X` mirrors `hooks/X`); colocated tests; small, well-bounded modules.
- **One artifact per platform, runtime-configured.** Same binary in commercial app stores and ATO'd environments — behavior shaped by runtime config (compiled-in defaults overridden by MDM-distributed config or `.well-known/matrix/client`).
- **Sliding Sync (MSC3575) on both data layers.** Non-optional at the scale this client targets.

### Non-goals (MVP)

- Server-level administration (separate admin app, post-MVP).
- Voice/video calls.
- Multi-account / multi-server in one app.
- Desktop binaries (Tauri supports them; out of MVP scope — desktop users access via web).
- File OCR / PDF text extraction in search.
- Server-side `/search` API as a fallback for deep history (MVP search is local-only on both data layers: Tantivy index on mobile, IndexedDB-backed token index on web — neither hits Matrix `/search`).
- A single Rust-core-to-WASM unified data layer (reviewed and rejected in favor of dual layer; see Section 2).

### Background context (recorded for downstream decisions)

- **Deployment scale.** Per-server end-strength on the order of 100k–500k users (service-level deployments), with federation across services. This is not "small org chat" — it is military-grade federated chat. Sliding Sync, scale-aware budgets, and dual-layer perf tuning are required, not optional.
- **Access constraints.** Org-issued devices vary: most users have a laptop with a managed browser and no install rights; a minority access via MDM-managed mobile phones. Some users have neither org cell service nor org-WiFi-eligible phones, meaning a browser URL on their laptop is their only path. The web client must be production-quality, not a fallback.
- **CTF pipeline.** Deployment in IL-4 environments handled via the organization's ATO'd CI pipeline that issues a CTF. Hardened homeserver and infrastructure live within the ATO'd boundary; the client itself does not pursue an independent ATO. Same artifact ships to commercial app stores AND ATO'd environments.
- **AI-assisted development.** Milestone/ticket/MVP gating with human PR review on every merge. Codex handles Rust-side implementation; reviewer ensures quality. TypeScript/React side reviewed equally.

---

## 2. Stack Decisions

### Shared across platforms

| Concern               | Decision                                     | Rationale                                                                                                               |
| --------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Frontend framework    | **React 19 + TypeScript**                    | Largest component/library ecosystem (Radix, shadcn-style); strongest AI-assistance quality; clearest folder conventions |
| View-state cache      | **TanStack Query**                           | Cache invalidation, optimistic updates, error states idiomatic; works identically against either data layer             |
| UI state              | **Zustand**                                  | Lightweight, for ephemeral UI state (selected pane, modals, theme)                                                      |
| Styling               | **Tailwind CSS + CSS variables for theming** | Matches the CSS-media-query mental model; small bundles; design tokens override per org                                 |
| Component primitives  | **Radix UI (headless, accessible)**          | Best-in-class accessibility primitives; un-styled so design system layered on top                                       |
| Frontend tests        | **Vitest + React Testing Library**           | Modern Jest-replacement; co-located tests; fast                                                                         |
| Property tests (JS)   | **fast-check**                               | For data-layer arg validation, parsers, reducers                                                                        |
| Mutation testing (JS) | **Stryker**                                  | Quality lie-detector on critical modules                                                                                |
| End-to-end            | **Playwright**                               | Run against web build; smoke specs run identically against mobile in WebView dev mode                                   |
| Build (frontend)      | **Vite**                                     | Fast dev server; emits the web bundle; emits the asset bundle Tauri loads on mobile                                     |
| Sync protocol         | **Sliding Sync (MSC3575)**                   | Required at this scale on both data layers; classic `/sync` is not viable                                               |

### Mobile data layer (iOS, Android via Tauri)

| Concern                 | Decision                                                  | Rationale                                                                            |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Cross-platform runtime  | **Tauri 2**                                               | Native binaries for iOS and Android; Rust-native; small surface                      |
| Matrix SDK              | **`matrix-rust-sdk`**                                     | Battery-friendly E2EE crypto (vodozemac native), fast sync parsing, Tantivy-friendly |
| Rust unit/integration   | **`cargo test` with `#[cfg(test)]` + `tests/`**           | Standard Rust; `matrix-sdk-test` for SDK fixtures                                    |
| Property tests (Rust)   | **proptest**                                              | DTO serde, query parser, audit payload builders                                      |
| Mutation testing (Rust) | **cargo-mutants**                                         | Critical modules in CI                                                               |
| Rust coverage           | **cargo-llvm-cov**                                        | Emits `lcov.info`; CI ingests it alongside Vitest's                                  |
| Search index            | **Tantivy** (native only)                                 | Rust full-text search; fast; in-process; well-maintained                             |
| Storage                 | **`sled` + `sqlite` for state; Tantivy for search index** | All embedded; encrypted at rest with OS-keystore-derived key                         |
| Push transport          | **APNS / FCM via Sygnal push gateway**                    | Standard Matrix mobile push                                                          |
| Build                   | **Tauri CLI + cargo (mobile targets)**                    | Emits `.ipa` / `.aab` artifacts                                                      |

### Web data layer (browser PWA)

| Concern        | Decision                                                   | Rationale                                                                                                                                                                 |
| -------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime        | **Browser** (Chromium, Edge, Firefox, Safari modern)       | No install required — fits "JUST what the org issues" constraint                                                                                                          |
| Matrix SDK     | **`matrix-js-sdk`** with `matrix-sdk-crypto-wasm` for E2EE | Battle-tested at millions-of-users scale (Element Web); E2EE perf is on par with native Rust because crypto is the same vodozemac code compiled to WASM                   |
| Storage        | **`matrix-js-sdk` IndexedDB store**                        | Mature; decade-tested at scale                                                                                                                                            |
| Search         | **`matrix-js-sdk` search + small client-side index**       | Tantivy doesn't WASM cleanly; web uses simpler index for MVP — acceptable for typical browser-tab session sizes                                                           |
| Push transport | **Web Push (VAPID) via service worker**                    | Standard PWA push                                                                                                                                                         |
| Service worker | **`public/sw.js`** — _deferred to M6 (push)_               | Would receive Web Push / show OS notifications. Not present yet: IL-4 forbids caching at rest, so M3 ships no SW; if added for push it must never cache API/media/secrets |
| PWA shell      | **Web App Manifest only (no offline cache)** _(revised)_   | Installable on iOS 16.4+/Android/desktop. Original plan was manifest + SW offline cache; revised to manifest-only for IL-4 — install-only, not offline-capable            |
| Build          | **Vite production build → static bundle**                  | Hosted in org environment / CDN                                                                                                                                           |

### Architecture: dual data layer behind a shared interface

The Matrix data layer is abstracted behind a single TypeScript interface, `MatrixDataLayer`, defined in `shared-types/data-layer.ts`. Two implementations satisfy it:

- **`TauriDataLayer`** — used on mobile. Calls Tauri `invoke`/`listen`; underneath, the Rust core owns the `matrix-rust-sdk` instance, Tantivy index, sled/sqlite storage, push registration, and audit emission. DTOs cross the IPC boundary as serialized JSON.
- **`WebDataLayer`** — used in browsers. Wraps `matrix-js-sdk` (with `matrix-sdk-crypto-wasm` for E2EE) and produces DTOs matching the same shapes. Uses IndexedDB for storage and the service worker for push.

The data layer is selected at boot:

```ts
const dataLayer: MatrixDataLayer = window.__TAURI__ ? new TauriDataLayer() : new WebDataLayer();
```

UI never branches on platform. All components, hooks, error handling, layout, audit emission, admin UI, and search UI consume `MatrixDataLayer` identically. The seam is one interface.

### What this architecture buys

- **Web works without install** on any modern browser — matches the deployment reality of "laptop with managed browser, no admin rights."
- **Mobile gets full Rust SDK perf** — battery, search, sync parsing all use native code paths.
- **E2EE crypto is the same vodozemac code** on both platforms (native Rust on mobile, WASM on web). The biggest Rust perf win is preserved everywhere.
- **One UI codebase, one DTO contract, one design system.** Component reuse is total.
- **Production-proven at scale.** Element themselves use this exact split (Element X mobile + Element Web) at the millions-of-users scale this client is designed for.

### Trade-offs explicitly accepted

- **Two data-layer implementations to keep aligned.** The `MatrixDataLayer` interface is the contract; any PR that adds or changes a method touches both implementations or fails review.
- **Mobile gets Tantivy; web does not.** Web search uses `matrix-js-sdk`'s search facilities + a small client-side index. Acceptable for typical browser sessions; documented as the lower-tier search target. Tantivy-in-WASM is a future investigation.
- **Mobile and web feature parity is enforced by the interface; runtime parity for new features may lag by one milestone** if a feature requires platform-specific work. The UI hides what the active data layer doesn't yet implement via a `capabilities` flag.

---

## 3. High-Level Architecture

### Runtime topology

```
                ┌──────────────────────────────────────────┐
                │   React UI (shared across platforms)     │
                │   • Components render from TanStack       │
                │     Query caches                          │
                │   • Hooks consume MatrixDataLayer         │
                │   • UI state in Zustand                   │
                └──────────────────┬───────────────────────┘
                                   │ calls
                                   ▼
                ┌──────────────────────────────────────────┐
                │   MatrixDataLayer interface              │
                │   (TypeScript, in shared-types/)         │
                │   • listRooms, getRoom, sendMessage,     │
                │     search, listMembers, …               │
                │   • emits typed events to subscribers    │
                │   • returns shared DTO types             │
                └─────────┬───────────────────────┬────────┘
                          │                       │
            ┌─────────────▼─────────┐   ┌─────────▼──────────────┐
            │  TauriDataLayer       │   │  WebDataLayer          │
            │  (mobile)             │   │  (browser)             │
            │                       │   │                        │
            │  Tauri invoke/listen  │   │  matrix-js-sdk         │
            │       ↓ IPC           │   │   + matrix-sdk-crypto- │
            │  Rust core            │   │     wasm (E2EE)        │
            │   matrix-rust-sdk     │   │   + IndexedDB store    │
            │   Sliding Sync client │   │   + Sliding Sync       │
            │   Tantivy index       │   │   + service worker     │
            │   sled + sqlite store │   │     for Web Push       │
            │   Audit emitter       │   │   Audit emitter (JS)   │
            │   Push registration   │   │                        │
            └──────────┬────────────┘   └─────────┬──────────────┘
                       │                          │
                       ▼                          ▼
              TLS to homeserver         TLS to homeserver
              APNS/FCM via Sygnal       Web Push (VAPID)
```

### Key architectural rules

1. **`MatrixDataLayer` is the contract.** All UI consumes it identically across platforms. UI never branches on platform. The data layer is selected once at boot.
2. **DTOs are defined in `shared-types/`** as TypeScript interfaces. The Rust core's `serde` output for the Tauri data layer must match these shapes (verified via `specta` and contract tests). The web data layer produces them directly.
3. **One interface change ≙ two implementation changes.** A PR that adds or modifies a `MatrixDataLayer` method must update both `TauriDataLayer` and `WebDataLayer` or fail review.
4. **Sliding Sync (MSC3575) on both data layers.** Classic `/sync` is not a fallback — at this scale it does not work. If the configured homeserver doesn't natively support Sliding Sync, the deployment runs the standalone Sliding Sync proxy.
5. **Feature-organized symmetric folders.** `components/X` mirrors `hooks/X`. Components live together in `components/`; hooks live together in `hooks/`. Routes are thin glue.
6. **CTF posture is baked into both build targets**, not added later.

> Note on TypeScript generation for the Tauri layer: `specta` (with `tauri-specta`) is the primary tool to verify Rust DTOs match the shared TypeScript interface. If a specific DTO proves incompatible with `specta`, `ts-rs` is the documented fallback. The contract is the TS interface in `shared-types/`; Rust conforms to it.

---

## 4. Project Structure

```
chat/
├── src-tauri/                  # Rust core (mobile data layer backing)
│   ├── src/
│   │   ├── main.rs             # Tauri entrypoint, command/event registration
│   │   ├── matrix/             # matrix-rust-sdk wrappers
│   │   │   ├── session.rs      # login/auth, key backup, restore
│   │   │   ├── sync.rs         # Sliding Sync loop, room/timeline state
│   │   │   ├── rooms.rs        # room queries, joins, leaves
│   │   │   ├── messages.rs     # send, edit, redact, reactions
│   │   │   ├── spaces.rs       # space hierarchy queries
│   │   │   ├── search/         # Tantivy schema, indexing, query parser
│   │   │   ├── admin.rs        # power-levels, kicks, bans, redactions
│   │   │   └── push.rs         # Sygnal/APNS/FCM registration
│   │   ├── ipc/
│   │   │   ├── commands.rs     # #[command] public API
│   │   │   ├── events.rs       # typed event payloads emitted to JS
│   │   │   ├── models.rs       # serde DTOs matching shared-types/ interface
│   │   │   └── errors.rs       # AppError, AppErrorCode
│   │   ├── audit/              # audit emitter + schema + sinks
│   │   ├── log/                # structured logger + scrubber
│   │   ├── store/              # sled / sqlite wrappers (encrypted at rest)
│   │   └── config.rs           # runtime config loader
│   ├── config-templates/       # example configs for deployers
│   │   ├── commercial.toml
│   │   └── managed.toml
│   ├── tests/                  # Rust integration tests
│   └── Cargo.toml
│
├── src/                        # React UI (shared across both platforms)
│   ├── main.tsx
│   ├── app/                    # routing, providers, error boundaries
│   │
│   ├── data/                   # MatrixDataLayer implementations
│   │   ├── data-layer.ts       # picks Tauri or Web at boot
│   │   ├── tauri/
│   │   │   ├── TauriDataLayer.ts        # implements MatrixDataLayer via invoke/listen
│   │   │   ├── TauriDataLayer.test.ts
│   │   │   └── event-router.ts          # routes Tauri events to data layer subscribers
│   │   └── web/
│   │       ├── WebDataLayer.ts          # implements MatrixDataLayer via matrix-js-sdk
│   │       ├── WebDataLayer.test.ts
│   │       ├── adapters/                # matrix-js-sdk → DTO mappers
│   │       ├── store-config.ts          # IndexedDB store setup
│   │       └── sliding-sync.ts          # MSC3575 client config
│   │
│   ├── components/             # ONE home for every component
│   │   ├── primitives/         # Button, Input, Modal, Sheet, Toast, Avatar
│   │   ├── layout/             # AppShell, ThreePane, TwoPane, NavRail,
│   │   │                       # BottomTabs, StackRouter, Drawer, Sheet,
│   │   │                       # SafeArea
│   │   ├── auth/               # LoginForm, SSOButton, ServerPicker
│   │   ├── rooms/              # RoomList, RoomHeader, MessageList, Composer,
│   │   │                       # MessageBubble, ReactionPicker, TypingIndicator
│   │   ├── spaces/             # SpaceTree, SpaceHeader, SpaceMemberPanel
│   │   ├── dm/                 # DMList, DMItem
│   │   ├── search/             # SearchBar, SearchResults, SearchFilters
│   │   └── admin/              # MemberList, MemberRowMenu, RoleSelector,
│   │                           # BanList, RedactDialog, ConfirmDangerDialog,
│   │                           # RoomSettingsPanel, SpaceSettingsPanel,
│   │                           # AuditLogView, PermissionMatrix
│   │
│   ├── hooks/                  # mirrors components/ structure
│   │   ├── auth/
│   │   ├── rooms/
│   │   ├── spaces/
│   │   ├── search/
│   │   ├── admin/
│   │   └── layout/             # useBreakpoint, useOrientation
│   │
│   ├── routes/                 # page-level wiring only
│   │
│   ├── lib/
│   │   ├── query.ts            # TanStack Query client + central event router
│   │   ├── responsive.ts       # breakpoint definitions
│   │   ├── error-presentation.ts  # error-code → UI presentation switch
│   │   ├── retry.ts            # retry policy applied by data layers
│   │   └── log.ts              # frontend structured logger + scrubber
│   │
│   ├── test-utils/             # shared test helpers
│   │   ├── render.tsx          # renders with providers
│   │   ├── data-layer-mock.ts  # in-memory MatrixDataLayer for tests
│   │   └── fixtures/           # stable DTO fixtures
│   │
│   └── styles/                 # Tailwind base + design tokens
│
├── shared-types/               # the data layer contract
│   ├── data-layer.ts           # MatrixDataLayer interface
│   ├── dtos/                   # DTO type definitions
│   └── events.ts               # event type definitions
│
├── public/
│   ├── sw.js                   # web push service worker (PWA)
│   ├── manifest.webmanifest    # PWA manifest
│   └── icons/
│
├── e2e/                        # Playwright specs
│   ├── playwright.config.ts
│   └── specs/
│
├── docs/
│   └── superpowers/specs/      # design docs (this file)
│
├── .github/workflows/          # CI pipeline
├── vite.config.ts              # web bundle config; also produces Tauri's UI bundle
├── package.json
└── README.md
```

### Folder discipline rules

1. **Symmetric mirror.** `components/X/Y.tsx` corresponds to `hooks/X/useY.ts`. Same path, swap prefix.
2. **`primitives/` is the only cross-domain components folder.** Domain folders (`rooms/`, `admin/`, etc.) import from `primitives/` but never from a sibling domain folder.
3. **`layout/` decides arrangement; domain components stay layout-agnostic.**
4. **`routes/` is glue, never logic.** No data fetching, no business rules in routes.
5. **No barrel re-exports across features.** Each component imported by its full path.
6. **The data layer is selected only in `src/data/data-layer.ts`.** No other file branches on `window.__TAURI__`. Components, hooks, routes, and tests work against the `MatrixDataLayer` interface only.
7. **`shared-types/` has no runtime code.** Pure type definitions. Both data layers depend on it; it depends on nothing.

---

## 5. Testing Strategy

### Targets

- **Line and branch coverage: 100% across all production code**, with documented `/* istanbul ignore */` and `#[cfg(not(test))]` comments only on code that the type system or runtime invariants prove unreachable.
- **Mutation score: ≥ 80%** on critical modules:
  - Rust: `src-tauri/src/ipc/`, `src-tauri/src/audit/`, `src-tauri/src/matrix/messages.rs`, `src-tauri/src/matrix/admin.rs`
  - TypeScript: `src/data/tauri/`, `src/data/web/`, `src/data/__contract__/`, `src/lib/`, `src/components/primitives/`, `src/hooks/`, `shared-types/search/query-parser.ts`
- **Pipeline floor: 80%** (organization's CTF requirement) — design for 100% so the floor is comfortably exceeded.

### Discipline

- Every test starts from "what could go wrong here?" — empty/null inputs, unicode, malformed events, network timeouts, permission denials, expired tokens, federation glitches, race conditions. Happy path is a single assertion at the end, not the focus.
- **Property-based testing** on the data-layer seams and parsers: `proptest` on Rust DTO serde roundtrips, search query parsing, audit payload builders, push payload shapers; `fast-check` on `MatrixDataLayer` argument validation, breakpoint logic, message-grouping reducers, `lib/retry.ts` backoff math.
- **Mutation testing** runs on changed files in PR CI, full pass nightly. Surviving mutants block merge unless documented as equivalent.
- **PR template includes an edge-case checklist** that reviewers verify against the diff.

### Layout

```
# Co-located on both sides

src/components/primitives/Button.tsx
src/components/primitives/Button.test.tsx

src/hooks/rooms/useTimeline.ts
src/hooks/rooms/useTimeline.test.ts

src-tauri/src/matrix/messages.rs       # #[cfg(test)] mod tests at bottom
src-tauri/tests/matrix_sync.rs         # integration tests, separate crate

src/test-utils/                        # render helpers, IPC mocks, fixtures
src-tauri/tests/common/                # test homeserver + SDK mocks

e2e/specs/                             # Playwright at project root
```

### What each layer tests

| Layer                         | Scope                                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rust unit                     | DTO mappings, search query building, audit emitter logic, push payload shaping, error mapping                                                                                   |
| Rust integration              | Full SDK flows against `matrix-sdk-test`'s mock; Sliding Sync, send, key restore, federation edges                                                                              |
| TauriDataLayer unit           | Translation between `MatrixDataLayer` calls and Tauri `invoke`/`listen`; event routing                                                                                          |
| WebDataLayer unit             | Translation between `MatrixDataLayer` calls and `matrix-js-sdk`; adapter mappers to DTO shapes                                                                                  |
| **Data-layer contract tests** | Shared test suite that asserts `TauriDataLayer` and `WebDataLayer` produce identical DTOs from identical inputs. Runs against both implementations with mocked underlying SDKs. |
| React unit (components)       | Render variants, interactions with mocked `MatrixDataLayer`                                                                                                                     |
| React unit (hooks)            | `useTimeline`, `useSearch`, etc., with mocked `MatrixDataLayer`                                                                                                                 |
| E2E (web)                     | Sign-in → join room → send message → search → admin action (smoke critical paths) against a real test homeserver                                                                |
| E2E (mobile)                  | Same flows run against a Tauri dev build in headless WebView (best-effort in MVP); `tauri-driver` integration is post-MVP                                                       |

### Explicitly out of MVP testing

- APNS / FCM push delivery end-to-end (requires real cert and provisioning) — manual smoke test on real devices.
- Service worker push delivery end-to-end (requires VAPID + real browser permission grants) — manual smoke test in real browsers.
- Native plugin code paths (`tauri-plugin-keychain`, etc.) — manual on-device.
- Full cross-platform E2E parity via `tauri-driver` — Playwright web build is the MVP E2E surface; mobile uses dev WebView smoke specs.

### Coverage exclusions (documented in tool config)

- Tauri runtime bootstrap (`main.rs` startup)
- E2E specs themselves
- Push delivery paths requiring live infrastructure
- Tauri command attribute macros
- `public/sw.js` service worker — _not present on web yet_ (deferred to M6/push; M3 ships a manifest-only PWA per IL-4). When added it'll be covered by integration runs, excluded from unit coverage.
- `matrix-js-sdk` itself (third-party; not subject to our coverage)
- `matrix-rust-sdk` itself (third-party)

Exclusions live in the `cargo-llvm-cov` config and `vitest.config.ts`, with rationale in `docs/testing.md`.

### Contract test discipline

The data-layer contract tests are the single most important enforcement of the "two implementations, one contract" rule. They live in `src/data/__contract__/` and are parameterized over both implementations:

```ts
describe.each([
  ["Tauri", () => new TauriDataLayer(mockedInvoke, mockedListen)],
  ["Web", () => new WebDataLayer(mockedJsSdk)],
])("%s data layer", (name, makeLayer) => {
  // identical assertions for every contract method
});
```

A new method in `MatrixDataLayer` must have a contract test before either implementation is merged.

### Quality enforcement

- New-code coverage gate on PRs: **≥ 85%** to keep rolling total above the 80% pipeline floor.
- Coverage reports emitted in `lcov.info` (both languages); CI artifact-publishes them. Integration with the organization's CTF pipeline endpoint is a deployment-time configuration handled in M7, not a design unknown.

---

## 6. Data Layer Contract

The `MatrixDataLayer` interface in `shared-types/data-layer.ts` is the contract every UI component depends on. Both `TauriDataLayer` and `WebDataLayer` implement it. The UI does not know which implementation is active.

### Interface shape

```ts
// shared-types/data-layer.ts
export interface MatrixDataLayer {
  // ─── Auth ─────────────────────────────────────────────────────────
  discoverHomeserver(host: string): Promise<ServerInfoDTO>;
  loginPassword(server: string, username: string, password: string): Promise<SessionDTO>;
  loginSsoStart(server: string): Promise<SsoFlowDTO>;
  loginSsoComplete(state: string, code: string): Promise<SessionDTO>;
  logout(): Promise<void>;
  currentSession(): Promise<SessionDTO | null>;

  // ─── Rooms / Spaces / DMs ────────────────────────────────────────
  listSpaces(cursor: string | null, limit: number): Promise<Page<SpaceDTO>>;
  getSpaceTree(spaceId: string): Promise<SpaceTreeDTO>;
  listRooms(filter: RoomFilter, cursor: string | null, limit: number): Promise<Page<RoomDTO>>;
  getRoom(roomId: string): Promise<RoomDetailDTO>;
  listDms(cursor: string | null, limit: number): Promise<Page<RoomDTO>>;
  createDm(userId: string): Promise<RoomDTO>;
  joinRoom(idOrAlias: string): Promise<RoomDTO>;
  leaveRoom(roomId: string): Promise<void>;

  // ─── Timeline / messages ─────────────────────────────────────────
  getTimeline(roomId: string, before: string | null, limit: number): Promise<TimelineDTO>;
  sendMessage(roomId: string, content: SendContentDTO, txnId: string): Promise<EventDTO>;
  editMessage(eventId: string, content: SendContentDTO): Promise<EventDTO>;
  redactMessage(eventId: string, reason: string | null): Promise<void>;
  addReaction(eventId: string, emoji: string): Promise<void>;
  removeReaction(eventId: string, emoji: string): Promise<void>;
  markRead(roomId: string, eventId: string): Promise<void>;

  // ─── Search ───────────────────────────────────────────────────────
  search(query: SearchQueryDTO, cursor: string | null, limit: number): Promise<Page<SearchHitDTO>>;

  // ─── Admin ────────────────────────────────────────────────────────
  listMembers(roomId: string, cursor: string | null, limit: number): Promise<Page<MemberDTO>>;
  getPowerLevels(roomId: string): Promise<PowerLevelsDTO>;
  setPowerLevel(roomId: string, userId: string, level: number): Promise<void>;
  kickMember(roomId: string, userId: string, reason: string | null): Promise<void>;
  banMember(roomId: string, userId: string, reason: string | null): Promise<void>;
  unbanMember(roomId: string, userId: string): Promise<void>;
  redactEvent(roomId: string, eventId: string, reason: string | null): Promise<void>;
  getAuditLog(
    roomId: string | null,
    cursor: string | null,
    limit: number,
  ): Promise<Page<AuditEntryDTO>>;

  // ─── Push ─────────────────────────────────────────────────────────
  // Each data layer internally acquires the right transport
  // (APNS/FCM via tauri-plugin-push on mobile; Web Push via service worker
  // on web) and registers with the homeserver's Sygnal endpoint.
  enablePush(): Promise<PushStatusDTO>;
  disablePush(): Promise<void>;
  pushStatus(): Promise<PushStatusDTO>;

  // ─── Capabilities (what this data layer supports) ────────────────
  capabilities(): Capabilities;

  // ─── Event subscriptions ─────────────────────────────────────────
  subscribe<T extends DataLayerEvent["type"]>(
    event: T,
    handler: (e: EventByType<T>) => void,
  ): Unsubscribe;
}

// Helper type that picks the variant matching the type tag.
type EventByType<T extends DataLayerEvent["type"]> = Extract<DataLayerEvent, { type: T }>;

export type Capabilities = {
  tantivySearch: boolean; // true on Tauri, false on Web
  nativePush: boolean; // true on Tauri (APNS/FCM), false on Web (uses Web Push)
  backgroundSync: boolean; // true on Tauri (BGTask), false on Web (service worker only)
  fileSystemStorage: boolean; // true on Tauri (sled/sqlite), false on Web (IndexedDB)
};
```

The `Capabilities` object lets the UI hide or gracefully degrade features that the active layer doesn't support — without branching on platform.

### DTO design rules

1. **Defined once, in `shared-types/dtos/`.** Both data layers conform.
2. **View-shaped, not model-shaped.** `RoomDTO` from `listRooms` carries fields a list row needs; `RoomDetailDTO` from `getRoom` carries fields a room view needs. Same domain, two shapes.
3. **Tagged unions for variants.** `MessageContentDTO` is `{ kind: "text", html, plain } | { kind: "image", url, mime, w, h, blurhash } | { kind: "file", url, name, size, mime } | …`. Frontend pattern-matches exhaustively.
4. **No SDK types ever cross.** Neither `matrix-rust-sdk` types (in Rust) nor `matrix-js-sdk` types (in JS) leak. Each data layer translates SDK types into shared DTOs at its boundary.
5. **`specta` (Tauri side) verifies Rust DTOs match the TS interface.** The TS interface is canonical; Rust conforms.
6. **Cursor-based pagination.** Every list returns `{ items: T[], nextCursor?: string }`.

### Error model

```ts
type AppError = {
  code:
    | "NotAuthenticated"
    | "NotFound"
    | "Forbidden"
    | "RateLimited"
    | "NetworkError"
    | "Timeout"
    | "Conflict"
    | "ServerError"
    | "Unsupported"
    | "StorageFull"
    | "InvalidInput"
    | "DecryptionFailed"
    | "KeyRestoreNeeded";
  message: string; // human-readable, displayable
  recoverable: boolean; // whether a retry might succeed
  context?: Record<string, unknown>; // structured details (room_id, etc.)
};
```

Frontend handles errors by `code`, never by string-matching `message`. Adding a code is a coordinated change reviewed at the boundary.

### Event surface

Both data layers emit the same typed events via `subscribe()`:

```ts
type DataLayerEvent =
  | {
      type: "session.state";
      state: "connecting" | "online" | "offline" | "error";
      error?: AppError;
    }
  | { type: "room.updated"; room: RoomDTO }
  | { type: "room.removed"; roomId: string }
  | { type: "space.updated"; space: SpaceDTO }
  | { type: "timeline.event"; roomId: string; event: EventDTO }
  | { type: "timeline.reaction"; roomId: string; eventId: string; reaction: ReactionDTO }
  | { type: "timeline.redaction"; roomId: string; eventId: string }
  | { type: "timeline.edit"; roomId: string; eventId: string; newContent: MessageContentDTO }
  | { type: "typing.changed"; roomId: string; userIds: string[] }
  | { type: "presence.changed"; userId: string; status: string; lastActive: number }
  | { type: "push.token_invalidated" }
  | { type: "audit.emitted"; entry: AuditEntryDTO }; // debug builds only
```

The data layer's underlying sync loop (Rust Sliding Sync client on mobile, `matrix-js-sdk` Sliding Sync on web) is the sole source of these events. The UI subscribes via `lib/query.ts`'s central event router; components never subscribe directly.

### Concurrency model (both layers)

- **One sync loop per session**, started on login, stopped on logout.
  - **Mobile:** background Tokio task in Rust.
  - **Web:** `matrix-js-sdk` sync running in the main thread (and an optional service worker thread for cross-tab consistency in later milestones).
- **Sync updates the local store and emits events. Reads come from the store**, not the homeserver.
- **`sendMessage` is optimistic.** Returns `EventDTO { status: "pending" }`; subsequent `timeline.event` events flip status to `"sent"` or `"failed"`.
- **Cancellation** — long ops honor `AbortSignal`:
  - **Mobile:** mapped to Tauri cancellation token via the data layer.
  - **Web:** native `AbortSignal` passed through to `matrix-js-sdk` operations.

### Frontend consumption pattern

```ts
// src/data/data-layer.ts — selected ONCE at boot
import { TauriDataLayer } from "./tauri/TauriDataLayer";
import { WebDataLayer } from "./web/WebDataLayer";

export const dataLayer: MatrixDataLayer =
  typeof window !== "undefined" && (window as any).__TAURI__
    ? new TauriDataLayer()
    : new WebDataLayer();

// hooks/rooms/useRoom.ts
import { dataLayer } from "../../data/data-layer";

export function useRoom(id: string) {
  return useQuery({
    queryKey: ["room", id],
    queryFn: () => dataLayer.getRoom(id),
  });
}

// lib/query.ts — central event router
dataLayer.subscribe("room.updated", ({ room }) =>
  queryClient.setQueryData(["room", room.id], room),
);
```

Components never touch the data layer directly; they call hooks. Hooks reference `dataLayer` (the platform-selected implementation). Hooks never know about events; they're invalidated by central listeners in `lib/query.ts`.

---

## 7. Data Flow

Flows below describe behavior at the data-layer level — they apply to both `TauriDataLayer` and `WebDataLayer`. Implementation differences are noted where relevant.

### Canonical flow: sending a message (optimistic)

1. User submits in `Composer`.
2. `useSendMessage(roomId)` generates a `txnId` (UUID v4).
3. `onMutate` optimistically appends an `EventDTO { id: "local:txn-…", status: "pending", txn_id, … }` to the `["timeline", roomId]` cache.
4. `dataLayer.sendMessage(roomId, content, txnId)`.
5. The data layer inserts a `LocalEcho` event in its per-room timeline store and returns the DTO.
   - **Tauri:** Rust stores it in sled; sends `m.room.message` to homeserver in a Tokio task.
   - **Web:** `matrix-js-sdk` stores it via its IndexedDB store; sends via its event dispatch.
6. On homeserver acknowledgement, the Sliding Sync stream delivers the canonical event with the same `txn_id`.
7. The data layer reconciles `LocalEcho → ServerConfirmed`, emits `timeline.event` with the real `event_id` and `status: "sent"`.
8. Central event listener finds the cache entry with matching `txn_id` and replaces (does not append) — no duplicate.

**Failure path:** data layer emits `timeline.event` with `status: "failed"` and `error`. The optimistic entry is marked failed; the bubble shows a retry button. Retry uses a **new** `txn_id` with the same content.

**Why `txn_id` matters:** Matrix delivers the sent event via two channels (HTTP response and sync) in unpredictable order. `txn_id` is the only safe dedupe primitive.

### Receiving a message

1. Sliding Sync delivers the event from the homeserver.
2. Data layer persists to the per-room timeline store, updates `RoomDTO.last_message` + unread count, emits audit (if configured).
3. Data layer emits `timeline.event` and `room.updated` subscribers.
4. Central listener appends to `["timeline", roomId]` and writes `["room", roomId]`.
5. React re-renders affected components (TanStack Query keys are surgical).

### Backgrounded / minimized

**Mobile (Tauri):**

```
Homeserver → Sygnal push gateway → APNS / FCM → device
   ├─ App foregrounded: notification suppressed; sync covers it
   └─ App backgrounded: OS notification shown; tap launches app → sync
```

**Web (PWA):**

```
Homeserver → Sygnal push gateway → Web Push (VAPID) → browser push service
   ├─ Tab active and focused: notification suppressed; sync covers it
   └─ Tab inactive / closed: service worker shows notification;
                             click focuses an existing tab or opens a new one
```

Push payloads carry **only `event_id` + `room_id`** — never message content. Content arrives via sync.

### Opening a room

- `RoomView` mounts and three independent queries fire: `useRoom`, `useTimeline`, `useMembers`.
- Each method reads from the local store (no homeserver round-trip).
- Initial render in <50 ms once cache is warm.
- Pagination: `IntersectionObserver` on top of message list triggers `fetchNextPage` with `before: nextCursor`.

### Search

- `SearchBar` (debounced 200 ms, min 2 chars) calls `useSearch`.
- `dataLayer.search({ query, scope, sort }, cursor, limit)`.
  - **Tauri:** Rust queries the local Tantivy index, built incrementally by Sliding Sync.
  - **Web:** `matrix-js-sdk` queries its built-in search facilities + a small client-side index (matching events by indexed metadata).
- Returns `Page<SearchHitDTO>` in identical shape.
- `SearchResults` renders grouped by room, chronological within room; click → navigate + scroll to event.

The `capabilities().tantivySearch` flag is `true` on Tauri and `false` on Web. The UI uses this only to surface a "limited search" hint in the web client — the search itself works on both, with web being lower-tier.

### Admin action (kick)

- `MemberRowMenu` "Kick" → `ConfirmDangerDialog` with reason field.
- `useKickMember.mutate` → `dataLayer.kickMember(roomId, userId, reason)`.
- Data layer preflight-checks power-level cache; if insufficient, throws `AppError { code: "Forbidden" }` immediately.
- On success, emits `AuditEntry`; Sliding Sync delivers membership change; frontend reconciles.

### Sliding Sync at scale (MSC3575)

Both data layers use **Sliding Sync** instead of classic `/sync`. At deployments where a single homeserver may carry hundreds of thousands of users with thousands of rooms per power user, classic `/sync` does not work — initial syncs become tens of MB, incremental syncs deliver state churn the client can't process in time.

**How Sliding Sync changes the picture:**

- The client tells the homeserver which rooms are in its current "viewport" (e.g., the rooms visible in the room list).
- The homeserver streams only those rooms' state and timelines, plus a small ring around the viewport for prefetch.
- As the user scrolls the room list, the viewport moves; the server adjusts the stream.
- DMs and rooms with unread mentions get implicit priority regardless of viewport.

**What each data layer does with it:**

- **Tauri:** `matrix-rust-sdk`'s `SlidingSync` client. Configured with sensible default lists ("recent rooms", "DMs", "spaces", "invites") and ring depths.
- **Web:** `matrix-js-sdk`'s Sliding Sync client (added 2023; production-tested by Element Web). Configured identically.

**Per-list configuration template** (config-templates/sliding-sync.toml, deployable override):

```toml
[[list]]
name = "recent_rooms"
ranges = [[0, 49]]      # initial visible window
sort = ["by_recency"]
filters = { is_dm = false, is_invite = false }
required_state = [
  ["m.room.name", ""],
  ["m.room.avatar", ""],
  ["m.room.canonical_alias", ""],
  ["m.room.encryption", ""],
  ["m.room.tombstone", ""],
]
timeline_limit = 20

[[list]]
name = "dms"
ranges = [[0, 49]]
sort = ["by_recency"]
filters = { is_dm = true }
timeline_limit = 20

[[list]]
name = "spaces"
ranges = [[0, 99]]
filters = { room_types = ["m.space"] }
required_state = [ ["m.room.name", ""], ["m.space.child", "*"] ]
timeline_limit = 0
```

**Homeserver compatibility:**

- Synapse 1.114+ has native Sliding Sync support.
- Older Synapse (or other homeservers without native support) require the standalone Sliding Sync proxy in front of the homeserver.
- Discovery: the client checks `/_matrix/client/v1/sync` and falls back to the proxy URL from `.well-known/matrix/client` if native sync is unavailable.

**MVP requirement:** the client refuses to operate against a homeserver that supports neither native Sliding Sync nor a configured proxy. Error code `AppError { code: "Unsupported", message: "This homeserver needs Sliding Sync support to run this client. Contact your admin." }` shown at login.

### Cache invalidation principles

1. TanStack Query is the single source of view truth.
2. The central event listener in `lib/query.ts` is the only thing that pokes the cache.
3. Mutations are optimistic; events reconcile.
4. Stale time: 5 minutes for lists, 30s for detail views, `Infinity` for timelines (timelines are pure event-driven).
5. On reconnect, frontend invalidates all queries on `session.state: "online"` transition to recover from missed updates.
6. **Scale guard:** when the viewport moves and the data layer drops rooms outside the new viewport from its working set, the central listener removes their cached entries to prevent unbounded cache growth on users with thousands of rooms.

---

## 8. Auth, Identity, and Invisible E2EE

### Sign-in flow

```
[1] User enters server URL or "@me:domain"
[2] Discovery: .well-known/matrix/client
[3] Frontend renders UI matching server capabilities:
       password form, SSO button, or both
[4] User authenticates
[5] First-time-on-this-device key bootstrap (invisible)
[6] Sync starts; app shell renders
```

For SSO/OIDC (both platforms, with different redirect mechanics):

1. `dataLayer.loginSsoStart(server)` returns `{ authorize_url, state }`.
2. Browser is opened to `authorize_url`:
   - **Mobile:** Tauri opens the system browser (or in-app browser on iOS depending on org policy).
   - **Web:** the SPA performs a top-level navigation to `authorize_url`.
3. IdP runs auth (password, CAC, MFA — per org policy).
4. IdP redirects back to the client:
   - **Mobile:** `chat://auth/callback?code=…&state=…` — a custom URL scheme captured by Tauri's deep-link plugin.
   - **Web:** `https://chat.<org>.gov/auth/callback?code=…&state=…` — a standard SPA route handled by the router.
5. `dataLayer.loginSsoComplete(state, code)` exchanges code for tokens.

Both redirect URIs are pre-registered with the IdP per deployment. Org admins configure them at homeserver-rollout time.

### Secret storage

| Platform           | Storage                                                                         |
| ------------------ | ------------------------------------------------------------------------------- |
| iOS                | Keychain (`kSecAttrAccessibleAfterFirstUnlock`) via `tauri-plugin-keychain`     |
| Android            | Keystore-backed `EncryptedSharedPreferences`                                    |
| Desktop (post-MVP) | OS keyring via `keyring` crate (Keychain / Credential Manager / Secret Service) |
| Web                | See "Web token strategy" below                                                  |

**Web token strategy.** Matrix homeservers do not natively issue HttpOnly cookies for access tokens, so a same-origin **token broker** sits between the web client and the homeserver in any HttpOnly-cookie deployment:

```
Browser  ──HTTPS──▶  Token Broker (same origin as web app)
                         │
                         │  internal call (cookie auth between broker
                         │  and homeserver, or service account)
                         ▼
                   Homeserver
```

The broker:

- Receives auth (password or OIDC callback) from the web client, exchanges with the homeserver, sets a short-lived **HttpOnly Secure SameSite=Strict** refresh cookie scoped to the web app origin.
- Exposes a `/auth/refresh` endpoint that returns a short-lived access token in the response body (and updates the refresh cookie via rotation).
- Exposes a `/auth/logout` endpoint that revokes both tokens server-side and clears the cookie.

**Three deployment options for the web token boundary**, in order of preference:

1. **Token broker (recommended for managed deployments).** Small Rust or Node service co-deployed with the web bundle. Matches the same-origin CSP, supports CAC/PIV-bridged OIDC, integrates cleanly with the audit pipeline. Provides the "tokens never persist in JS storage" property.
2. **Same-origin homeserver hosting with a homeserver extension** (Synapse module) implementing the cookie set/refresh contract. Avoids the broker but requires homeserver-side cooperation.
3. **In-memory only, no refresh cookie (commercial fallback).** Access token lives in `WebDataLayer` module-scoped state for the tab session; closing the tab requires sign-in again. Acceptable security, weaker UX.

MVP supports options 1 and 3; option 2 is documented but not implemented in MVP.

**Rules (both platforms):**

- **Tokens are never exposed through UI components or the `MatrixDataLayer` contract.** UI code cannot see them on either platform.
- **Mobile:** tokens live in Rust-owned secure storage; outbound HTTP attaches auth at the SDK layer. Never enter JS.
- **Web:** access tokens live in module-scoped state inside `WebDataLayer` only — never `localStorage`, `sessionStorage`, or IndexedDB. Refresh token (where used) lives in HttpOnly cookie set by the broker. The `MatrixDataLayer` interface returns `SessionDTO` (no tokens) to UI code.
- **Strict Content Security Policy on the web build.** `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' <homeserver-origin> <sygnal-origin>; img-src 'self' data: <media-origins>; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`. No inline scripts. No external CDN script loads.
- **XSS hardening** — output sanitization on any HTML-shaped message content (`sanitize-html` or DOMPurify); never `dangerouslySetInnerHTML` with raw server content; URL allowlists for link rendering; CSP `script-src 'self'` blocks injected scripts even if XSS escapes other defenses.
- **Logs never contain secrets** (scrubber enforces, both layers).

### Invisible E2EE — the "no keys to manage" guarantee

**First device login (account just created here):**

1. The active data layer generates device keys + cross-signing keys.
   - **Mobile:** via `matrix-rust-sdk` (native vodozemac).
   - **Web:** via `matrix-js-sdk` with `matrix-sdk-crypto-wasm` (vodozemac in WASM — same crypto code).
2. Generate a per-account recovery secret `R` (random 32 bytes).
3. Derive a wrapping key `W` from authentication material:
   - Password: `W = Argon2id(password, server-issued salt)`
   - OIDC: `W = Argon2id(IdP-issued per-user secret, server salt)` (see below)
4. Encrypt `R` with `W`. Upload to homeserver account data as `m.org.chat.recovery_v1 = { ciphertext, salt, kdf_params }`.
5. Use `R` to encrypt the Megolm session backup; upload to homeserver account data as `m.megolm_backup.v1`.
6. Done. User saw zero crypto UI.

**Login on a new device or another browser:**

1. Authenticate.
2. Fetch `m.org.chat.recovery_v1`.
3. Re-derive `W`; decrypt `R`.
4. Fetch Megolm backup with `R`; restore room keys.
5. Cross-sign this device using the recovery secret as proof of identity.
6. Past messages decrypt automatically.

**OIDC-specific detail.** The "IdP-issued per-user secret" in step 3 comes from one of two sources:

- **Org runs an Account Services helper** alongside their homeserver. After SSO, the client calls an endpoint authenticated by the OIDC access token; it returns a stable per-user secret minted by the org's KMS. The secret never leaves the data layer; lost access is recovered via standard org IdP password reset.
- **Or:** the IdP itself issues a stable claim (e.g., a signed assertion of `sub` + tenant-secret hash) in the SSO response. Depends on IdP capability.

For MVP, the password path is fully supported on both data layers; the OIDC path is supported on deployments that run the Account Services helper. Deployments without either get graceful degradation: keys are local-only (per-device), and the encrypted-history placeholder appears in federated E2EE rooms.

**Federation E2EE history (MSC4268).** On joining a federated room:

- Data layer requests historical session keys.
- If homeserver and room support MSC4268, existing members auto-share keys; user sees decrypted history.
- If not, older messages render as "Encrypted — history isn't available for messages from before you joined." New messages decrypt normally.

### Error states (calm, never cryptographic)

| Real cause                                     | What the user sees                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------ |
| Decryption key not yet synced                  | Spinner; resolves silently                                                     |
| Key permanently missing (pre-join, no MSC4268) | "History before you joined isn't available."                                   |
| Decryption transient failure                   | "Couldn't decrypt — try refreshing." (technical error logged for support)      |
| Recovery secret can't be derived               | "Your account isn't fully set up for encrypted rooms yet. Contact your admin." |
| Token revoked / expired                        | "Please sign in again" toast; route to login                                   |

Never display: key IDs, session IDs, Olm/Megolm jargon, recovery phrases, "your encryption is broken."

### Session lifecycle

- **App launch:** the data layer attempts silent token refresh.
  - **Mobile:** Rust silent refresh against the homeserver using the refresh token in Keychain/Keystore.
  - **Web:** `WebDataLayer` issues a refresh request; the HttpOnly cookie attaches automatically; the response includes a new short-lived access token kept in memory.
  - Success → sync starts and app skips login. Failure → login screen.
- **Logout:** revoke tokens server-side, wipe all secrets in secure storage, wipe local cache and search index (org policy default; configurable), return to login.
  - **Web:** in addition, clear the HttpOnly refresh cookie via a server endpoint, and clear the IndexedDB store.
- **Forced logout:** data layer detects `M_UNKNOWN_TOKEN`; emits `session.state: { state: "error", reason: "NotAuthenticated" }`; frontend routes to login.
- **Admin reset on IdP side:** rotates the wrapping-key material; user signs in again; recovery secret `R` is re-encrypted with the new `W` and re-uploaded. Past messages remain decryptable.

---

## 9. Admin Tools, Audit, and Org Manageability

### RBAC mapping

| Power level | Friendly name | Default capabilities                                                      |
| ----------- | ------------- | ------------------------------------------------------------------------- |
| 0           | Member        | Send messages, react, invite (if allowed)                                 |
| 50          | Moderator     | + Kick, redact others' messages, manage topic/avatar                      |
| 100         | Admin         | + Ban/unban, change power levels, change room settings, manage encryption |

Custom power levels exist server-side but the UI surfaces only these three named roles in MVP.

### Admin UI surface (MVP)

```
components/admin/
├── MemberList.tsx
├── MemberRowMenu.tsx
├── RoleSelector.tsx
├── BanList.tsx
├── RedactDialog.tsx
├── ConfirmDangerDialog.tsx       # shared confirm + required reason
├── RoomSettingsPanel.tsx
├── SpaceSettingsPanel.tsx
├── AuditLogView.tsx
└── PermissionMatrix.tsx
```

Each panel is a thin presentational layer over an `admin/` hook that calls one of the `MatrixDataLayer` methods (`kickMember`, `banMember`, `setPowerLevel`, `redactEvent`, etc.).

### Permission preflight

Every destructive action UI is gated by a local check:

```ts
useCan(roomId, "kick");
useCan(roomId, "redact:others");
useCan(spaceId, "manage_rooms");
```

If the user lacks permission, the action button isn't rendered. The active data layer re-checks before sending to the homeserver, and the homeserver enforces server-side regardless — three layers of defense. If the local cache was stale, the call returns `AppError { code: "Forbidden" }` immediately.

### Audit log

**What gets logged:**

Action ids are verb-noun and stable wire values. The canonical list is the `AuditAction` union in `shared-types/audit.ts`; the table below is a category index, not an alternative spelling.

| Category       | Action ids                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Auth           | `login`, `logout`, `login_failed`, `sso_complete`, `token_refreshed`, `token_revoked`                                          |
| Membership     | `invite_member`, `kick_member`, `ban_member`, `unban_member`, `join_room`, `leave_room`                                        |
| Messages       | `redact_event`, `history_purged`                                                                                               |
| Permissions    | `power_level_changed`, `default_role_changed`, `room_setting_changed`                                                          |
| Rooms / Spaces | `room_created`, `room_destroyed`, `encryption_enabled`, `history_visibility_changed`, `space_room_added`, `space_room_removed` |
| Crypto         | `device_added`, `device_removed`, `key_backup_created`, `key_backup_restored`                                                  |
| Push           | `push_token_registered`, `push_token_invalidated`                                                                              |

**Not logged:** message contents, search queries, typing/presence, individual reactions.

**Format — NDJSON, one event per line. The wire format is camelCase, matching the canonical TypeScript shape:**

```json
{
  "ts": "2026-06-25T18:42:11.834Z",
  "version": 1,
  "requestId": "req_01H...",
  "actor": { "userId": "@alice:agency.gov", "deviceId": "ABC123" },
  "action": "ban_member",
  "target": { "userId": "@evil:other.gov", "roomId": "!opsplan:agency.gov" },
  "context": { "reason": "spam" },
  "result": "success",
  "sessionId": "sess_01H...",
  "prevHash": "sha256:abc..."
}
```

Rust's audit struct in `src-tauri/src/audit/schema.rs` uses `#[serde(rename_all = "camelCase")]` to produce identical JSON to what `WebDataLayer` emits, so both sinks (local NDJSON and remote SIEM) ingest a single shape.

**Canonical schema** lives in `shared-types/audit.ts`. Both data layers conform: `WebDataLayer` emits entries shaped to this schema directly; `TauriDataLayer`'s Rust code in `src-tauri/src/audit/schema.rs` derives serde-compatible structs whose JSON output matches the TS schema (verified via `specta` and contract tests). `shared-types/audit.ts` is the source of truth — Rust conforms to it, not the other way around.

**Per-deployment config (`AuditConfig`):**

```toml
[audit]
enabled = true
local_sink_path = "auto"
local_sink_max_bytes = 50_000_000
remote_sink_url = "https://siem.agency.gov/ingest/chat"
remote_sink_auth = { type = "mtls", cert = "...", key = "..." }
required_reasons = ["ban_member", "kick_member", "redact_event", "history_purged"]
```

**Tamper resistance.** Each NDJSON line includes a `prev_hash` (SHA-256 of the previous line's serialized bytes). Truncating or editing breaks the chain.

**Access control.** Viewing the local audit log via `getAuditLog()` requires `admin` power level in any room the entries reference, or the user is the actor. The active data layer filters entries before returning them. Remote SIEM access is controlled by the SIEM's own authentication/authorization — neither data layer exposes raw SIEM credentials to the UI.

**Emission pipeline (per data layer):**

- **Mobile (Tauri):** Rust audit emitter writes NDJSON to encrypted-at-rest file in app data dir; buffered HTTPS POST to remote sink with mTLS.
- **Web (WebDataLayer):** TypeScript audit emitter writes NDJSON to a dedicated IndexedDB object store (`audit-log`) with size-based rotation; buffered `fetch` to remote sink with bearer or mTLS (depending on browser support; mTLS in browsers requires client cert provisioning per deployment policy).
- **JS event (debug builds only):** `audit.emitted` for in-app verification tools.

### Org deployment configuration

```toml
[homeserver]
pinned_url = "https://chat.agency.gov"
discovery_overrides = { ... }

[branding]
app_name = "Agency Chat"
logo_path = "..."
support_url = "..."
theme = "agency-dark"

[features]
allow_federation = false
allow_e2ee_rooms = true
allow_dm = true
allow_voice_video = false
default_history_visibility = "shared"

[policy]
session_max_lifetime = "12h"
inactive_session_timeout = "30m"
required_reasons = [ "ban_member", ... ]
```

Runtime config is loaded by the active platform's config loader on startup (Rust on mobile, `WebDataLayer` on web) and shipped to the UI as a `ConfigDTO`. Feature toggles render or hide UI surfaces accordingly. The loader follows the priority order in Section 14: compiled-in defaults → bundled `app-config.toml` (mobile MDM only) → `.well-known/matrix/client` → user input.

### Server-level admin: explicit non-goal for MVP

User management, federation gating, homeserver settings belong in a separate admin app — out of MVP scope. Documented as Phase 2+.

---

## 10. Responsive Layout Strategy

### Breakpoints (Tailwind-aligned)

```ts
export const breakpoints = {
  sm: 640,
  md: 768,
  lg: 1024,
  xl: 1280,
  "2xl": 1536,
} as const;
```

Coarse device classification:

- `phone`: width < 768
- `tablet`: 768 ≤ width < 1280
- `desktop`: width ≥ 1280

### Two hooks

```ts
useBreakpoint(): { width, breakpoint, device, isAtLeast }
useOrientation(): { orientation, isLandscape }
```

Both wrap `window.matchMedia(...)`. Both are pure logic, fully unit-tested.

### Layout decision matrix

| Device  | Orientation | Layout                       | Nav                    | Sheets/modals    |
| ------- | ----------- | ---------------------------- | ---------------------- | ---------------- |
| Phone   | Portrait    | Single pane, stacked routing | Bottom tabs            | Bottom sheets    |
| Phone   | Landscape   | Single pane                  | Slim left rail (icons) | Bottom sheets    |
| Tablet  | Portrait    | Two pane (rail + main)       | Rail (icons + labels)  | Centered dialogs |
| Tablet  | Landscape   | Three pane                   | Rail                   | Centered dialogs |
| Desktop | n/a         | Three pane fixed             | Rail                   | Centered dialogs |

### Layout components

```
components/layout/
├── AppShell.tsx          # branches on device + orientation
├── NavRail.tsx
├── BottomTabs.tsx
├── ThreePane.tsx
├── TwoPane.tsx
├── StackRouter.tsx       # phone-only stacked back/forward
├── Drawer.tsx
├── Sheet.tsx             # bottom sheet vs centered modal, unified API
└── SafeArea.tsx          # respects env(safe-area-inset-*)
```

`AppShell` is the only place that branches on `device`. Domain components below stay layout-agnostic.

### Domain components are layout-agnostic

Domain components fill their container and use container queries (`@container`) to adapt internally. Narrow container → reduced avatar, collapsed reactions; wide container → full layout. No coupling to page-level breakpoints.

### Mobile concerns

- Safe-area insets via `SafeArea` and `env(safe-area-inset-*)`.
- Keyboard handling via Visual Viewport API.
- Touch targets ≥ 44×44pt enforced in primitives.
- Pull-to-refresh in stack views.
- Long-press → context menu instead of hover menus.
- Drag-to-go-back gesture on phone stack navigation.

### Web concerns

- Live resize handled by debounced hooks.
- `100dvh` / `100svh` over `100vh` to avoid mobile-browser layout jank.
- Keyboard shortcuts on desktop; absent on touch.

### Theming

CSS variables (Tailwind theme tokens) toggled by `<html data-theme="...">`. Components reference tokens (`bg-surface`, `text-primary`). Org branding overrides token values without touching component code.

---

## 11. Push Notifications and Sync Resilience

### Push architecture (both platforms)

```
         Homeserver
            │
            ▼
   Sygnal push gateway
            │
   ┌────────┼────────┐
   ▼        ▼        ▼
 APNS      FCM     Web Push
 (iOS)   (Android)  (VAPID)
   │        │        │
   ▼        ▼        ▼
 (Tauri)  (Tauri)  (browser)
```

- **Gov deployment:** Sygnal self-hosted inside ATO'd boundary, egressing to APNS / FCM / browser push endpoints.
- **Commercial deployment:** Sygnal operated by homeserver provider or per-org.

### Privacy

Push payloads contain `event_id`, `room_id`, `type`, `counts.unread` only. No content, no sender display name, no preview. The actual content arrives via authenticated Sliding Sync after the client wakes.

### Mobile registration (Tauri)

```
App launches signed in
  → Rust acquires device token from OS (APNS / FCM via tauri-plugin-push)
  → POST /_matrix/client/v3/pushers/set with Sygnal URL
  → Persist registration metadata
  → On OS-triggered token rotation: re-register automatically
```

Frontend never sees a push token.

### Web registration (PWA)

```
WebDataLayer detects supported PushManager
  → request browser permission (one-time, user-visible)
  → ServiceWorkerRegistration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: <VAPID public key from config>
    })
  → PushSubscription endpoint URL acts as the "pushkey"
  → POST /_matrix/client/v3/pushers/set with Sygnal URL + endpoint + keys
  → Persist registration metadata in IndexedDB

Service worker (public/sw.js) handles incoming push:
  → receives encrypted Web Push message containing only event_id + room_id
  → reads cached room display metadata (room name + avatar) from a
    dedicated "push-metadata" IndexedDB store maintained by WebDataLayer
    (populated as rooms are synced — see "Push-metadata cache" below)
  → if cache hit: shows OS notification "New message in <room name>"
  → if cache miss (room never synced on this device, e.g. just-invited):
    shows generic OS notification "New message"
  → on user click: focuses an existing tab or opens a new one to the room
  → contains NO Matrix logic, NO crypto, NO data layer code,
    NO message content (which never enters the push payload)
```

**Push-metadata cache.** `WebDataLayer` maintains a small IndexedDB store mapping `room_id → { name, avatar_url }` (no message content). Updated as rooms are synced; consulted by the service worker on incoming push. This is the minimum disclosure needed for the notification to be useful while keeping push payloads content-free.

The cache is wiped on logout. Its contents are subject to the same encryption-at-rest properties as the rest of IndexedDB on the device.

VAPID public key is per-deployment, distributed via runtime config (the org provides it for managed builds; commercial builds use a default set or prompt for one).

### App lifecycle

| State                                                   | Mobile sync                                                                  | Mobile push                                 | Web sync                                             | Web push                                   |
| ------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------- | ------------------------------------------ |
| Foreground active                                       | Sliding Sync running                                                         | None                                        | Sliding Sync running                                 | None                                       |
| Foreground idle (tab hidden / app backgrounded briefly) | Continues; iOS BGAppRefreshTask / Android JobScheduler covers short suspends | Wakes app briefly                           | Continues via visibilitychange; browser may throttle | None                                       |
| Backgrounded long                                       | Suspended                                                                    | Push → OS notification                      | Tab discarded by browser                             | Push → OS notification via SW              |
| Killed / tab closed                                     | None                                                                         | Push → OS notification, app launches on tap | None                                                 | Push → OS notification, tab opens on click |

### Sync state machine (both data layers)

```
Idle → Connecting → Connected ⇄ Backing off → Error (give-up after N tries)
```

Every transition emits `session.state`. UI banners:

- `Connecting…` (initial)
- `Reconnecting…` (after 3s — don't flash on quick blips)
- `You're offline. Some changes will sync when you reconnect.` (Backing off ≥ 10s)
- `Couldn't reconnect. Tap to retry.` (Error)

Backoff: exponential with jitter, max 30s.

### Outbound message queue

Outbound messages, reactions, redactions, and admin actions sent while disconnected are persisted to the data layer's local queue with their `txn_id`:

- **Mobile:** sled-backed queue in Rust.
- **Web:** IndexedDB-backed queue managed by `WebDataLayer`.

On reconnect, the queue drains in order. Queue survives app restart / browser refresh — never silently drops a typed message. User can long-press (or right-click) a still-pending message to cancel.

### Offline-first reading

Known rooms (those the user is in or has been invited to), recent and in-viewport timelines, members for those rooms, and the search index for the indexed time window are persisted locally. Out-of-viewport rooms beyond the Sliding Sync ring are tracked by ID and minimal metadata only — when the user scrolls them into view, full data syncs on demand. IndexedDB quota eviction (web) further trims out-of-viewport data when quotas tighten. Cold launch reads what's available locally; sync catches up the rest in the background. UI never shows a blocking loading state on launch — it shows stale-but-readable data immediately and updates as sync catches up.

### Web-specific considerations

- **IndexedDB quota awareness.** At DoD scale (tens of thousands of messages, large rooms), IndexedDB quotas can be hit. The web data layer monitors `navigator.storage.estimate()`; at >80% usage, oldest cached timeline pages are evicted and a "Low storage" badge appears in Settings. Eviction is by age and viewport distance — out-of-viewport rooms get evicted first.
- **Service worker update flow.** New web bundle → SW installs in background → on tab refresh, new SW activates; users see no interruption.
- **Multi-tab.** Multiple open tabs of the same account share the IndexedDB store; a small leader-election in `WebDataLayer` ensures only one tab runs the sync loop. Other tabs subscribe to its updates via BroadcastChannel.

### What MVP ships vs defers

**MVP:**

- Sliding Sync with reconnect + backoff (both platforms)
- Push registration + delivery on iOS, Android (mobile) and Web Push (browsers that support it: all evergreen browsers, iOS 16.4+ Safari when installed as PWA)
- Push payloads as designed (id-only)
- Outbound queue (both platforms)
- Cold-launch from cache; "you're offline" banner
- IndexedDB quota monitoring + age-based eviction (web)
- Multi-tab leader election (web)

**Deferred:**

- Push reliability instrumentation dashboard
- Background sync tuning per OS (BGAppRefresh quotas, JobScheduler tuning)
- Quiet hours / per-room notification rules (basic muting only in MVP)
- Critical alert / time-sensitive notification categories on iOS (entitlement justification needed)
- VoIP-style push (depends on voice/video, which is post-MVP)
- Service worker periodic background sync API (where supported by browser; not in MVP)
- Cross-tab sync coordination via SharedWorker (BroadcastChannel sufficient for MVP)

### Demo-without-push path

If push isn't working at demo time, the app degrades cleanly: foregrounded use is identical (Sliding Sync delivers in real time on both platforms). A small dev-view indicator shows registration status. Push failure does not block demos.

---

## 12. Search Architecture

### What's searchable

- Text content of messages (including current edited version, with edited flag)
- Metadata always: sender, room, timestamp, message type
- Attachment metadata: file names, MIME types, image alt text
- Room/Space names and topics

**Not searchable in MVP:** file contents (no OCR, no PDF text extraction), reactions, typing/presence.

### Two indexing strategies, one DTO contract

Search is the most platform-divergent feature in MVP. Both data layers expose the same `search()` method returning the same `Page<SearchHitDTO>`, but the indexing strategy underneath differs:

#### Mobile (Tauri): Tantivy

Native client-side index. Document schema:

```rust
struct IndexedEvent {
    event_id:    String,
    room_id:     String,
    sender_id:   String,
    ts:          i64,
    msg_type:    String,
    body:        Text,
    attachment_name: Option<Text>,
    has_link:    bool,
    has_file:    bool,
    has_image:   bool,
    space_ids:   Vec<String>,
    is_dm:       bool,
}
```

Stored at `<app-data>/search/`. Encrypted at rest using OS-keystore-derived key.

Indexing pipeline:

```
Sliding Sync delivers event
  → Rust decides indexable?
  → if E2EE with keys: full content + metadata
    if E2EE without keys: metadata only (placeholder body)
  → Tantivy.add_document(IndexedEvent)
  → commit on debounced 500ms or 100-doc batch
```

Late-arriving keys: re-emit an update (delete + re-add by event_id). Edits: re-index. Redactions: remove. Pruning: age-bounded (default 1 year, configurable); nightly background pass.

#### Web (PWA): `matrix-js-sdk` + small client-side index

Web uses `matrix-js-sdk`'s built-in event store + a small custom index implemented over IndexedDB:

```ts
// IndexedDB object store: "search-index"
type IndexedEventWeb = {
  eventId: string; // primary key
  roomId: string; // indexed
  senderId: string; // indexed
  ts: number; // indexed
  msgType: string; // indexed
  bodyTokens: string[]; // tokenized lowercase words; multi-entry indexed
  attachmentName: string | null;
  hasLink: boolean;
  hasFile: boolean;
  hasImage: boolean;
  spaceIds: string[];
  isDm: boolean;
};
```

Indexing pipeline:

```
Sliding Sync delivers event (via matrix-js-sdk)
  → adapter decides indexable?
  → tokenize body (simple lowercase + split on whitespace + punctuation)
  → IDBObjectStore.put(IndexedEventWeb)
```

Tokenization is intentionally simple — no stemming, no language analysis. Acceptable for browser-tab session sizes. The trade-off is honest and documented: **web search in MVP is local-only and limited to the indexed time window**. Deep-history search, server-side `/search`, and richer ranking on the web are explicit post-MVP work (see Section 15 deferrals). This is not a "use the mobile app instead" instruction — web is the primary access path; we ship MVP web search as good-enough-for-typical-sessions and improve it as a follow-up.

### Shared query language

```
ops planning                              free text
"exact phrase"                            quoted
from:@alice:agency.gov                    sender filter
in:#ops-planning                          room filter
in-space:"Air Mobility"                   space filter
before:2026-06-01  after:2026-05-15      date range
type:image                                attachment type
has:link  has:file                        attribute filter
```

Filters combine with AND. The parser lives in `shared-types/search/query-parser.ts` — pure TypeScript, used by both data layers' adapter code. Property-tested with `fast-check`. The Rust side's Tantivy query builder consumes the parsed AST; the web side's IndexedDB query consumes the same AST.

### Ranking

- **Mobile (Tantivy):** BM25 with three boosts (recency log-decay, same-room boost, DM boost).
- **Web:** simpler scoring — token-overlap count with recency tiebreak. No BM25.

Both ranking strategies produce sorted `Page<SearchHitDTO>` results. UI doesn't differentiate; only the `capabilities().tantivySearch` flag changes (which surfaces a one-time "limited search" hint to web users on first search).

### Data layer contract

```ts
search(query: SearchQueryDTO, cursor: string | null, limit: number): Promise<Page<SearchHitDTO>>;

type SearchQueryDTO = { raw: string; scope: SearchScope; sort: SortOrder };

type SearchHitDTO = {
  eventId: string;
  roomId: string;
  roomName: string;
  senderId: string;
  senderDisplayName: string;
  ts: number;
  snippet: string;             // highlighted: "...<mark>ops</mark> planning..."
  msgType: string;
  hasAttachment: boolean;
  encryptedNoKeys: boolean;    // metadata-only result
};
```

### UX flow

```
SearchBar (debounced 200ms, min 2 chars)
  → useSearch(query, scope)
  → dataLayer.search(...)
  → SearchResults grouped by room, chronological within room
  → click → /rooms/:id?event=:eventId → scroll to event + flash highlight
```

For `encryptedNoKeys: true`, preview shows "Encrypted — open to view in context."

### Privacy and CTF posture

- Queries never logged with content. Search logs are counts + latencies only.
- **Mobile:** index encrypted at rest with OS-keystore-derived key.
- **Web:** IndexedDB index is browser-isolated to the origin; the browser controls encryption-at-rest per OS policy. For higher assurance, the homeserver origin should be served only over the org's secured network and the OS should be configured with full-disk encryption — both standard in CTF environments.
- Search is local-only on both platforms; queries never traverse the network in MVP.
- On logout: index wiped along with local cache (both platforms).

### Performance characteristics

| Metric                  | Mobile (Tantivy)                | Web                         |
| ----------------------- | ------------------------------- | --------------------------- |
| Index build             | ~5–10 ms per event amortized    | ~3–8 ms per event amortized |
| Query latency (1M docs) | typically <50 ms                | typically <200 ms           |
| Index size on disk      | ~30–40% of indexed content size | similar; IDB overhead ~2x   |
| Memory at rest          | <50 MB typical                  | <100 MB typical             |

CI checks against fixtures with seeded data on both platforms; fail on >20% regression from baseline.

---

## 13. Error Handling and Observability

### Error taxonomy

Defined in Section 6. Single source of truth: `AppErrorCode`.

### Presentation rules

Single switch in `lib/error-presentation.ts`:

| Code             | Inline | Toast | Banner       | Modal | Special               |
| ---------------- | ------ | ----- | ------------ | ----- | --------------------- |
| NotAuthenticated |        |       |              |       | reroute to login      |
| Forbidden        |        | x     |              |       |                       |
| NotFound         | x      |       |              |       |                       |
| InvalidInput     | x      |       |              |       |                       |
| Conflict         | x      |       |              |       |                       |
| RateLimited      |        | x     |              |       |                       |
| NetworkError     |        |       | x (after 3s) |       | silent retry          |
| Timeout          |        |       | x (after 3s) |       | silent retry          |
| ServerError      |        | x     | x            |       | silent retry          |
| Unsupported      | x      |       |              |       |                       |
| StorageFull      |        |       |              | x     |                       |
| DecryptionFailed | x      |       |              |       | encrypted placeholder |
| KeyRestoreNeeded |        |       |              |       | silent unless fails   |

### Retry policy

Defined once in `lib/retry.ts` and applied uniformly by both data layers when they invoke their underlying SDK calls:

```ts
const RETRY_POLICY = {
  NetworkError: { attempts: 5, backoffMs: [500, 1000, 2000, 4000, 8000], jitter: true },
  Timeout: { attempts: 3, backoffMs: [1000, 3000, 8000], jitter: true },
  ServerError: { attempts: 3, backoffMs: [2000, 5000, 10000], jitter: true },
  RateLimited: { attempts: 5, backoffMs: "respect-retry-after", jitter: false },
};
```

Mutations retry only when idempotent. `sendMessage` retries via the data layer's outbound queue, not here.

### Error boundaries

```
<RootErrorBoundary>            # full-page fallback; reports to crash sink if opted in
  <RouteErrorBoundary>         # per route; tame "this view crashed"
    <FeatureErrorBoundary>     # per panel; rest of app remains usable
      <Component />
```

**Data-layer crash equivalents:**

- **Mobile (Rust):** `panic::set_hook` catches panics, serializes crash report, emits `session.state: { state: "error", reason: "RustPanic", incident_id }`.
- **Web (browser):** `window.onerror` and `window.onunhandledrejection` catch uncaught errors, serialize a crash report, emit `session.state: { state: "error", reason: "WebUncaught", incident_id }`.

Either path triggers the same frontend "Something went wrong" banner with a request ID the user can quote to support.

### Logging

**Both Rust and TS** produce structured JSON, passing through a **scrubber** before any sink. Scrubbed automatically:

- Access tokens (heuristic shape detection)
- Refresh tokens, recovery secrets, key material
- Message content (unless dev opt-in)
- Email addresses
- User IDs hashed at info+
- Room IDs preserved (not PII; useful for debugging)

Scrubber allowlist of safe fields is explicit; PR review catches additions.

### Sinks

| Sink                    | Mobile (Tauri)                                                                | Web (PWA)                                                                   | Default                   | Notes                                |
| ----------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------- | ------------------------------------ |
| Developer console       | Rust stdout / stderr                                                          | `console.log/info/warn/error`                                               | dev only                  | `npm run dev:*` workflow             |
| Local persistent        | Rotating NDJSON file at `<app-data>/logs/chat.log` (capped 50 MB, hot 7 days) | Rotating NDJSON in IndexedDB `logs` object store (capped 20 MB, hot 7 days) | always                    | Read by the "Report a Problem" flow  |
| Remote (CTF deployment) | Buffered HTTPS POST to org SIEM                                               | Buffered `fetch` to org SIEM                                                | opt-in via runtime config | Structured JSON; mTLS or bearer auth |
| Crash sink              | Rust panic dump + native crash report                                         | `window.onerror` / `unhandledrejection` payload                             | opt-in per user           | Both produce the same schema         |

Commercial users see a first-run prompt; gov deployments pin via config.

### Performance metrics

Emitted at info level, with the `platform` field set to `"tauri"` or `"web"` so dashboards can split:

```
data_layer.call.latency       { method, ms, ok, platform }
sync.cycle.latency            { ms, events_received, platform }
search.query                  { latency_ms, hits, scope, platform }
push.delivery_to_render       { ms, platform }
render.frame_drops            { route, count, window_s, platform }
storage.size_bytes            { platform, parts: {
                                  // Tauri:
                                  sled?: number, search_index?: number,
                                  // Web:
                                  idb_total?: number, idb_search?: number,
                                  idb_audit?: number, idb_logs?: number
                                } }
```

### Performance budgets

| Budget                           | Target                           | Hard fail |
| -------------------------------- | -------------------------------- | --------- |
| `getRoom` data-layer call        | < 30 ms                          | > 200 ms  |
| Search query                     | < 80 ms (Tauri) / < 200 ms (web) | > 500 ms  |
| Frame drops on scroll            | 0 / 5s                           | > 10 / 5s |
| Sync cycle                       | < 2 s p95                        | > 10 s    |
| Cold launch to first interactive | < 2 s                            | > 5 s     |
| Web initial JS bundle (gzipped)  | < 1.5 MB                         | > 2 MB    |

CI runs against fixture data on both platforms; fails build on regression > 20%.

### Report a Problem flow

User describes issue → optional "Include diagnostic bundle" (recent logs scrubbed, last 5 crash reports, device + app version, sync state, current room id only) → preview available → send to configured support endpoint.

---

## 14. Build, Distribution, and CTF Posture

### Build pipeline

```
Local dev:
  npm run dev:web    # Vite dev server for web data layer (default)
  npm run dev:tauri  # Vite + Tauri dev with Rust hot reload (mobile data layer)
  npm test           # Vitest (UI, hooks, data layer contract tests)
  cargo test         # Rust unit + integration
  npm run e2e        # Playwright against web dev server

CI (per PR):
  lint + types       # eslint, prettier, tsc --noEmit, cargo fmt, cargo clippy
  tests              # vitest --coverage (lcov) — runs UI + WebDataLayer + contract
                     #   cargo-llvm-cov --lcov — runs Rust + TauriDataLayer integration
                     #   playwright — runs against web dev build
  mutation testing   # cargo-mutants + Stryker (changed files PR / full nightly)
  SAST / scan        # cargo audit, cargo deny, npm audit, osv-scanner,
                     #   semgrep, gitleaks
  SBOM               # cargo cyclonedx + cyclonedx-npm, merged + signed
  build              # 1. Vite production build → web bundle (dist/)
                     # 2. tauri build --target aarch64-apple-ios → .ipa
                     # 3. tauri build --target aarch64-linux-android → .aab
  sign               # Apple notarization, Play signing, Web SRI manifest
```

The web bundle is the **default build target** (everyone gets it). Mobile targets are built in parallel.

### Quality gates (PRs fail on any)

| Gate                              | Threshold                                        |
| --------------------------------- | ------------------------------------------------ |
| Coverage (per language)           | ≥ 80% (CTF floor); design for 100%               |
| New-code coverage                 | ≥ 85% delta                                      |
| Mutation score (critical modules) | ≥ 80%                                            |
| Clippy / ESLint                   | zero errors, zero warnings on changed files      |
| `cargo deny`                      | zero unaddressed advisories; license allowlist   |
| `osv-scanner`                     | zero High/Critical CVEs                          |
| Semgrep                           | zero High findings unless waived in tracked file |
| Type check                        | clean                                            |
| Bundle size (web)                 | < 1.5 MB gzipped initial                         |
| E2E smoke specs                   | all pass                                         |

### SBOM

- Format: CycloneDX 1.5 JSON.
- Tools: `cargo cyclonedx` (Rust) + `@cyclonedx/cyclonedx-npm` (JS), merged via small script.
- Signed at release with the same key chain as binaries (cosign or platform-equivalent).
- Shipped alongside binary; embedded in build runtime info for "About this build."

### Dependency policy

- License allowlist: MIT, Apache-2.0, BSD-\*, ISC, MPL-2.0.
- No git/path deps in production.
- Lockfiles checked in; `--frozen-lockfile` / `--locked`.
- Renovate or Dependabot configured with grouped weekly updates; security daily.
- No native modules in the JS layer.

### Per-platform build and distribution

| Platform               | Artifact                                           | Distribution channels                                                                                                                                 |
| ---------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Web bundle**         | Static bundle from Vite production build (`dist/`) | Hosted on org-controlled web server (managed deployment) or CDN (commercial). Served over HTTPS; SRI hashes on `index.html`; service worker scope `/` |
| **iOS**                | `.ipa`, notarized                                  | App Store (commercial); MDM (gov: Intune Gov, MaaS360, BlackBerry UEM)                                                                                |
| **Android**            | `.aab` + signed `.apk`                             | Play Store (commercial); MDM (gov)                                                                                                                    |
| **Desktop (post-MVP)** | `.dmg`, `.msi`, `.AppImage`                        | Direct download; package managers — but desktop users primarily access via web                                                                        |

The web bundle is the **primary distribution path** for the laptop majority. Mobile binaries serve the managed-phone minority.

### Code signing

- **Web:** SRI hashes on `index.html` for each bundled chunk; bundle hashes in SBOM; the hosting server enforces HSTS and a strict CSP that disallows external scripts.
- **iOS:** Apple Developer Program (commercial) + Enterprise (gov MDM); notarization via `notarytool` in CI.
- **Android:** Play App Signing (commercial); org-managed signing key (gov MDM).
- **Desktop (post-MVP):** EV code signing on Windows; notarized & stapled `.dmg`; AppImage signed with project key.

### Runtime configuration (one binary per platform)

There is no build-time profile switch. Same web bundle is hosted on commercial and gov infrastructure; same `.ipa` / `.aab` is published to App Store and MDM. Behavior is shaped by runtime configuration loaded at startup, in this priority order:

```
1. Compiled-in defaults (commercial-friendly)
       audit off, sinks opt-in, server picker visible,
       commercial Sygnal URL, no branding overrides
2. Bundled app-config.toml (mobile MDM payload only)
       MDM-managed deployments inject this on install;
       overrides defaults with managed values
3. .well-known/matrix/client overrides (both platforms)
       Discovered at login from the entered or pinned server;
       refreshed every N minutes so policy can change post-deployment
4. User input on the server picker (commercial fallback)
       If no pinned URL and no MDM config, user types it in
```

Both `config-templates/commercial.toml` and `config-templates/managed.toml` are **example configs for deployers**, not build-time profile selections.

### Examples

`config-templates/commercial.toml`:

```toml
# Defaults baked in if nothing else overrides
[homeserver]
pinned_url = ""                 # empty → server picker shown
[branding]
app_name = "Chat"
[features]
allow_federation = true
allow_e2ee_rooms = true
[audit]
enabled = false
```

`config-templates/managed.toml`:

```toml
[homeserver]
pinned_url = "https://chat.agency.gov"
[branding]
app_name = "Agency Chat"
logo_path = "/static/agency-logo.svg"
theme = "agency-dark"
[features]
allow_federation = true
allow_e2ee_rooms = true
default_history_visibility = "shared"
[audit]
enabled = true
remote_sink_url = "https://siem.agency.gov/ingest/chat"
remote_sink_auth = { type = "mtls", cert = "...", key = "..." }
required_reasons = ["ban_member", "kick_member", "redact_event", "history_purged"]
[policy]
session_max_lifetime = "12h"
inactive_session_timeout = "30m"
```

### How web picks up config

The web app fetches `/.well-known/matrix/client` from the homeserver origin on first load (or from the org's config endpoint, per deployment). The response includes the org's runtime config — homeserver URL, branding tokens, audit endpoint, feature flags. The same config also drives `manifest.webmanifest` generation at build time for org-branded installations.

### How mobile picks up config

Tauri reads `app-config.toml` from the app data directory (placed there by MDM at install time). On first run with no MDM payload, the compiled-in commercial defaults apply.

### Cargo features (separate axis from config)

If FIPS-validated crypto or other compile-time-only switches become required later, they live as Cargo features (e.g., `--features fips-validated`), not as profile selection. None are required for MVP.

### Reproducible builds

Aim where toolchain supports:

- Pinned Rust toolchain (`rust-toolchain.toml`)
- Pinned Node version (`.nvmrc`)
- SHA-pinned build container
- `SOURCE_DATE_EPOCH` honored

Best-effort initially. Full reproducibility on all platforms is a separate hardening track.

### Versioning

- Semver for application: `MAJOR.MINOR.PATCH`
- Calver-tagged builds for traceability: `vMAJ.MIN.PAT+YYYYMMDD.shortsha`
- Single source of version (`package.json` → propagated)
- Changelog assembled from PR titles + labels
- Release branches: `main` always green; releases cut from `release/x.y`

### "About this build" surface

Shown in Settings → About:

```
Chat 0.4.0+20260625.a1b2c3d
Build target: web        (or "ios" / "android")
Built: 2026-06-25 18:42 UTC
Config source: managed-agency-gov (from .well-known)
SBOM ID: cyclonedx-a1b2c3d
Data layer: WebDataLayer (or TauriDataLayer)
Homeserver: chat.agency.gov
Sliding Sync: native (Synapse 1.114+)
Push gateway: sygnal.agency.gov
Audit sink: configured
```

### Deferred in this section

- Desktop builds (Mac/Win/Linux)
- Full reproducibility across all platforms
- Automated CTF report submission to the org pipeline (manual handoff in MVP; export artifacts; integration follows once pipeline endpoints are confirmed)
- App size optimization beyond 1.5 MB initial bundle for web
- WASM-based Rust-core unification of mobile + web (decision point revisited after MVP)

---

## 15. MVP Scope and Deferrals

### MVP in scope

- **Both data layers operational.** Web (PWA via `matrix-js-sdk`) and mobile (Tauri via `matrix-rust-sdk`) — same UI, same DTO contract.
- **Sliding Sync (MSC3575)** on both data layers — non-optional at the scale this client targets.
- **Sign-in** to a Matrix homeserver: password + SSO/OIDC.
- **DMs** (one-on-one), **group rooms** (multi-user, history visibility on join), **Spaces** (folders for rooms).
- **Text messages + emoji + reactions.**
- **Search** — Tantivy on mobile; `matrix-js-sdk` + small client-side index on web; same DTO contract.
- **Room admin** — RBAC, kick/ban/unban, redact, settings, per-room audit.
- **Space admin** — add/remove rooms, default roles.
- **Push notifications** — APNS/FCM on mobile (via Sygnal), Web Push (VAPID) on web (via Sygnal + service worker); id-only payloads; demo-resilient.
- **Invisible E2EE** — federation works without surfacing keys; graceful degradation when MSC4268 unavailable.
- **Responsive layout** — phone / tablet / desktop × portrait / landscape; `useBreakpoint` + `useOrientation` + container queries.
- **Audit log** — NDJSON, local + SIEM sink, tamper-evident; same shape on both platforms.
- **Runtime config** — single binary/bundle per platform; behavior driven by compiled-in defaults → MDM payload (mobile) → `.well-known/matrix/client` → user input.
- **Web bundle hosted on org infrastructure** (managed) or CDN (commercial); PWA installable on supported browsers.
- **Full CI pipeline** with quality gates above; SBOM, signing, quality gates per Section 14.

### Deferred to later milestones

- Server-level admin (separate app).
- Voice/video calls (Element Call / LiveKit integration).
- File attachments (images can be displayed if received but composer attachment flow is post-MVP).
- File OCR / PDF text extraction in search.
- Server-side `/search` fallback for deep history beyond the client index.
- Desktop binaries (Mac/Win/Linux) — desktop users access via web.
- Multi-account / multi-server in one app/tab.
- `tauri-driver` cross-platform E2E parity (mobile E2E is best-effort in MVP).
- Critical alert / time-sensitive iOS push categories.
- Service worker periodic background sync API on web.
- Quiet hours / per-room notification rules beyond basic muting.
- Cross-signing UI / device verification panels for power users.
- User-driven device deletion of other devices.
- Push reliability instrumentation dashboard.
- Automated CTF pipeline submission integration (manual artifact handoff in MVP).
- WASM-based Rust-core unification of mobile + web (decision revisited after MVP).
- Tantivy-in-WASM investigation for web search parity.

### Milestone shape (proposed)

- **M0 — Foundations.** Vite + React skeleton; Tauri 2 mobile scaffold; CI pipeline with quality gates; `MatrixDataLayer` interface + DTO type definitions in `shared-types/`; in-memory mock data layer for tests; web bundle build target; Tauri build targets for iOS + Android; runtime config loader on both platforms; structured logger + scrubber on both sides; "Hello, data layer" round-trip on web and Tauri.
- **M1 — Sign in + Sliding Sync + room list.** Discovery, password login, Sliding Sync configuration; `WebDataLayer` + `TauriDataLayer` implementing `currentSession`, `loginPassword`, `listRooms`, `getRoom`, session.state events; contract tests; room list UI with last-message preview.
- **M2 — Room view + send/receive.** Timeline, `MessageBubble`, `Composer`; optimistic send via `txnId`; reactions, edits, redactions; offline outbound queue on both data layers; cache invalidation principles wired up.
- **M3 — Spaces + DMs + responsive layout.** Space tree, DM list, `AppShell` + breakpoint hooks, three-pane / two-pane / stacked layouts; **manifest-only / install-only PWA shell** (web manifest + icons; **no service worker** — deferred to M6/push — because IL-4 forbids caching at rest).
- **M4 — Search + admin.** Tantivy index + parser (mobile); IndexedDB index + matching parser shape (web); `search()` contract tests; RBAC + admin UI + audit emission (both platforms).
- **M5 — E2EE invisibility + key backup + federation history.** Recovery secret derivation, key backup, MSC4268 history sharing, graceful E2EE error states — both data layers.
- **M6 — SSO/OIDC + Account Services helper integration + push.** SSO flow with mobile deep-link callback and web SPA callback; push registration: APNS/FCM (mobile) + Web Push (web); Sygnal integration; service worker push handler.
- **M7 — Org config + audit sinks + observability + release.** Branding, feature flags, SIEM sink, performance budgets in CI, "About this build," release artifacts + SBOM signing, MDM packaging guide for mobile, web hosting guide.

Sequencing is conservative; M1–M4 deliver a demo-able app early on both platforms.

---

## 16. Glossary

| Term                | Meaning                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **ATO**             | Authority to Operate — government authorization to run a system handling regulated data                                                    |
| **CAC / PIV**       | Common Access Card / Personal Identity Verification — smart-card auth                                                                      |
| **CTF**             | Certificate to Field — output of the org's ATO'd pipeline authorizing fielding                                                             |
| **DTO**             | Data Transfer Object — view-shaped data crossing the data-layer boundary                                                                   |
| **E2EE**            | End-to-End Encryption (Matrix uses Olm + Megolm via vodozemac)                                                                             |
| **FCM**             | Firebase Cloud Messaging — Android push transport                                                                                          |
| **FIPS**            | Federal Information Processing Standard — for validated cryptography                                                                       |
| **IDB / IndexedDB** | Browser-side persistent storage; web data layer's local cache                                                                              |
| **IL-4**            | Impact Level 4 — DoD CCSRG; Controlled Unclassified Information                                                                            |
| **IPC**             | Inter-Process Communication — the Rust ↔ JS boundary in Tauri (used only on the mobile data layer)                                         |
| **MDM**             | Mobile Device Management — enterprise app distribution and policy                                                                          |
| **Megolm backup**   | Matrix server-side encrypted room-key backup                                                                                               |
| **MSC3575**         | Matrix Spec Change — Sliding Sync — required at scale on both data layers                                                                  |
| **MSC4268**         | Matrix Spec Change — sharing room keys for past messages                                                                                   |
| **MatrixDataLayer** | The TypeScript interface implemented by both `TauriDataLayer` (mobile) and `WebDataLayer` (browser) — the seam between UI and Matrix logic |
| **NDJSON**          | Newline-Delimited JSON — audit log format                                                                                                  |
| **OIDC**            | OpenID Connect — auth protocol used for SSO                                                                                                |
| **PWA**             | Progressive Web App — web app installable to home screen on supported browsers                                                             |
| **RBAC**            | Role-Based Access Control                                                                                                                  |
| **SAST**            | Static Application Security Testing                                                                                                        |
| **SBOM**            | Software Bill of Materials                                                                                                                 |
| **SIEM**            | Security Information and Event Management                                                                                                  |
| **Sliding Sync**    | The MSC3575 alternative to classic `/sync` that scales by streaming only the user's current viewport                                       |
| **SW**              | Service Worker — browser script that handles push, offline caching, and PWA shell                                                          |
| **Sygnal**          | Matrix's reference push gateway                                                                                                            |
| **Tantivy**         | Rust full-text search library (Lucene-equivalent); used by the mobile data layer                                                           |
| **TauriDataLayer**  | The `MatrixDataLayer` implementation used in the mobile app — bridges to Rust via `invoke`/`listen`                                        |
| **VAPID**           | Voluntary Application Server Identification — key system for Web Push                                                                      |
| **vodozemac**       | Rust implementation of Olm + Megolm; native in mobile, WASM on web (via `matrix-sdk-crypto-wasm`)                                          |
| **WebDataLayer**    | The `MatrixDataLayer` implementation used in the browser — wraps `matrix-js-sdk`                                                           |

---

_End of design spec._
