# Project Audit #3 — Chat (Matrix client)

**Date:** 2026-07-04
**HEAD:** `d9a87a9` on `main`
**Prior baselines:** audit #1 `c8326dc` (≈40%), audit #2 `bb4219b` (≈45%) — **53 commits past audit #2**.
**Scope:** Full-repo re-evaluation — architecture, security, E2EE, testing/CI, performance/scale, and DoD-mission readiness — focused on **what changed since audit #2**.
**Method:** To counter author bias, six independent reviewers each audited one dimension (security/E2EE, the new Tauri native layer, architecture, testing/CI, compliance/readiness, performance/scale), reading and **verifying every finding against source**. The results below are theirs, synthesized and de-duplicated.

---

## TL;DR

The picture from audits #1–#2 holds: a **security-literate, web-only Matrix client** that is ~90% feature-complete atop reference-quality engineering — and a mission still gated on the **system around the client**. This round **closed nearly every actionable in-repo item audit #2 raised** (the E2E layer, a dependency-vuln gate, a gated release + SBOM pipeline, the now-wired SSO-UIA popup, enable-encryption-on-an-existing-room, the runtime config loader) and **de-risked the single largest milestone** by building and running a real `matrix-rust-sdk`/Tauri slice against a live Synapse. Security remains the strongest dimension — the six-way review found **no Critical, High, or Medium security issue**, only defense-in-depth Lows.

