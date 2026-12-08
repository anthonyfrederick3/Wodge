# Project Audit — Chat (Matrix client)

**Date:** 2026-07-02
**Scope:** Full-repo evaluation — architecture, security posture, engineering maturity, and readiness for the stated mission: a secure, scalable chat system for Air Force / DoD-wide use (replacing ad-hoc Signal group chats).
**Baseline commit:** `c8326dc` on `main`.

> **Point-in-time snapshot.** This reflects the repo on 2026-07-02; some specifics have since changed — see [audit #2](2026-07-02-project-audit-2.md) for the current state. Notably, the password-UIA encryption **reset** backstop described below was **removed 2026-07-03** (the SDK deletes key backups/4S before it can authenticate, so it can't be done safely); `resetEncryption` now refuses `Unsupported`.

---

## TL;DR

This is a genuinely impressive, security-conscious codebase — but it is important to be
precise about what it is: a **web-only client** for the Matrix protocol, roughly one week
old (425 commits since 2026-06-25), that assumes someone else runs the server. The
engineering quality is high and the security instincts are exactly right for a DoD
context. What is missing is everything *around* the client: CI/CD, a durable audit
trail, mobile, push notifications, and the entire production hosting / accreditation
story. As a foundation for an Air Force-wide Signal replacement it is a strong start;
as a deployable system it is roughly 40% of the way there.

---

## 1. What it actually is

A Matrix-protocol chat client built on `matrix-js-sdk@^41` (React 19 + TypeScript +
Vite), designed to run against a Synapse homeserver.

- **Smart strategic choice.** Matrix is the open, federated protocol underpinning
  several NATO and European government deployments. The team is not inventing a
  protocol or a crypto scheme.
- **No backend code in this repo.** The `docker-compose.yml` files spin up throwaway
  dev/verification Synapse instances only (`localhost:8008`, explicitly non-production).
- **Central abstraction:** the `MatrixDataLayer` contract (`shared-types/data-layer.ts`).
  Every hook/component talks to the interface, never the SDK directly. Two
  implementations exist — `WebDataLayer` (matrix-js-sdk + Rust WASM crypto) and
  `InMemoryDataLayer` (dev/tests) — kept honest by a shared contract-test suite in
  `src/data/__contract__/`. This seam is what will let a future Tauri /
  `matrix-rust-sdk` mobile layer slot in.
- **Dependency footprint is lean:** matrix-js-sdk, React 19, TanStack Query, Radix UI,
  Tailwind, an emoji picker. Small attack surface, nothing unusual or abandoned.

### Feature inventory (web side)

Rooms/timeline (optimistic send, reactions, edits, redactions, read receipts), Spaces
(tree, sub-space navigation, discovery/join, directory), DMs (auto-accept, presence),
full-history search (homeserver `/search` + loaded-timeline fallback + memory-only
encrypted-room index; `in:`/`in-space:`/`from:` operators, fuzzy fallback,
jump-to-event), moderation/RBAC (kick/ban/unban, redact, power levels), SSO login
(popup loginToken flow), an admin **Manage console** (server-level user
create/deactivate/password-reset, org-wide room oversight/destroy), hash-chained audit
logging, invisible E2EE (see below), PWA installable shell.

### Milestone status (per the team's own `docs/ROADMAP.md`)

| Milestone | Status |
| --- | --- |
| M0 Foundations | ✅ Done (web) |
| M1 Sign-in + room list | ✅ Done (password; SSO landed in M6) |
| M2 Room view + send/receive | ✅ Done (offline outbound queue deferred — IL-4) |
| M3 Spaces + DMs + responsive + PWA | 🟢 Mostly done |
| M4 Search + admin + audit | 🟡 Partial (admin ✅, search 🟢, audit web-only) |
| M5 Invisible E2EE | ✅ Done, real-Synapse-verified |
| M6 SSO / push | 🟡 SSO ✅, push ❌ (stubbed, needs Sygnal) |
| M7 Org config + SIEM sinks + release/SBOM | 🔴 Barely started |
| M8 Admin / IT console | ✅ Web-side complete |
| Mobile (Tauri / matrix-rust-sdk) | ❌ Not started (no `src-tauri/`) |

---

## 2. Security posture — the strongest part

- **No custom cryptography anywhere.** All E2EE delegates to the SDK's audited Rust
  crypto (`@matrix-org/matrix-sdk-crypto-wasm`, via `client.initRustCrypto`). The only
  direct WebCrypto use is SHA-256 for the audit hash chain — appropriate. Custom
  crypto would have been an automatic disqualifier; there is none.
- **Genuine IL-4 "nothing at rest" posture.** Access tokens, session state, media,
  search indexes, and the audit log are heap-only (`MemoryStore`, no localStorage);
  reload re-authenticates. Media renders via blob object URLs fetched `no-store`, so
  nothing hits the browser disk cache. No service worker by design. The one documented
  carve-out — encrypted E2EE key material persisting in IndexedDB (the same posture as
  Signal and Element) — is recorded as a deliberate decision awaiting formal
  organizational sign-off, not an accident.
- **E2EE done right:** single silent bootstrap mints one recovery key shown exactly
  once; new-device restore; password-UIA reset backstop _(since removed 2026-07-03 — see the note above)_; per-device verification and
  sign-out; explicit send-to-all isolation default with per-message authenticity
  shields for honesty; session-generation guards on every long crypto await so a
  retired session's callbacks can't leak key material into the next session's heap.
- **Admin authority never enters the browser.** Server-admin actions ride the signed-in
  user's own token against `/_synapse/admin`; Synapse authorizes every call
  server-side. `isServerAdmin()` is a UI-only probe that grants nothing. No shared
  service tokens in client JS ("model A", ratified).
- **Low XSS surface.** Messages render as plaintext through React escaping; zero
  `dangerouslySetInnerHTML` / `innerHTML` / `eval` in the codebase; search highlighting
  builds React nodes, never injected HTML.
- **Default-deny log scrubbing** (`src/lib/log-safe-fields.ts`): any field not
  explicitly allowlisted is `[redacted]` — passwords, tokens, message bodies, display
  names can't leak into log sinks.
- **Secrets hygiene clean:** no hardcoded production credentials; only dev-fixture
  values and the documented dev-only `admin/admin` Synapse bootstrap.
- **Auditing of sensitive actions:** every moderation/admin/crypto mutation records
  success/denied/failed with no key or password material, SHA-256 hash-chained and
  tamper-evident.

### Security findings

| Severity | Finding |
| --- | --- |
| **Medium** | **No Content-Security-Policy or security headers anywhere.** `index.html` ships no CSP; no serving-tier config exists in-repo. Residual XSS risk is low today, but CSP, `frame-ancestors`, HSTS, and Referrer-Policy are expected defense-in-depth for a DoD app (the SDK's WASM will need an explicit `wasm-unsafe-eval` policy). |
| **Medium** | **Client audit log is heap-only and ephemeral** — capped at 1,000 entries, lost on reload, no SIEM/on-disk sink (deferred to M7/Tauri). The authoritative audit trail for accountability is undecided. |
| **Low–Med** | **IL-4 at-rest carve-outs pending org sign-off** — persisted crypto store (IndexedDB) + non-secret `device_id` (localStorage). Browser-origin isolation only; weaker than a native OS-keychain path. Documented and deliberate, but unsigned. |
| **Low** | SSO sessions cannot yet run destructive security ops (device sign-out, encryption reset) — no SSO UIA flow; password-only today. |
| **Low** | Multi-tab crypto-store locking relies on `navigator.locks` + `indexedDB.databases()`; older Firefox falls back to memory-only crypto. Self-documented open edge. |
| **Info** | The parsed-but-unrendered HTML `formatted_body` field is a dormant XSS surface — it activates the moment rich-text rendering lands without a sanitizer (DOMPurify + Matrix tag allowlist). |
| **Info** | Dev `admin/admin` credentials in `scripts/matrix-dev.sh` are dev-only; ensure production Synapse never ships with them. |

---

## 3. Engineering maturity

**Excellent code discipline:**

- Strict TypeScript (`strict`, `exactOptionalPropertyTypes`, `noUncheckedSideEffectImports`, …), type-aware ESLint (`strictTypeChecked`) at `--max-warnings=0`, Prettier enforced.
- 146 test files (~42% of the codebase), colocated; property-based tests (fast-check); an **80% coverage gate** in `vite.config.ts`.
- The dual-implementation **contract-test harness** (29 contract files) is a mature pattern rarely seen at this project age.
- An opt-in integration suite has been **run green against a real Synapse**, including two-account invite and audit-denied flows; `verification/` holds a manual runbook + throwaway Synapse for the rest.
- Near-zero tech debt markers: one genuine TODO in the whole codebase, no `@ts-ignore`.
- Honest, current self-tracking in `docs/ROADMAP.md`.

**Weak spots:**

- **No CI/CD.** `.github/` is absent. The quality gate is run manually before each commit — this does not survive a second contributor, let alone an ATO process.
- **No E2E tests** (planned `e2e/` Playwright suite does not exist).
- `src/data/web/WebDataLayer.ts` is a **4,589-line god-file** that will resist maintenance.
- Classic sync (`initialSyncLimit: 20`), **not sliding sync**; the message list uses `content-visibility` skipping, **not true virtualization** — both are latent concerns at very large account/room sizes.
- `docs/implementation-inventory.md` has drifted from reality (aspirational paths, absent directories); the ROADMAP acknowledges this.

---

## 4. Gaps for the DoD-wide mission

1. **No durable audit trail** — the biggest compliance blocker. Decide the
   authoritative sink (Synapse-side, SIEM, or the deferred client sinks) and build it.
2. **No CI/CD, no E2E** — stand up a pipeline enforcing the existing gate + coverage
   before any team growth.
3. **The server side doesn't exist.** Scalability to the Air Force as a whole is
   mostly a homeserver/infrastructure question — hardened Synapse deployment, TLS,
   federation policy, identity integration, HA, retention — none of which is in scope
   of this repo yet.
4. **Mobile and push don't exist.** No `src-tauri/`; push is stubbed (needs Sygnal +
   service worker). For replacing Signal group chats, mobile with push is table
   stakes — this is the largest remaining product build.
5. **Serving-tier hardening absent** — CSP/security headers, client Dockerfile,
   release artifacts, SBOM (a DoD supply-chain requirement).
6. **Admin scaling is thin.** Model A requires each admin to personally hold Synapse
   server-admin rights, wielded from browser JS. Fine for a pilot; org-wide you likely
   want the server-side token-broker (model B, already identified in the roadmap) plus
   bulk provisioning / SCIM / directory sync, which do not exist.

---

## 5. Recommended priority order

1. **Stand up CI/CD immediately** (the gate already exists; automate it).
2. **Decide and build the durable audit story** (authoritative sink + export).
3. **Define the production homeserver/hosting architecture** — that is where
   "scalable to the DoD" actually lives.
4. **Get the IL-4 at-rest carve-out formally signed off.**
5. **Mobile + push** — the biggest remaining chunk of product work.

**Bottom line:** the hard-to-fix things — architecture, protocol choice, crypto
discipline, testing culture, IL-4 awareness — are all right. The missing pieces are
large but well-understood, and the team's own roadmap tracks them honestly.
