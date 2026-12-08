# Project Audit #2 — Chat (Matrix client)

**Date:** 2026-07-02 (follow-up to the first audit earlier the same day)
**Baseline:** `bb4219b` on `main` — **31 commits** past audit #1's baseline (`c8326dc`).
**Scope:** Full-repo re-evaluation — architecture, security, engineering maturity, and DoD-mission readiness — with a focus on **what changed since audit #1**.
**Method:** three independent evaluators (security / engineering+scale / features+mission) read the current code fresh; findings synthesized below. Companion HTML: `2026-07-02-project-audit-2.html`.

---

## TL;DR

The picture from audit #1 holds: a **genuinely strong, security-literate, web-only Matrix client** whose engineering discipline is well above average — and a mission that is still mostly *the system around the client* (production server, mobile + push, durable audit trail), none of which lives in this repo. Since audit #1, real infrastructure landed — **CI/CD, a hardened serving tier + SBOM, the audit-sink decision, and the SSO-UIA data-layer core** — plus a large internal cleanup (the `WebDataLayer` god-file split, a room-list scale-bug fix, shield hardening). None of it touches the three biggest gaps, so the needle moves only a little: **≈45% toward a deployable DoD-wide system** (up from ≈40%).

Two findings are worth surfacing loudly this round:

- **NEW (Medium):** the persisted E2EE key store is opened with **no application-layer encryption key** — the "encrypted keys on-device" framing overstates the current state; it's an ATO risk decision, not a bug.
- **NEW (usability):** the **SSO-UIA core shipped this session is not wired into production** — an SSO account currently has *no* path to device sign-out or encryption reset.

---

## What changed since audit #1

The 31 commits since `c8326dc`, grouped:

- **CI/CD ✅ (was the #1 "Absent").** `.github/workflows/ci.yml` runs the full gate on push/PR — lint + typecheck + `format:check` + `test:coverage` at the 80% threshold — plus a **CycloneDX SBOM** artifact. First runs green.
- **Serving-tier hardening ✅ (new).** `deploy/` — a multi-stage `Dockerfile` → unprivileged nginx with a complete **CSP** (incl. the `wasm-unsafe-eval` the crypto WASM needs) + the full security-header set (HSTS, `frame-ancestors 'none'`, nosniff, Referrer-Policy, Permissions-Policy, COOP/CORP). Docker-build-verified.
- **Audit-sink destination DECIDED (was "undecided" — audit #1's #1 compliance blocker).** Authoritative record is server-side (homeserver → SIEM/WORM, 7-yr, NIST 800-53 AU-9/AU-11); the browser recorder is **relabeled non-authoritative** in-product + at the source. Full decision + control mapping in `docs/audit-trail-architecture.md`. (The durable sink itself is still unbuilt infra.)
- **SSO user-interactive-auth core (M6, new).** `signOutDevice` + `resetEncryption` now detect an `m.login.sso` UIA challenge and drive it via an injected handler (`uia-sso.ts`, `satisfyUia`); password path real-Synapse-verified. UI wiring pending (see findings).
- **`WebDataLayer.ts` god-file split.** 4,589 → **3,687 lines** across ~10 extracted helper modules — behaviour-preserving, contract- + integration-verified after each step. (Improved, not resolved — still the largest file by ~2×.)
- **Review-fix sweep + a real scale bug.** ~15 P/S/RC/RD review findings fixed; a user-reported **room-list truncation** (capped at the first 100 rooms) fixed via `fetchAllPages`; E2EE **shield hardening** (cleartext `sent_in_clear`, live refresh on late-decrypt + trust change).
- **Decisions recorded:** biometric sign-in = WebAuthn/passkeys at the IdP (no app build; milestone-tracked); `implementation-inventory.md` soft-retired as superseded.

---

## Security posture — still the strongest part

**Strengths (re-verified this round):** no custom cryptography (full delegation to the audited Rust WASM crypto; the only direct WebCrypto is the audit SHA-256 chain + `randomUUID`/`getRandomValues`); access token never persisted (heap-only `MemoryStore`, reload re-authenticates); **server-authoritative RBAC** (every admin action rides the user's own token against `/_synapse/admin`; `isServerAdmin` is a non-throwing hide-only probe); clean XSS surface (zero `dangerouslySetInnerHTML`/`innerHTML`/`eval`); **default-deny** recursive log scrubber; hardened SSO flow (heap-held CSRF nonce validated client- + server-side, origin-checked postMessage, single-use loginToken); the destructive-reset data-loss guards added this session; and an audit recorder that is honestly framed as non-authoritative.

### Findings

| Sev | Location | Finding | Why it matters (IL-4/CUI) |
| --- | --- | --- | --- |
| **Medium** | `WebDataLayer.ts` crypto init (`~:710`) | **Persisted Rust crypto store opened with no `storageKey`/`storagePassword`** → the IndexedDB crypto store is **unencrypted at the application layer**; `persistCrypto` defaults ON in the browser. | E2EE key material (Megolm sessions, cross-signing + backup key cache) is at rest protected only by browser-origin isolation + OS full-disk encryption. Local-disk access → decrypt captured ciphertext. The `e2ee-decision` "persist *encrypted* keys on-device" wording overstates the current state. Document as an explicit residual-risk acceptance in the ATO memo; reconsider a platform-keystore-derived `storageKey` if the endpoint-FDE assumption weakens. |
| **Low** | `adapters/events.ts` (`~:209`) + send path | **Dormant HTML surface** — `formatted_body`/`org.matrix.custom.html` is parsed into `content.html` and emitted, but **no component renders it** and **no sanitizer (DOMPurify) is in the tree**. | Not an active XSS today. But it's a loaded sink: the first dev who renders `content.html` introduces stored XSS with no sanitizer to catch it. Drop the field until needed, or gate any future render behind a sanitizer. |
| **Low** | `deploy/nginx.conf` | `style-src 'unsafe-inline'` (Radix inline positioning styles). | CSS-injection surface (attribute-selector exfil / UI-redress), no script exec. Acceptable + documented; migrate to nonce/hash if Radix allows. |
| **Low** | `deploy/nginx.conf` + README | `connect-src` ships a literal `https://REPLACE-WITH-YOUR-HOMESERVER` placeholder. | Deploy-time footgun — fails closed (blank app), documented, but the shipped default CSP is non-functional until pinned per enclave. |
| **Info** | `deploy/nginx.conf` | No CSP `report-uri`/`report-to`; no `upgrade-insecure-requests`. | Loses violation telemetry useful for detecting injection attempts in a CUI environment. |
| **Info** | `audit-recorder.ts` | Hash-chain is tamper-*evident* only within a live heap buffer held by the audited party. | Correctly acknowledged as non-authoritative — sound design; flagged so no one mistakes the client chain for a trust anchor. |

**Verdict:** unusually disciplined and security-literate; the one item warranting a documented decision is the app-layer-unencrypted crypto store (a real but tension-laden gap — invisible-reload UX vs. at-rest key protection — that leans on endpoint FDE). Everything else is low/informational; nothing exploitable in the current build.

---

## Engineering maturity — reference-quality correctness engineering

**Measured:** 150 test files; ~1,460–1,500 test cases across 284 `describe` blocks; **28 contract domains each run against *both* `InMemory` + `Web`** impls; **0** `@ts-ignore`/`@ts-expect-error`, **0** `as any`, 11 (justified) `eslint-disable`, **1** `TODO`; 80% coverage gate enforced in CI; a 1,123-line real-Synapse integration suite (env-gated, incl. two-account flows); strict TS (`exactOptionalPropertyTypes`, `noUncheckedSideEffectImports`, …) + `strictTypeChecked` lint at `--max-warnings=0`.

**Weak spots:**

- **No E2E layer at all** — no `e2e/`, no Playwright. The biggest hole in the test pyramid; browser flows (auth redirects, routing, the SSO popup) are covered only indirectly.
- **Property-based testing is nominal** — `fast-check` is a dependency but used in **exactly one file** (`lib/log.test.ts`). Prime candidates (DTO adapters, `paginate`/`fetch-all-pages`, power-level math) are example-tested only.
- **`WebDataLayer.ts` is still a god file — 3,687 lines.** The extraction is real and helped, but the single class implementing ~65 interface methods remains the largest source file by ~2× and a merge-contention surface.
- **CI has no dependency-vulnerability gate** (no `npm audit`/OSV step) — the SBOM provides provenance but nothing scans it; and CI runs no integration/E2E and is single-job/single-OS.
- **Stale sync-capability promise** — `supportsSlidingSync: false` is hardcoded with a comment that it "gets probed properly in M2"; that probe was never built.

**Scale ceilings (latent, not active):**
1. **Classic `/sync`, not sliding** (`initialSyncLimit: 20`, memory-only store) — initial-sync time + memory grow O(rooms). Upgrade: matrix-js-sdk Sliding Sync behind the existing `supportsSlidingSync` flag + a real `/capabilities` probe.
2. **No list virtualization anywhere** — the timeline and the **room list** both mount one DOM node per item; `content-visibility` exists **only on message rows** (not the room list), and it skips off-screen paint but keeps every node mounted. Timeline scrollback grows unbounded (`setLimit(l => l + 50)`). Upgrade: `@tanstack/react-virtual` on both lists.
3. **Room list drains all pages** (`fetch-all-pages`, by design — the list is local/complete) — cheap + correct, but it feeds the unvirtualized render (#2), so fixing #2 neutralizes it.

**Verdict:** high engineering maturity — the contract-tested dual data layer, zero type-escape-hatches, and enforced coverage gate are reference-quality. Gaps are on the *edges* of the pyramid (no E2E; property-testing present-but-unused) and in *forward* scale (sliding sync, virtualization), both latent at the current target and roadmap-tracked.

---

## Feature inventory + mission readiness

| Area | Status | Note |
| --- | --- | --- |
| Sign-in — password | ✅ Done | |
| Sign-in — SSO/OIDC | 🟢 Partial | popup loginToken flow works; per-IdP buttons + `supportsSso` gating open; **SSO-path e2e never run** |
| Sign-in — biometric | ⚪ Decided, no build | delegate to IdP via WebAuthn/passkeys; dependency is IdP config, not this repo |
| Rooms + timeline (send/edit/redact/react/receipts) | ✅ Done | optimistic send + resend/cancel |
| Offline outbound queue | 🔴 Deferred | blocked by IL-4 at-rest decision |
| Spaces / DMs | ✅ Done | tree, subspaces, discovery/directory; DM auto-accept + presence |
| Search | 🟢 Done (web scope) | server `/search` + loaded scan + memory-only encrypted-room index + operators + fuzzy; **persistent/offline index missing** (IL-4-gated) |
| Moderation / RBAC | ✅ Done | kick/ban/redact/power-levels |
| Server admin console (M8) | ✅ Web-side done | user create/deactivate/reset + org-wide rooms, model A; **org config, model-B broker, SCIM missing** |
| E2EE — bootstrap/restore/reset, per-room, devices, shields | ✅ Done | single-flight, session-guarded, real-Synapse verified; shields incl. `sent_in_clear` + live refresh |
| E2EE — enable-encryption on an *existing* room | 🔴 Missing | create-time only (`CreateRoomInput.encrypted`; no field in `RoomSettingsPatch`) |
| E2EE — interactive verification | 🟡 Guidance only | **no SAS/emoji device or cross-user verification UI** |
| SSO user-interactive-auth | 🟡 Data-layer only, **NOT wired** | `selectDataLayer` never passes `ssoUiaHandler` → SSO accounts hit `ssoUiaUnavailable`; no popup UI; not e2e-verified |
| Push notifications | 🔴 Stubbed | `enablePush`/`disablePush` throw Unsupported; no Sygnal, no service worker |
| Audit logging | 🟡 Partial (non-authoritative) | heap-only, hash-chained, 1,000-cap, lost on reload; **durable/SIEM sink missing** (decided, not built) |
| PWA | 🟢 Install-only | manifest + icons; **no service worker by design** (IL-4) — not offline-capable |
| Serving tier / CI / SBOM | ✅ Done in-repo | Dockerfile + full CSP; CI gate + CycloneDX SBOM; **no E2E** |

### Top mission gaps (owner-tagged)

1. **The server side doesn't exist in this repo — [INFRA].** Only throwaway dev Synapse. Hardened production Synapse, TLS/federation policy, HA, retention, identity, ATO — the single biggest gap; "scalable to the DoD" mostly lives here.
2. **Mobile + push — [CODE/product].** No `src-tauri/`, no `matrix-rust-sdk`; push fully stubbed. Table stakes for a Signal-group replacement; the largest remaining product build.
3. **Durable audit sink / SIEM — [INFRA + small CODE].** Destination decided (server-side WORM/SIEM, AU-9/AU-11) but unbuilt; the client→server emit is designed, not built. Today's only trail is ephemeral heap.
4. **IL-4 at-rest carve-out sign-off — [DECISION].** Persisted crypto store + `device_id` await formal org sign-off (and see the Medium finding — the store is currently app-layer-unencrypted). Code is ready; the blocker is a signature.
5. **Admin scaling — [DECISION + INFRA + CODE].** Model A (each admin holds Synapse server-admin, wielded from browser JS) → org-wide wants model B (server token broker) + SCIM/bulk — none built.
6. **SSO-UIA not usable end-to-end — [CODE].** Data-layer plumbing exists but the popup handler is never wired, so SSO accounts **cannot** sign out a device or reset encryption today; also blocks SSO/biometric step-up.
7. **Interactive E2EE verification — [CODE].** Guidance only; needed before strict MSC4153 isolation.
8. **No E2E tests — [CODE].** Planned Playwright `e2e/` does not exist.

### Readiness: ≈45% toward a deployable DoD-wide system

The web client itself is ~85–90% feature-complete and unusually well-engineered, but it's roughly **half** the total system; the other half (production server 0% in-repo, mobile+push 0%, durable audit sink designed-but-0%-built) is largely unbuilt. The +5 over audit #1 reflects CI/CD, the serving tier + CSP, the audit-sink decision, and the SSO-UIA core — none of which touch the three largest gaps, so the needle only nudges.

---

## ROADMAP-vs-code drift (honest, minor)

The ROADMAP tracks the code closely — more than most projects. Nits found:

- **SSO-UIA billing** — correctly flagged "core landed / UI pending," but a reader could miss the practical consequence: the shipped build **cannot** run these destructive ops for SSO accounts at all today.
- **`WebDataLayer` line count** — ROADMAP says 3,608; actual **3,687** (grew ~79 with the SSO-UIA additions). Cosmetic.
- **ROADMAP header** says "Last updated 2026-06-30" while its body carries 2026-07-02 decisions.
- **"Device verify surface"** — accurate (it's guidance, not a button), but the word "verify" could mislead a casual reader.

---

## Recommended priority order

1. **Wire the SSO-UIA handler + build the popup UI** — finishes a feature that's *shipped but dead* for SSO accounts (cheap, in-repo; e2e still needs an OIDC Synapse).
2. **Stand up an E2E layer** (Playwright) — the biggest test-pyramid hole; also the only way to verify the SSO popup flow.
3. **Harden CI + release** — add a dependency-vuln gate (`npm audit`/OSV) and a tagged, SBOM-attested image release pipeline.
4. **Record the crypto-store at-rest risk decision** in the ATO memo (and evaluate a platform-keystore `storageKey`) — align the code/framing with reality.
5. **The big infra (yours to direct):** production homeserver architecture, the durable audit/SIEM sink (destination likely dictated by the ATO), and the mobile + push build.
6. **Housekeeping:** drop or sanitizer-gate `formatted_body`; add list virtualization when room/timeline sizes warrant; wire the sliding-sync capability probe.

**Bottom line:** the hard-to-fix things remain right — architecture, crypto discipline, IL-4 posture, test culture — and this round added the delivery scaffolding (CI, serving tier, SBOM) and a decisive audit-trail direction. The remaining work is large but well-understood and honestly tracked; the two items to *act on soon* are wiring the SSO-UIA feature you already built and recording the crypto-store-at-rest decision.