But be precise about the nature of the progress: much of it is **decisions, handoff docs, and de-risking spikes** rather than shippable production capability, and the three pillars blocking accreditation — a **production homeserver**, a **built** authoritative audit + E2EE-records-archival trail, and **mobile + push** — remain **0% built**. Two in-code themes also stand out: the client still runs **classic `/sync` with no member/room scoping** (the load-bearing scale risk at DoD-wide account sizes), and the **new native path is honest but untested and absent from CI**. Net: **≈50% toward a deployable DoD-wide system (+5 over audit #2)** — genuine, well-tracked motion, but "same three walls, better ladders."

```
Strong foundation  ██████████████████████████░░░░░░░░░░░░░░░░░░░░░░░░░  ≈50% toward deployable
```

---

## What changed since audit #2 (verified)

- **Runtime config loader ✅** (was a stub returning `localhost`). `loadRuntimeConfig` fetches a deployment-provided `/config.json` (homeserver URL / branding / feature flags), **fails closed in production** (missing/malformed/hung config → error screen, never a silent revert to dev defaults), with https-or-loopback URL validation and a 5 s timeout. Build-once, deploy-anywhere.
- **Enable-encryption-on-an-existing-room ✅** (audit #2's "🔴 Missing") — one-way, contract-tested on both layers, data-layer readiness-guarded, with a discoverable create-time toggle.
- **Native (Tauri / `matrix-rust-sdk`) foundation ✅ built + verified** (audits #1–#2: "no `src-tauri/`"). A real Rust crate (reusable `state`/`error`/`dto`/`bridge`/`commands` core) that **compiles**, plus a standalone spike that ran `login → create → sync → list` **against a live Synapse**, plus a `TauriDataLayer` (all 66 contract methods) gated behind `VITE_TAURI_DL`.
- **Two adversarial review rounds landed** (F1–F7, then G1–G7 + P1/P2): COOP `same-origin-allow-popups` (SSO popups), the O(n²)→O(n) list-drain fix, no public source maps, the forged-own-sender shield fix, popup timeouts, the concurrency-limiter guards, and the config fail-closed hardening.
- **Two decisions ratified:** crypto-recovery = admin-mediated + a **transparent compliance-archival member** (Audit-Bot pattern; grounded in FRA + NARA GRS 6.1, not the "CUI mandates 7yr" misconception); and the crypto-store-at-rest FDE residual.
- **`docs/go-live.md`** handoff guide (dev template → live deploy) + the deployment-handoff model (the live homeserver is a receiving team's job).

---

## Top findings (cross-dimension, most severe first)

| #   | Sev      | Dimension     | Finding                                                                                                                                                                     |
| --- | -------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | **High** | Perf / scale  | Classic `/sync` (`initialSyncLimit:20`, **no room filter, no `lazyLoadMembers`**) into a heap-only `MemoryStore` — full-account initial sync on every (re-)auth; scales with the account, not the viewport. |
| A2  | **High** | Testing       | The **entire native path is unverified** — ~380 LOC of Rust with **0 tests**, not built/linted/tested in **any** CI job; `TauriDataLayer.ts` at **0% coverage** and outside the contract suite.            |
| A3  | **Med**  | Testing       | The real-Synapse integration suite is reported **failing at HEAD** (a device-shield assertion) and is **env-gated out of CI**, so nothing catches the regression; the "run green" claim is stale.          |
| A4  | **Med**  | Arch / Tauri  | **DTO drift is unguarded** — Rust `dto.rs` hand-mirrors 4 of ~20 DTOs (hard-zeros `unread`/`powerLevel`/`lastActivityTs`; `String`s where TS has literal unions); no codegen, no round-trip test.           |
| A5  | **Med**  | Architecture  | `WebDataLayer.ts` is still a **3,579-line god-class** — only *stateless* helpers were extracted; the stateful **crypto/session engine (~L489–1596)** remains inline.                                        |
| A6  | **Med**  | Tauri         | `current_session` holds the client `Mutex` **across a network `await`**, so a slow homeserver stalls `logout`/`list_rooms` — and violates the module's own "clone out, release" rule.                       |
| A7  | **Med**  | Tauri         | **Login error-code drifts** between layers: Rust maps 403→`Forbidden`, but a bad password is a 403 the web layer maps to `NotAuthenticated` — native shows a different/wrong message for the same failure.  |
| A8  | **Med**  | Perf          | Timeline **and** room list are **unvirtualized** — each re-derives O(N) (map+sort) and re-renders on every live event; `content-visibility` skips paint only, not JS re-derivation / reconciliation / node count. |
| A9  | **Med**  | Testing       | The **80% coverage gate is global-only** (no per-file floor), so 0%-covered live files (`admin-helpers.ts`, `TauriDataLayer.ts`) sail through behind a 95% aggregate.                                       |

The remaining findings are Low / defense-in-depth and are listed per dimension below.

---

## 1. Security posture — still the strongest part

The six-way review found **no Critical, High, or Medium security issue.** Adversarially verified clean: **no custom crypto** (only WebCrypto SHA-256 for the audit chain + `randomUUID` nonces); `enableRoomEncryption` gated by `isEncryptionReadyForRoom`; session-generation guards fence every crypto callback + the mid-init store wipe; the `sent_in_clear` shield correctly flags a *remote* forged-own-sender cleartext (skips local echoes by `raw.status`, not sender); SSO/CSRF is triple-guarded (`randomUUID` state, single-use, origin+shape-checked message, server re-check); web at-rest is heap-only (`MemoryStore`, no localStorage bar the documented non-secret `device_id`); Tauri capabilities are `core:default` only (no fs/shell/http/updater); zero `dangerouslySetInnerHTML`/`innerHTML`/`eval`; default-deny log scrubbing redacts error objects. Audit #1's Medium **"no CSP/security headers" is fixed** (nginx: full CSP + HSTS + COOP + source-map-404; the native webview has its own CSP).

| Severity | Finding                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Low**  | The `isValidHomeserverUrl` guard (https-or-loopback) that protects the SSO `window.open` sink **is not applied at the login boundary**: in an *unpinned* deployment the user-typed URL flows through the lenient `normalizeUrl` (any host, incl. cleartext `http://`) into the SSO popup + password `baseUrl`. Moot in the intended pinned posture; reuse the guard at submit. |
| **Low**  | Native `login_password` builds the SDK client from an arbitrary `server` string with **no scheme/TLS enforcement** (`commands.rs:23`). Flag-gated + non-prod today; validate in Rust before it ships.          |
| **Low**  | **Native reload no longer re-authenticates** — the Rust `Client` uses an in-memory store (token/keys in process RAM, nothing on disk), but a webview reload doesn't restart the Rust process, so the session survives — diverging from the web IL-4 "reload re-auths" invariant. Not a disk-at-rest violation; an assumption the accreditation team must re-baseline for native. |
| **Low**  | Tauri CSP ships dev residue (`http://localhost:8008`) + the unreplaced `REPLACE-WITH-YOUR-HOMESERVER` placeholder, baked into the binary with no build-time guard.                                              |

**Verdict:** unusually disciplined and security-literate; the new surfaces (config loader, native shell, SSO-UIA) hold up with only defense-in-depth items. The two worth the accreditation team's attention are the unpinned login-boundary URL validation and the native "reload re-auths" divergence — plus a standing mandate that any future native persistent store use OS-keychain-backed store encryption before it ships.

---

## 2. The native (Tauri) foundation — new since audit #2

A small, conservative, **honest** foundation: **5 of 66** methods wired, the rest fail loudly through one `unsupported` helper; the incomplete layer **can't auto-select** (gated on `isTauri() && VITE_TAURI_DL`, statically DCE-able); the registered-but-stubbed `list_rooms`/`get_room` are deliberately left `unsupported` on the TS side so **no partial/wrong DTO ever reaches the UI**; logout aborts the sync task before dropping the client; the in-memory store keeps "nothing on disk." **No Critical/High** issues. The Medium risks are bounded but real: the `Mutex`-across-`await` (A6), the login error-code drift (A7), and **zero backend tests + no CI compile gate** (A2). Lower items: stubs `throw` synchronously rather than rejecting a Promise; the sync forwarder emits one untagged `room.updated` **per room per sync** (over-invalidation once wired); the "no at-rest" property rests on *omission* (no explicit store assertion/test) rather than a guard. **Biggest ask:** the two load-bearing safety properties (no at-rest secrets, no cleartext homeserver) rest on manual steps, not enforced guards — harden those first.

---

## 3. Engineering maturity — reference-quality, with two structural weaknesses

**Measured (verified):** **156 test files**, **1,612 passing** (+20 skipped) unit/component tests + **9 Playwright** specs; **95.5% stmts / 89.9% branch / 95.9% funcs**; **27 contract domains run against both `InMemory` + `Web`**; **0** `@ts-ignore` / `@ts-expect-error` / `as any` / `TODO`/`FIXME` across `src` (product code has just 2 narrow `as unknown as`); strict TS + `strictTypeChecked` lint at `--max-warnings=0`; a reusable `gate.yml` (audit + lint + typecheck + format + coverage + Playwright + SBOM) fronting both CI and a semver-/on-main-gated release.

**Two structural weaknesses (both Med):**

- **The god-class persists (A5).** The 4,589→3,579-line reduction extracted only pure helpers; the stateful crypto/session engine (login, bootstrap, secret storage, device verdict, crypto-store lock/sweep/wipe, IndexedDB deletion — ~L489–1596) is still inline. A `CryptoSessionManager` is the obvious next extraction.
- **The third implementation isn't contract-tested (A2/A4).** `TauriDataLayer` is in the contract file only in comments; its sole guarantee is the compile-time `implements` signature. Combined with hand-mirrored, un-codegen'd Rust DTOs, the "kept honest by a shared contract suite" property does not extend to the native layer.

**Testing-pyramid gaps:** the native path is 100% unverified (A2); the real-Synapse/E2EE suite is env-gated out of CI and reported red at HEAD (A3); the coverage gate is global-only so 0% files pass (A9); E2E is backend-free with **no SSO-popup path** and no real login→sync; property-based testing (fast-check) is present but used in only 2 files; PRs never run a full `vite build`.

---

## 4. Performance & scale

Correctness-first and clearly responsive to prior feedback — the single-pass list drain is **genuinely fixed** (`listRooms`/`listSpaces` are O(R log R), no nested loops), every in-memory cache is **explicitly bounded** (media LRU 256, encrypted-search index 20k, search crawl 1000/query), query invalidation is scoped + microtask-coalesced on the web path, and network fan-out is concurrency-limited. But:

- **A1 (High):** classic `/sync` with no room/member scoping into a heap-only store is the load-bearing risk — a DoD-wide account (hundreds–thousands of rooms) pays a full-state initial sync that grows with the account and **re-runs on every reload** (IL-4 = re-auth = full initial sync). Sliding sync is hard-coded off and never probed. **The** bottleneck.
- **A8 (Med):** neither timeline nor room list is virtualized; each re-derives O(N) and re-renders the whole window/list per live event (`content-visibility` mitigates paint only). Deliberately deferred — defensible for pilot, sharpens at extreme scale.
- **Med:** the admin "all-members" aggregate is concurrency-bounded but **total-request-unbounded** (~2 requests/room over every manageable room), held in one map, rendered unvirtualized.
- **Low:** server-admin Users/Rooms views fetch a single 500-row page (data layer paginates correctly; the UI never requests page 2) — an oversight-completeness gap on a large homeserver. First `getTimeline` hydrates reactions N+1.

**Verdict:** functionally sound and safe for **pilot / unit scale**; **not yet ready for very-large-account DoD-wide** until sliding sync (or at minimum `lazyLoadMembers` + a room filter) lands and the timeline/room-list get real windowing.

---

## 5. Compliance & DoD-mission readiness

The web client is ~90% feature-complete and unusually well-engineered, but it is roughly **half** the total system; the other half is largely unbuilt. The three accreditation-blocking pillars have not advanced from **decided** to **built**:

| Sev      | Mission gap                                                                                                                                    | Owner / evidence                                                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **High** | **Authoritative durable audit trail: DECIDED, 0% built.** No server sink, no SIEM ship, even the designed client→server emit is unbuilt; the only trail is the ephemeral heap recorder (1000-cap, non-authoritative). | `audit-trail-architecture.md`; `go-live.md §4`. Blocks AU-9/AU-11 for the ATO.   |
| **High** | **Production homeserver: 0% in-repo.** System-of-record, TLS, federation policy, retention, identity, HA all punted to the receiving team.     | `go-live.md §0/§1/§7`; dev-only compose. "DoD-wide" scalability lives here.       |
| **High** | **E2EE records-archival (compliance member): DECIDED-only.** No compliance service account, auto-invite, "recorded for compliance" indicator, or admin re-provision tool. | `crypto-recovery-and-archival-decision.md §4`. FRA/FOIA basis is sound; build is pending. |
| **High** | **Mobile + push: not built.** Push stubbed on both layers; the native port (~60 Rust methods + packaging/signing/MDM) is weeks and unstarted.   | `WebDataLayer.ts` / `TauriDataLayer.ts` `enablePush` throw; no Sygnal.            |
| **Med**  | **IL-4 at-rest carve-outs still unsigned** (web crypto store no `storageKey`; `device_id` in `localStorage`) — code ready, awaiting the ATO signature. | `crypto-store-at-rest-decision.md`. Blocker is a signature, not code.             |
| **Med**  | **Native adds a new at-rest trigger point** — the planned keychain-persisted crypto store + tokens in the Rust process will open a surface the web FDE residual doesn't cover; the at-rest sign-off must be re-run and expanded at the native milestone. | `tauri-spike.md §4`. Also where outbound-queue persistence + Tantivy + biometric land. |
| **Med**  | **Admin scaling is model A only**; model-B token broker + SCIM/bulk provisioning unbuilt. **SSO/OIDC is wired but never verified end-to-end** against a real IdP (the intended primary auth). | `go-live.md §3/§5`; `ROADMAP`.                                                    |
| **Low**  | Release builds a tarball + SBOM but **publishes no container image** (registry/auth punted); interactive device verification (SAS) is guidance-only, no UI. | `release.yml`; components grep.                                                   |

**Readiness: ≈50% toward a deployable DoD-wide system (+5 over audit #2).** The +5 reflects real motion — the closed in-repo items, the de-risked native milestone — atop a now-~90%-complete web client. But it's honest to note that much of this round is decisions, docs, and spikes rather than shippable production capability, and the newly-ratified archival decision actually *adds* tracked build scope even as it strengthens the compliance rationale. The big rocks (server, built audit/archival trail, mobile+push) have not moved from decided to built.

---

## 6. Recommended priority order

1. **Put the native path under CI + tests before it grows** (A2/A4) — a `cargo build`/`clippy`/`fmt` + `cargo test` job, and bind `TauriDataLayer` into the contract suite; adopt ts-rs/typeshare so the Rust DTOs can't silently drift. This is the cheapest way to stop the newest, riskiest surface from decaying.
2. **Close the sync/scale risk** (A1) — at minimum `lazyLoadMembers` + a room filter now; sliding sync before DoD-wide. This is the load-bearing scale bottleneck.
3. **Verify + fix the red integration test** (A3) and add a **per-file coverage floor** (A9) so 0% files can't hide behind the aggregate.
4. **Build the authoritative audit + E2EE-archival trail** — the top accreditation blocker, now decided; start the server-side sink + the transparent compliance member.
5. **Harden the two Tauri Meds** (A6 mutex-across-await, A7 login error-code drift) and the security Lows (login-boundary URL validation).
6. **Get the IL-4 at-rest carve-out signed** (web today; re-run + expand at the native milestone).
7. **Define the production homeserver + mobile/push** — the largest remaining product/infra work, mostly outside this repo.

**Bottom line:** the hard-to-fix things — architecture, protocol choice, crypto discipline, security instincts, testing culture, IL-4 awareness — remain right, and this round both cleared audit #2's backlog and de-risked the biggest milestone. The gaps are large but well-understood and honestly roadmap-tracked. The one new caution is that the native foundation, while conservatively and honestly built, is currently the least-verified surface in the repo (no tests, no CI, hand-mirrored DTOs) — harden it before switching it on.

---

_Internal engineering review — not an accreditation artifact. Findings were produced by six independent dimension reviewers reading against source at `d9a87a9`; the real-Synapse integration-suite failure (A3) is env-gated out of CI and warrants direct confirmation._
