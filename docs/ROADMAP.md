# Roadmap & Backlog

**Status:** Living document — the single source of truth for "what's done / what's next."
**Last updated:** 2026-08-31

This file is git-tracked so plans survive across sessions and machines. Update it
as work lands (mark items done, move new ideas into the backlog).

**Related, more detailed sources:**

- `docs/superpowers/specs/2026-06-25-matrix-client-design.md` — the full design spec
  (architecture, data-layer contract, milestone shape M0–M7, MVP scope). The
  authoritative "what we're building and why."
- `docs/implementation-inventory.md` — ⚠️ **SUPERSEDED** (historical
  pre-implementation plan; the code diverged heavily). Do NOT use as a current
  map — the living interface is `shared-types/data-layer.ts` + the
  `src/data/__contract__/` suite. See the resolved audit item below.
- `docs/superpowers/specs/` + `docs/superpowers/plans/` — per-chunk design docs.

> **Current reality:** THREE data layers behind one contract — `WebDataLayer`
> (matrix-js-sdk), `InMemoryDataLayer` (dev/tests), and the **native
> `TauriDataLayer`** (`src/data/tauri/` + `src-tauri/`, matrix-rust-sdk), which is
> at functional parity (~60 methods; the 6 unsupported are at-parity-by-design)
> and drives the desktop GUI window. See the Mobile (Tauri) milestone row for
> what remains (packaging/signing, a display-attached visual pass). Milestone
> statuses below are web-side unless noted.

---

> **Also current (2026-08-31):** the workspace tier now runs on TWO services of its
> own — `workspace-gateway/` (document custody + a five-principal ACL) and
> `identity-link/` (the only holder of a Synapse admin credential) — with Keycloak
> as the dev IdP in front of Synapse. All three are in `docker-compose.yml` and
> `scripts/dev-up.sh`. This lives on `feat/workspace-tier`, which is NOT merged.
> See "Recently shipped" and backlog item 0.

## Active constraints (read before planning)

- **IL-4: PROTECT data at rest (not "store nothing").** Corrected + approved
  2026-07-05 — see `docs/data-at-rest-posture.md` (Accepted). CUI at rest must be
  encrypted + access-controlled, not absent. **Web:** memory-only for the access
  token + CUI (browser can't do validated at-rest); reload re-authenticates
  (passkey/biometric); FDE-only key store. **Native (Tauri):** persists, protected
  — session token in the OS keychain; the keys, event cache, search index, and
  outbound queue live in **distinct backends (SQLite / Tantivy / queue), each
  protected by its own keychain-derived key**, under FDE (validated per store — one
  passphrase does not cover them all). This unblocks the native event cache, rich
  push, stay-signed-in, and invisible keys. See memory `il4-no-at-rest-persistence`.
- **Working style.** Build directly, TDD in small commits, one branch per chunk
  (`feat/<name>`), full gate before every commit, fast-forward merge to `main` on
  the user's go-ahead, review after. See memory `working-style`.
- **The gate (must be green before each commit):**
  ```
  npx vitest run
  npx eslint src shared-types --max-warnings=0
  npx tsc -b
  npx prettier --check src shared-types     # use --write then --check
  ```
- **Contract discipline.** Adding/changing a `MatrixDataLayer` method is a
  coordinated change: update the interface, **both** implementations
  (InMemory + Web), and add a case under `src/data/__contract__/`.

---

## Milestone tracker (per the design spec, web side)

| Milestone                                                       | Scope                                                                                                                | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M0 — Foundations**                                            | Vite/React skeleton, `MatrixDataLayer` contract + DTOs, in-memory mock, runtime config, structured logger            | ✅ Done (web). Tauri scaffold/build targets not present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **M1 — Sign in + room list**                                    | Discovery, password login, `listRooms`/`getRoom`, session.state, room list UI                                        | ✅ Done (web), **password only**. SSO/OIDC deferred to M6.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **M2 — Room view + send/receive**                               | Timeline, composer, optimistic send (`txnId`), reactions, edits, redactions, cache invalidation                      | ✅ Done (web). ⚠️ **Offline outbound-queue persistence deferred** (IL-4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **M3 — Spaces + DMs + responsive**                              | Space tree, DM list, responsive layout (breakpoints, panes), PWA shell                                               | 🟢 Mostly done: **DMs ✅, create+join rooms ✅, responsive rail ✅, invites ✅, Spaces ✅** (create, add/remove rooms, suggested rooms, Manage-space screen, sub-space navigation, **discovery/join** of sub-spaces + a public-space directory), **PWA installable shell ✅** (manifest + icon + theme-color; no service worker — IL-4). Real-homeserver verification: automated suite **run green** against a real Synapse, incl. two-account invite + audit-denied flows (manual checklist remains for `.well-known`/media/E2EE).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **M4 — Search + admin**                                         | Search (local index) + RBAC/admin UI + audit                                                                         | 🟡 Partial: **Admin ✅** (RBAC, kick/ban/unban, redact, members, power levels). **Search 🟢** (per-room + global/cross-room search now via the homeserver's `/search` for **full history** — IL-4-clean, nothing stored locally; loaded-timeline scan kept as a fallback; result highlighting + jump-to-event shipped; the `in:`/`in-space:` scope operators now resolve in **both** layers; typo-tolerant **fuzzy** fallback shipped. A persistent local index is only needed later for E2EE/offline). **Audit log 🟢** (web in-memory recorder + admin viewer shipped; on-disk/SIEM sinks are Tauri/M7).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **M5 — Invisible E2EE**                                         | Recovery secret, key backup, MSC4268 history sharing, graceful E2EE error states                                     | ✅ **Done (2026-07-01)** — all slices shipped + real-Synapse-verified: invisible bootstrap/restore, device-id reuse (invisible reload), per-room encryption (**create-time AND enable-on-an-existing-room ✅ 2026-07-04** — one-way `enableRoomEncryption`, contract-tested on both layers, with a power-gated room-settings affordance; the create-time toggle now shows disabled-with-hint instead of hidden when E2EE isn't ready), device verify surface + send-to-all isolation default, timeline authenticity shields, client-side encrypted-room search (memory-only; persisted index needs an IL-4 sign-off). **Lost-code reset shipped here but was REMOVED 2026-07-03** (destroy-before-auth; see the M6 SSO-UIA entry + backlog #6). NB: own-device history rides key backup; MSC4268 invite-time history sharing was NOT in the approved slice scope. Design: `docs/superpowers/specs/2026-06-30-e2ee-design.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **M6 — SSO/OIDC + push**                                        | SSO flow + callbacks, APNS/FCM + Web Push via Sygnal                                                                 | 🟡 Partial: **SSO ✅** (popup-based loginToken flow — IL-4-clean: opener holds the CSRF state in memory, no web storage; `loginSsoStart`/`loginSsoComplete` + callback page + `useLoginSso` + sign-in UI). **Push ❌** (`enablePush`/`disablePush` stubbed; needs Sygnal). **SSO follow-ups ✅ (2026-07-07):** the login form now gates its SSO button on DISCOVERED `supportsSso` (new debounced `useServerInfo` hook — fails open to config so a network blip can't brick an SSO deployment) and renders per-IdP "Continue with {name}" buttons from `ssoIdentityProviders` (`loginSsoStart(server, idpId?)` → `/login/sso/redirect/{idpId}`, all three layers + a new sso-start contract suite). **Biometric sign-in — DECIDED 2026-07-02, milestone-tracked (no app build):** delegated to the IdP via WebAuthn/passkeys (FIDO2) — the biometric unlocks a hardware key at the IdP and never touches the app, which just rides the existing SSO flow. IL-4-clean (no new at-rest surface) and aligned with DoD phishing-resistant-MFA (NIST 800-63B). **Dependency is IdP configuration (infra decision), not this repo.** SSO-UIA (below) then enables biometric/SSO step-up for the destructive crypto ops. NB: the separate "quick-unlock a persisted session with Face ID" variant is NOT this — it needs a data-at-rest sign-off + native/Tauri OS-keychain, deferred.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **M7 — Org config + audit sinks + release**                     | Branding, feature flags, SIEM sink, perf budgets, release artifacts/SBOM                                             | 🟡 **Runtime config ✅ (2026-07-04)** — `loadRuntimeConfig` now really fetches a deployment-provided `/config.json` (homeserver URL + **branding** `appName` + **feature flags** `allowSso`/`allowPasswordLogin`), merged per-field over compiled defaults with graceful fallback; **build-once, deploy-anywhere** (config stays out of the image). Was a stub returning `localhost:8008` — the old "✅ (M0)" was plumbing-only. Template `deploy/config.example.json`; handoff in **`docs/go-live.md`**. **Release artifacts + SBOM ✅ (2026-07-03)** — CI emits a CycloneDX SBOM per commit + gates on prod-dep advisories, and a semver-tag `release.yml` publishes a gated, SBOM-bearing GitHub Release (full gate + on-main check run at tag time). **Not started:** SIEM sink, richer branding/theming, perf budgets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **M8 — Admin / IT console** _(new; beyond original M0–M7 spec)_ | Role-gated "manage" mode: org-wide rooms/spaces oversight, aggregate member/role management, server-level user admin | ✅ **Web-side complete (2026-07-02)** — manage-mode console, cross-room members & roles aggregate, server user admin (list/create/deactivate/password-reset) and org-wide rooms oversight (list/destroy) on the ratified own-token model A, all audited + real-Synapse-verified. Remaining bits (SIEM sinks, org config) live in M7/Tauri. See the epic below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Mobile (Tauri/`matrix-rust-sdk`)**                            | The entire second data layer behind the same contract                                                                | 🟡 **Foundation shipped (2026-07-04)** — the reusable bridge core + boilerplate, both sides gated green. **Rust `src-tauri/` compiles** (tauri 2 + matrix-sdk 0.17): `AppState`+`require_client`, `AppError`+SDK-error mapping, serde DTO mirrors, the sync→Tauri-event forwarder, and the command pattern (login/session/logout/list_rooms/get_room). **TS `src/data/tauri/`**: `invoke()`/`unsupported()`, `DataLayerEmitter`, the event bridge, `isTauri`, and `TauriDataLayer` implementing all contract methods; `selectDataLayer` branches to it (own chunk, web bundle unaffected). **Data layer now at functional PARITY (2026-07-06): ~60 wired, 6 unsupported** (from ~60), and all 6 remaining are at-parity-by-design (see below). Wired + real-Synapse-verified during the spike: rooms/spaces (list/get/create/join/leave/update/DM/encryption/tree/hierarchy/public-directory), timeline with **reactions + edits** (the matrix-sdk-ui aggregating Timeline; event-id-cursor paging; edit metadata), members + moderation (power levels/kick/ban/unban/banned list), profile + avatars, media resolve, device management (list + UIA sign-out), homeserver discovery, **search** (homeserver `/search` with the SHARED query parser/matcher for web-identical operators/filters/sort), and the **full Synapse admin console** (isServerAdmin probe + users/rooms list/create/deactivate/reset/destroy on model A). The WebDataLayer god-file was also decomposed (search/shields/crypto-engine collaborators). SSO shipped via a **loopback redirect** (RFC 8252 — system browser so IdP WebAuthn/passkeys work; token transits localhost only, IL-4-clean; the useLoginSso hook branches on isTauri) and `getAuditLog` via reuse of the shared in-session AuditRecorder (~22 mutating methods instrumented to the web's exact audit shapes). **Remaining 6 are all at parity by design:** push (3 — both layers stub, needs Sygnal); `resendMessage`/`cancelMessage` (2 — out of scope per the outbound-queue decision); `resetEncryption` (1 — both layers refuse). **SSO-UIA ✅ (2026-07-07):** device sign-out AND the fresh-account E2EE cross-signing bootstrap both satisfy UIA via Synapse's SSO fallback page (system browser + FallbackAcknowledgement poll — `ensure_account_encryption` branches on the challenge; not live-verifiable without an IdP-backed Synapse). **Device-reuse-on-SSO ✅ (2026-07-07):** a per-server device hint (`sso-hint | {host}`in devices.json; falls back to the server's only known account) is requested at the token exchange so repeat SSO logins reuse their device + store (invisible E2EE); a hint miss purges the stale store BEFORE install so restore can't fail. Remaining follow-up: the persisted index (IL-4-gated). **GUI window LIVE (2026-07-06):**`selectDataLayer`now defaults a Tauri shell to the native layer (the parity gate is met, so no more WebDataLayer fallback after login); window config polished (min-size/resizable/center);`tauri:dev`/`tauri:build` scripts added; the desktop app **binary compiles end-to-end** (`cargo build --bin chat-tauri` — Tauri runtime + embedded frontend + every command). Remaining desktop work is **packaging/signing + bundle assets** (`bundle.active=false`, cert/hardware-gated) and a local `tauri dev` visual pass (needs a display); **anti-flash ✅ (2026-07-07)** — window created hidden, revealed by the frontend past its first painted frame (`show_main_window`), with a 4s Rust failsafe so a wedged frontend can't leave it invisible. Live-testing burn-down also landed: progressive login/restore (instant login-screen dismiss; wrong password fails in one round-trip via a memory-probe auth), recency-sorted `listRooms`, live-updating timeline (held subscribed Timeline), membership system notices (both layers), reaction toggling, sender avatars on messages, and RoomDto.avatarMxc (room pictures in the list — was missing from the DTO entirely). Full port sequences after the web handoff. |

`Web methods that throw "Unsupported":` two distinct categories —

- **Not-yet-built stubs:** `enablePush` / `disablePush` (push needs Sygnal — M6).
- **Deliberately refused (not a stub):** `resetEncryption` — destroy-before-auth,
  removed 2026-07-03; stays refused until a pre-authenticated reset flow exists
  (see the M6 SSO-UIA entry + backlog #6).
  - **Dead end proven 2026-07-05:** the tempting "safe ordering" fix — reset cross-signing
    behind UIA FIRST (`bootstrapCrossSigning({setupNewCrossSigning})`), rebuild 4S/backup
    only AFTER auth — was implemented + **verified against real Synapse, and it FAILS**: a
    failed STEP-1 (wrong password) still leaves the account unrestorable with the original
    recovery key, i.e. `bootstrapCrossSigning({setupNewCrossSigning})` is destructive to the
    backup even when its own auth fails. So ordering alone can't make it safe — don't
    re-attempt this. A real fix needs a genuinely pre-authenticated flow (UIA satisfied on a
    non-destructive request first, then a reset that can't fail auth) or an
    admin/server-side reset. Until then, the unblock for a lost key is a server-side
    (Synapse-admin) crypto reset, not an in-app one.
  - **Pre-validation attempt 2026-07-05 (admin re-provision groundwork) — SAFETY proven,
    key-surfacing blocked.** The genuinely-pre-authenticated flow: validate the password on a
    THROWAWAY login FIRST, and only then reset — so a wrong password aborts before any crypto.
    **The safety half is PROVEN against real Synapse:** a wrong-password reset rejected at
    validation and the ORIGINAL recovery key still restored on a new device (nothing touched).
    **Blocked on the success half:** the reset itself must be the SDK's atomic
    `crypto.resetEncryption(uiaCb)` (a manual `bootstrapCrossSigning({setupNewCrossSigning})` +
    `bootstrapSecretStorage` split fails — cross-signing tries to store into the OLD 4S this
    device can't open: "getSecretStorageKey returned falsey"). But `crypto.resetEncryption`
    returns `void` and mints the new 4S key internally with **no clean way to surface the
    encoded recovery key** — `createSecretStorageKey` is a `CreateSecretStorageOpts` field, NOT
    a client `CryptoCallback`, so it can't be hooked at the client level. Surfacing the new key
    would mean encoding the raw bytes from `cacheSecretStorageKey` via internal SDK encoders
    (fragile, security-critical) — not done. **Net:** the pre-validated approach is viable for
    SAFETY; completing it needs a clean recovery-key retrieval from `crypto.resetEncryption`
    (or an SDK bump that provides one). This reinforces the decision that the reset is
    server/infra heavy-lift ([[crypto-recovery-and-archival-decision]] §4), not a clean client build.

---

## M8 — Admin / IT console (epic)

A **role-gated "manage" mode** the user toggles into from the chat app — an
administration surface focused on managing the deployment, not on messaging. The
idea: IT/support staff swap between _using_ the app and _running_ it, without
inherently having access to everything (access is assigned, not implicit).

**Slice 3 (shipped 2026-07-01) — server-level user admin, model A (own
token, ratified by Tomas via go-ahead on the memo below):** a homeserver-gated
**Users** console section: `isServerAdmin()` probe (the Admin API itself is the
gate — 403 means no section; nothing is granted client-side), `listUsers`
(incl. deactivated, badged), `deactivateUser` (destructive two-step confirm;
self-deactivation refused), `resetUserPassword` (logs out the account's
sessions; no password material ever reaches the audit log — actions record as
`user_deactivated` / `user_password_reset`). Full contract discipline
(InMemory + Web + contract cases) and a real-Synapse integration flow (probe
admin vs non-admin, reset verified by real logins, deactivation blocks login).
Real-server catch: Synapse's `/v2/users` excludes deactivated accounts by
default — the impl passes `deactivated=true` so admins can see them. **Slice 4
(shipped 2026-07-01) — org-wide rooms oversight:** an admin-gated **All rooms
(server)** console section via `listAllRooms` (GET `/v1/rooms` — every room,
joined or not, with space/e2ee/public badges) and `destroyRoom` (DELETE, purge —
two-step confirm; audited as `room_destroyed`). Real-server catch: a live sync
may never deliver the kick for a purged room (the leave events are purged with
it) — the integration test verifies membership via a fresh initial sync.
**Slice 5 (shipped 2026-07-02) — account creation:** a create form atop the
Users view (`createUser` — localpart qualified to the home domain, PUT
`/v2/users` guarded by an existence probe because the endpoint is an UPSERT and
"create" must never silently modify; audited as `user_created`, no password
material). Real-Synapse-verified: the new account logs in, re-creating is
refused, non-admins are Forbidden. **M8's web-side scope is now complete**;
remaining M8/M7: org config (branding, retention, feature flags) and the
on-disk/SIEM audit sinks (Tauri).

**Slice 2 (shipped 2026-07-01):** the **Members & roles aggregate** — an "All
members" view in the console listing every person across the rooms/spaces the
viewer manages, grouped by user, each membership row carrying its room's role
and the existing `MemberActions` (role / kick / ban) gated per room by
`canModerate`. Explicitly the non-server-admin scope: it rides the viewer's own
token + power levels (shares the per-room query keys, so `room.updated`
invalidation keeps it live). No new contract methods.

**Slice 1 (shipped):** the manage-mode shell — a "Manage" toggle (account chip)
swaps the chat shell for a `ManageConsole` listing the spaces/rooms you're in;
selecting one opens its existing management surface (`ManageSpace` for spaces,
`RoomInfoPanel` for rooms) wrapped in a `ManageDetail` pane (titled with the
room/space name). Covers what you can manage
with your own token + power levels (the rooms/spaces you're a member of). The
remaining scope below — org-wide oversight + server-level user admin — needs the
Synapse Admin API and the server-admin auth decision.

**Scope (chosen):**

- **Rooms & spaces** — org-wide oversight: list all rooms/spaces, view their
  members/settings, moderate, archive/destroy. Builds on the power-level RBAC +
  moderation already shipped (M4) — surfaced as an aggregate console rather than
  per-room panels.
- **Members & roles** — one place to assign moderator/admin and kick/ban across
  rooms/spaces (an aggregate over the existing per-room moderation).
- **Server-level user admin** — create / deactivate / password-reset / device &
  session management for accounts. This needs the **Synapse Admin API**
  (`/_synapse/admin/...`), a new data-layer surface beyond the standard
  client-server APIs, and a server-admin account.

**Explicitly out of scope here:** org branding / feature flags / retention and
the org-wide audit log — those stay in **M7** (org config).

**Server-admin authority model (DECIDE FIRST — security-critical).** The Synapse
Admin API confers full homeserver authority. The web client must **never** hold a
shared/service admin token — memory-only is not sufficient mitigation, because it
still exposes that authority to browser JS for the session. Choose one safe model:

- **(A) Own-token, personally privileged (default for the current web-only
  architecture).** Server-admin actions use **only the signed-in user's own
  access token** — the same token the app already holds for normal calls. The
  user must personally be a Synapse server-admin; the browser never gains
  authority beyond what that account already has. No separate/shared admin token
  ever enters the client.
- **(B) Server-side token broker.** Admin actions call a small backend that holds
  the service/admin token **server-side** and authorizes each request against the
  caller's identity. Required if admins should NOT personally be server-admins, or
  if admin actions need server-side mediation/audit. (No such backend exists
  today — this is net-new infrastructure.)

Rooms/spaces oversight + member/role management (the non-server-admin scope) ride
on the user's own token and power levels regardless — only the server-level
**user admin** piece needs the decision above.

**Other open design questions — RECOMMENDATIONS drafted 2026-07-01 (Claude;
awaiting Tomas's ratification before the server-admin slice starts):**

1. **How is in-app admin access granted?** (For the rooms/spaces + member/role
   scope.) **Recommendation: ratify the shipped de-facto answer** — power-level
   derived (`canManage*`), i.e. you manage what your own power levels let you
   manage; slices 1–2 already work this way and it needs no new config surface.
   For the LATER server-admin slice under model A, the natural gate is the
   homeserver itself: probe whether the signed-in account is a Synapse
   server-admin (an Admin-API call that 403s for non-admins) and reveal the
   user-admin section only then — again no client-side allowlist to maintain.
2. **Mode-switch UX.** **Resolved by slice 1 as shipped:** the account-menu
   "Manage console" item swaps the whole shell (no timelines rendered in manage
   mode); "Done" returns. No overlay/route work outstanding.
3. **Contract shape.** **Recommendation:** defer until the authority model is
   ratified; then add an `// ─── Server admin ───` contract section
   (`listAllRooms(cursor, limit)`, `getUserAccount(userId)`,
   `deactivateUser(userId)`, `resetUserPassword(userId)`, `listUserDevices(userId)`)
   with the usual coordinated InMemory + Web + contract-case discipline; Web
   wraps `/_synapse/admin/...` with the user's OWN token (model A), and every
   action records in the audit log like the crypto actions do.

**Authority model recommendation: (A) own-token.** It matches the web-only
architecture (no new infrastructure), never puts a shared/service token in
browser JS, and degrades safely — a non-server-admin account simply sees no
user-admin section. Revisit (B) only if admins must not personally hold
server-admin, or if actions need server-side mediation beyond the client audit
log (both are policy calls, not technical blockers today).

---

## M5 — E2EE (DECIDED 2026-06-30: building)

**Progress (2026-07-01) — ALL slices (1–7 + 3.5) DONE (gate-green,
real-Synapse-verified); the M5 E2EE build is complete.** Working end-to-end today:
invisible first-run setup → save recovery code → new-device restore → device-id
persistence (invisible reload) → per-room encryption with a
verified two-account encrypted round-trip → own-device list/verify surface +
password-UIA device sign-out (explicit send-to-all isolation default, decision
recorded in the design doc) → client-side content search over encrypted rooms
(memory-only index + budgeted history crawl; a PERSISTED index stays an IL-4
data-at-rest decision, same class as the outbound queue). Slice-by-slice status +
pick-up notes: `docs/superpowers/specs/2026-06-30-e2ee-design.md` ("Build slices"
→ Progress).

**Decision: build E2EE, operator-zero-knowledge, Signal-style invisible key UX.**
The old blocker (a persistent crypto store conflicts with IL-4) is resolved by a
deliberate **carve-out — encrypted crypto key material may persist on-device**
(what Signal and Element already do; our "nothing at rest" rule was stricter than
Signal, and that was the real source of the recovery-key pain). Chosen over
posture (A) memory-only (per-session recovery-key pain) and (C) Tauri-only (no
web E2EE). The account password can't be the E2EE secret — `m.login.password`
sends it to the homeserver, so a client-only recovery key is required (and SSO
has no password anyway).

Full architecture, minimal-UX flows, costs, and build slices:
**`docs/superpowers/specs/2026-06-30-e2ee-design.md`**. Decision + rationale:
memory `e2ee-decision`; IL-4 carve-out recorded in `il4-no-at-rest-persistence`.

Cost accepted: encrypted rooms lose _server-side_ content search/audit (server
sees ciphertext) — mitigated by **per-room encryption** (unencrypted rooms keep
server search/audit) + a future **client-side index** for encrypted-room content
search. Room discovery + moderation-action audit are unaffected. The IL-4
carve-out is the org's security sign-off (recorded, external to code).

---

## Audit follow-ups (2026-07-02)

Source of record: **`docs/audit/2026-07-02-project-audit.{md,html}`** (full-repo
evaluation at commit `c8326dc`). This block is the actionable distillation — each
item maps to an existing milestone where one applies, so the audit doesn't become
a competing tracker. Verdict in one line: the hard-to-fix things (architecture,
protocol choice, crypto discipline, IL-4 posture, test culture) are right; what's
missing is the infrastructure _around_ the client.

**New near-term item (not previously tracked):**

- **CI/CD.** ✅ **Shipped 2026-07-02** — `.github/workflows/ci.yml` runs the gate
  (lint + typecheck + `format:check` + `test:coverage` at the 80% threshold) on
  push/PR (Node 22, `npm ci`), plus a CycloneDX **SBOM** artifact. The real-Synapse
  integration suite is env-gated and self-skips (no HS in CI). First runs green.
  **Hardened 2026-07-03:** parallel jobs (checks ‖ test); a **prod-dep vuln gate**
  (`npm audit --omit=dev --audit-level=high`); and a semver-tag **release workflow**
  (gated + on-main-checked, SBOM-bearing GitHub Release). **E2E 🟢 (2026-07-03):**
  Playwright stood up (`e2e/`, chromium, part of the shared gate) — two projects:
  `boot` (real WebDataLayer, backend-free sign-in smoke) + `flows` (seeded
  in-memory data layer via a prod-dead `VITE_E2E` branch — post-login room
  list/open-room/send). **Deferred:** true end-to-end against a homeserver (real
  login → sync → rooms) needs a seeded Synapse; SSO-path e2e needs an OIDC Synapse.
  See `e2e/README.md`.

- **⚠️ Browser E2EE was never actually exercised (fixed 2026-07-05, `109e510`).** M5's
  "real-Synapse-verified" was **Node-only** (the WebDataLayer integration suite), which
  doesn't load the crypto WASM the way a browser does. In a real browser, Vite's esbuild
  dep pre-bundling broke `@matrix-org/matrix-sdk-crypto-wasm`'s `new URL(bg.wasm,
import.meta.url)` → `initRustCrypto()` threw (swallowed as `e2ee.crypto_init_failed`) →
  **crypto was dead in-browser for the whole milestone**, surfaced only when the Settings
  encryption section showed "not available." Fixed via `optimizeDeps.exclude`. **Guard ✅ (2026-07-07):**
  the `synapse` Playwright project (`e2e/e2ee.spec.ts`) registers a fresh user against the live
  local Synapse, signs in through the real UI in real Chromium, and asserts the invisible bootstrap
  surfaced the recovery code (then acknowledges through to the Home shell). Run green locally
  (~3s); self-skips when no Synapse is reachable, so CI stays green without one. The
  browser-crypto regression net now exists. **Extended 2026-07-07:** the `synapse` project also
  covers a create-room → send round-trip verified by polling Synapse (an independent session sees
  the event — `sendMessage` doesn't await `/send`), an **encrypted-room send proving the server
  stores only `m.room.encrypted`, never the plaintext** (the IL-4/E2EE guarantee), and a **two-user
  encrypted round-trip** — Alice invites Bob to an encrypted room and Bob's separate browser context
  DECRYPTS her message (Megolm key sharing across devices, the full delivery path). Serial + retries
  Synapse 429s so bursty registrations don't flake. The browser-to-browser E2EE proof now exists.

**Audit #2 (2026-07-02) Medium — RESOLVED (decision):**

- **E2EE crypto store at rest.** The persisted IndexedDB crypto store is opened
  with no `storageKey` → **not app-layer-encrypted** (FDE + browser origin only).
  **Decided 2026-07-03 (option A):** accept as an **FDE-mitigated ATO residual**
  (DoD endpoints mandate FDE under STIG); **defer real app-layer encryption to the
  native/Tauri build** (an OS-keychain `storageKey` — a requirement on that
  milestone). A web key would need a passphrase (breaks invisible reload) or
  WebAuthn PRF. Write-up: `docs/crypto-store-at-rest-decision.md`; documented at the
  `initRustCrypto` call site; memory `crypto-store-at-rest-decision`. Formal ATO
  sign-off is an org step. **Revisit if endpoint FDE weakens.**

**Audit #3 (2026-07-04)** — snapshot `docs/audit/2026-07-04-project-audit-3.{md,html}`
(frozen at `d9a87a9`, ~50% deployable). The audit stays a point-in-time artifact; the
in-repo findings resolved **since** it are tracked here (each with the commit that
closed it):

- **A1** — classic sync had no lazy loading → `lazyLoadMembers` + full-member-list
  read guards; real-Synapse-verified. `348c4e3`
- **A3** — the one finding the audit flagged as _unconfirmed_ turned out to be a REAL
  regression: own messages synced back were false-flagged `sent_in_clear`. Fixed
  (distinguish via `getTxnId`) + integration-tested. `e39a32b`
- **A2** — native path was 0 tests + absent from CI → Rust unit tests (incl. DTO
  camelCase drift guards) + a `native` gate job (fmt/clippy/`cargo test`) +
  `TauriDataLayer` test; `unsupported()` now rejects rather than throwing. `5040384`
- **A6 / A7 / security Low** — Tauri mutex-across-`await`, login error-code drift
  (403→NotAuthenticated), and TLS enforced at the login boundary (web `normalizeUrl`
  - native `require_valid_server`). `3b9b591`
- **A9** — coverage: excluded the types-only `admin-helpers`; documented why a low
  per-file floor isn't expressible in vitest thresholds (needs a custom check). `654a6f8`
- **A5** — god-class: slice 1 extracted `CryptoStoreLocks` (crypto-store DB naming +
  multi-tab Web-Lock lifecycle + sweep/wipe), verified vs live-Synapse E2EE. `5b53e8c`.
  The stateful session/bootstrap engine was deliberately LEFT — "high-risk for little
  gain" per the god-file-split note; revisit only if maintenance pain there is concrete.
- **A8** — timeline not virtualized → windowed via `@tanstack/react-virtual`, with the
  scroll system (anchor-on-prepend, stick-to-bottom, jump) preserved and **verified in
  a real browser** (`e2e/timeline.spec.ts`). Anchoring re-settles across frames (a minor
  drift vs. the old DOM-complete exactness — the inherent trade of virtualization). `49e389b`
- **A4** — Rust↔TS DTO drift. Deliberately **NOT** ts-rs: that generates TS _from_ Rust
  (Rust as source), but here the TS DTOs are the contract source. Instead a vitest
  parity gate (`src/data/tauri/dto-parity.test.ts`) parses both sides and fails if a
  Rust field isn't a real TS field, or a REQUIRED TS field is missing (optionals may be
  omitted while the native layer is partial). Bidirectional, in the always-run suite.

Still open: the mission pillars (production homeserver, a _built_ audit/archival trail,
mobile + push) — infra/decisions, milestone-tracked above. The audit's in-repo findings
(A1–A9 + the security Low) are now all addressed.

**Already milestone-tracked (audit corroborates, no new home needed):**

- **Durable audit sink** (audit's #1 compliance blocker) — **destination DECIDED
  (2026-07-02):** authoritative record is server-side (homeserver → SIEM/archive,
  7-year WORM, per NIST 800-53 AU-9/AU-11); the web recorder is a non-authoritative
  in-session view (now labeled as such in-product + at the source). The real build
  is server/infra (M7 + production-homeserver architecture; may be dictated by the
  enclave's ATO). Client side: relabel done; the client→server emit for
  client-only events is ready-when-the-endpoint-exists. Full decision + AU-control
  mapping: **`docs/audit-trail-architecture.md`**. A browser export as a compliance
  mechanism is explicitly rejected (fails AU-9/AU-11).
- **CSP / security headers / client Dockerfile / SBOM** → 🟢 **serving tier shipped
  2026-07-02** (`deploy/` — multi-stage Dockerfile → unprivileged nginx with the
  full header set + a complete CSP incl. the `wasm-unsafe-eval` the crypto WASM
  needs; SBOM in CI). Docker-build-verified (headers emit, SPA fallback, immutable
  assets). **COOP corrected 2026-07-04** to `same-origin-allow-popups` — plain
  `same-origin` severed the opener↔popup link that the SSO login + UIA device
  sign-out popups need; `no-referrer`/source-map-404/hidden-maps hardening landed
  alongside. Per-deployment wiring is now a documented path — the homeserver URL is
  set via `/config.json` (runtime config, above) and the CSP `connect-src` is
  pinned in `nginx.conf`; both + a browser smoke-test are sequenced in the
  **go-live handoff guide `docs/go-live.md`** (TLS terminates at the ingress).
- **Push** → M6 (Sygnal, stubbed). **Mobile** → Tauri/`matrix-rust-sdk` milestone.
- **IL-4 at-rest carve-out sign-off** (persisted crypto store + `device_id`) →
  Active constraints above; blocked on the org decision, not on code.
- **SSO UIA** → 🟢 **device sign-out wired 2026-07-03. Encryption reset REMOVED
  entirely 2026-07-03 (both password + SSO).** `signOutDevice` (non-destructive)
  detects an `m.login.sso` UIA challenge and drives it via `ssoUiaHandler` —
  `openSsoUiaPopup` (`src/lib/sso-uia-popup.ts`) opens Synapse's UIA-SSO fallback
  in a pop-up and re-deletes with the session alone; `DevicesDialog` shows an SSO
  affordance (no password field, an IdP-pop-up hint) for `authType === "sso"`.
  **`resetEncryption` now refuses ALL sessions** — throws `Unsupported` before any
  SDK work; `canReset` is always false; `ResetEncryptionDialog` +
  `useResetEncryption` are kept as isolated scaffolding for a future safe flow.
  Reason: rust-crypto's reset deletes key backups + 4S BEFORE the UIA callback, so
  a wrong password OR a cancelled SSO popup can leave the account half-reset before
  auth succeeds — four review P1s converged on this. Rather than ship a
  destroy-before-auth path, it's refused until a **pre-authenticated** reset flow
  exists. Verified against real Synapse (bootstrap → reset rejects `Unsupported` →
  account stays fully set up). **Consequence:** a genuinely-lost-recovery-code user
  now has NO in-app self-service recovery — see the **crypto-recovery + escrow**
  backlog item. **Sign-out only remaining:** SSO-path e2e (needs an OIDC Synapse;
  the dev server uses password accounts — unit-tested with fakes). Nice-to-have:
  per-IdP buttons + `supportsSso` gating.
- **Admin scaling** (model A → server-side token-broker model B + SCIM/bulk) → M8
  decision memo (recommendations ratified; model B is the org-scale successor).

**New smaller items worth recording (see "Smaller / opportunistic"):**

- **`formatted_body` XSS surface — ✅ removed 2026-07-03.** The adapter no longer
  parses inbound `org.matrix.custom.html` `formatted_body` and the DTOs dropped
  the `html` field, so no untrusted HTML enters `MessageContentDTO` (it was dead —
  the composer only ever sent `html === plain`). **Guard rail kept:** if rich-text
  rendering is ever reintroduced it MUST go through a sanitizer (DOMPurify + a
  Matrix tag allowlist) + a tightened `script-src`; the adapter test asserts
  `formatted_body` is ignored so the sink can't silently return.
- **`WebDataLayer.ts` god-file** — 🟢 **substantially decomposed, two phases:**
  - **Phase 1 — pure helpers (2026-07-02):** every cleanly-cohesive block of pure
    module-level helpers extracted into 9 domain modules (`room-membership`,
    `search-helpers`, `directory-helpers`, `sdk-errors`, `room-create-helpers`,
    `admin-helpers`, `shield-helpers`, `web-utils`, `room-dto-helpers`) —
    **4589 → 3687 lines** (−20%; the SSO-UIA work re-added ~80), all
    behavior-preserving (methods import helpers back).
  - **Phase 2 — stateful subsystems (2026-07-06):** the `this`-bound stateful
    machinery lifted into single-responsibility collaborators via a **callback
    pattern** — the collaborator reads live session state
    (`client`/`authGeneration`/`cryptoInit`) through thunks rather than capturing
    it, so session-scoped security guards keep firing exactly as before:
    `WebSearchService` (encrypted-search index + crawl; **S4** guard),
    `WebShieldTracker` (authenticity shields; **N2/S1/S2/S3**), and
    `WebCryptoEngine` in 3 slices — leaf ops → secret-storage core → crypto-init
    (**N1–N4** + `authGeneration` session-scoping + crypto-store-lifecycle races).
    **3555 → 2656 lines** (a further −25%); every invariant test-verified (74
    crypto + 1673 full suite green at each commit). What remains is the **session
    spine** (`client`/`session` + login/SSO/logout — 65 refs, deliberately the
    facade core, fused with the logout store-teardown race) plus thin command
    orchestration over the helper modules. Further extraction would be lower-value
    than these were.
- **`docs/implementation-inventory.md` drift** — ✅ **resolved (2026-07-02):**
  soft-retired. It was a pre-implementation plan the codebase diverged from
  heavily (Tauri/sliding-sync/web-push never built; adapter + component names
  shifted), so it now carries a **SUPERSEDED** banner pointing to the living
  sources (`shared-types/data-layer.ts`, the `src/data/__contract__/` suite, this
  ROADMAP, the typed code) rather than being reconciled line-by-line — a
  hand-mirror of a typed, contract-tested interface will always re-drift. Hard
  delete once its inbound doc links are cleaned up.

## Near-term backlog (next candidates)

0. **Workspace tier: what is left (2026-08-31).** The tier works end to end in a
   browser; these are the gaps, in the order Codex ranked them by real risk.
   - **AO sign-off for gateway-held plaintext.** The hard go/no-go —
     `workspace-gateway` can read every document it holds. `data-at-rest-posture`
     permits it (encrypted + access-controlled, not operator-blind) and the
     archival decision already forgoes operator-blindness for room content, but
     neither PRE-APPROVES it for documents. There is no AO today, so the decision
     is PENDING, not met: the tier stays off in any real deployment until someone
     can own it. `docs/go-live.md` §7 records the gates.
   - **`identity-link` credential hardening** — scope it as narrowly as Synapse
     allows, make it reachable only from the gateway, rotate it, audit it.
     Highest technical deployment risk.
   - **Browser SSO checks — DONE 2026-08-31** (`e2e/sso.spec.ts`, project `sso`,
     self-skipping). Verified against a real Keycloak + Synapse: sign-in through
     the IdP; the E2EE bootstrap over SSO completing with NO password challenge
     (MSC3967 — an SSO account has no password, so a UIA prompt there dead-ends
     the user); and device-reuse, asserted as "two real sign-ins, still ONE
     device" through Synapse's device list rather than anything in the page,
     because the web build is memory-only for its token so a reload is a sign-out
     by design. **Tauri loopback remains unverified** — it swaps the popup for a
     system browser and an RFC 8252 listener in Rust, so it needs the desktop
     build and cannot be driven from a page context.
   - **Sheets and slides.** The hub only offers "New document", so there is no way
     to create a sheet — which is why sheets are UNTESTED despite having a working
     blank xlsx. Slides need a `.pptx` skeleton (master + layout + slide) that
     nothing ships.
   - **Request-local memoization + list-path metrics.** Codex's cross-cutting
     finding, and the one thing no review round covered: never caching is right
     for releases and writes, but one hub list multiplies candidate documents ×
     ACL reads × membership checks × identity-link × Keycloak. Untested at size.
   - **Merge decision.** 52 commits on `feat/workspace-tier`, never merged.

1. **Board comment history — the port returns a page, not an array (DECIDED
   2026-07-29).** `CommentStore.list()` returning a plain array forces every
   host to mean COMPLETE history, and Matrix cannot supply that cheaply: in an
   encrypted room a `/messages` filter naming the comment type matches nothing
   (every comment is `m.room.encrypted` on the wire), so a complete crawl walks
   the room's entire message history decrypting as it goes. Opening comments in
   a long-lived encrypted room would synchronously crawl tens of thousands of
   events.

   The port changes to a page whose REACH is a union — `"start"`, `"more"`
   with a cursor, or `"unknown"` when a store cannot tell what is behind its
   answer. A recent
   window loads first, "Load older comments" pages backwards, and the complete
   crawler is kept for deliberate exhaustion or background indexing. Buzz
   implements the same contract without inheriting Matrix's cost. A persisted
   index was considered and rejected: it moves the cost rather than removing it
   — every new device still pays the full crawl — and adds a local-persistence
   lifecycle and accreditation surface.

   The page contract itself has landed — `@board-kit/contracts`, its
   conformance suite (cursor semantics pinned, including that a store must
   reject a cursor it never issued), the in-memory store, `useComments` /
   `CommentThread`, and Chat's Matrix store.

   All of it has landed:

   - **Source-level paging behind `listBoardComments`.** Both adapters walk
     `/messages` a window at a time, hold what they walked, and report three
     facts — the comments, whether the walk reached the room's start, and
     whether asking again would fetch anything. The store extends its source
     only when a cursor is redeemed, so opening a thread never walks the room's
     history.
   - **Redaction wiring**, on both. A comment-only top-up cannot infer a
     deletion from an omitted event, because it never asks for the range the
     event was in — so each layer consumes its own redaction signal, and both
     keep tombstones so a redaction landing mid-load is not undone by the
     response that was assembled before it. Native also reports whether a
     redaction actually took a held comment, so a deleted comment reaches the
     board surface while a deleted message does not.
   - **Lifecycle**, on both: cleared at logout, a room forgotten before its
     leave request goes out, marked stale on a comment signal, and REBUILT
     rather than topped up when room keys arrive — what was skipped as
     unreadable can be on any page of any window already walked, and re-reading
     the newest page never revisits it.

   Known gap, deliberately left: **key-BACKUP imports have no per-room signal
   in matrix-js-sdk**, so restoring from a recovery code does not trigger a web
   rebuild on its own — the room's next key arrival or a re-read covers it.
   Native gets this case through `room_keys_received_stream`.

Ordered roughly by natural sequence. Pick per priority.

1. **Board policy changes need a migration workflow, not room visitation.**
   `enableBoards(room, level)` provisions both board state events at the
   deployment's `editPowerLevel`. Raising that policy — say 0 → 50 — does NOT
   re-provision rooms already enabled at the old level: **the UI fails closed,
   but Matrix does not**. Those rooms stay server-writable at PL 0 until an
   authorised user reopens them and re-runs the opt-in, and nothing prompts
   anyone to do so.

   Presenting a restrictive policy as enforced is therefore wrong today. It
   needs an explicit sweep — enumerate rooms carrying
   `us.teambespin.chat.board*` power-level entries below the current policy and
   re-provision them — plus a compliance read-out of which rooms are still on
   the old level. Until that exists, treat a policy change as advisory for
   existing rooms and enforced only for newly enabled ones.

2. **`@board-kit/*` dependency needs a CI answer (blocking the pipeline, not the
   dev loop).** `package.json` resolves `@board-kit/contracts` and
   `@board-kit/ceremonies` via `file:../board-kit/packages/*` — a sibling-checkout
   path that exists on the dev machine and nowhere else. **Chat CI will fail on
   `npm ci` the first time it runs after this change**, with a missing-dependency
   error that does not name the cause.

   Chosen deliberately (2026-07-28) as the zero-infra option to unblock
   `MatrixCeremonyStore`; it is reversible in one line. The real fix is one of:
   - publish `@board-kit/*` to a self-hosted registry (fits the OSS-stack
     direction; needs a build step and `private: false` on those packages), or
   - vendor board-kit into Chat as a subtree (couples the repos, and board-kit
     exists precisely to serve Chat _and_ Buzz), or
   - check out board-kit as a CI step before `npm ci` (cheapest, keeps the
     sibling assumption but makes it explicit).

   Deferred to the work MacBook per the standing rule that pipeline changes wait
   until the run can be watched. **Do not let CI be where this is discovered.**
   Also note `knip` currently reports `@board-kit/contracts` as unused — it is
   not; npm needs it to satisfy `@board-kit/ceremonies`' own dependency on it.

3. **Spaces follow-ups.** Core + create + add/remove rooms + suggested-room join
   - Manage-space screen + **sub-space navigation** + **sub-space discovery/join**
   - a **top-level space directory** (`searchPublicSpaces`, joinable via the space
     rail's **Add space** → Join) all landed (see Recently shipped). ✅ Real-
     homeserver verification is now complete: `m.space.child` + room-hierarchy
     (earlier) and **directory reading** (2026-07-01 — a second account sees a
     public room AND space via the real `/publicRooms`, with kind separation).
     NB: Synapse ≥1.126 denies directory publication by default — the
     verification README's dev config enables it; the test skips honestly on
     servers that refuse (the product treats listing as best-effort by design).
4. **Search (M4).** Per-room + global/cross-room search, result highlighting,
   jump-to-event, **and full-history search via the homeserver `/search`** all
   shipped (see Recently shipped) — including a **typo-tolerant fuzzy fallback**
   over loaded messages. **E2EE rooms are now covered too (M5 slice 7):** a
   memory-only client-side index over decrypted messages, filled by a budgeted
   `/messages` crawl at search time, serves encrypted-room content the server
   can't see — including fuzzy over the indexed history. Remaining: a
   **persistent local index** — for **offline/mobile** (Tantivy on Tauri),
   crawl-free cold starts, and full-history fuzzy in UNENCRYPTED rooms (the
   homeserver `/search` is exact and we can't change it); IL-4 means any web
   index is memory-only (persisting one — even encrypted — is a data-at-rest
   decision, same class as the outbound queue). The shared query
   **parser** (`parseSearchQuery`) + shared **matcher**
   (`shared-types/search/matcher.ts`) are wired into **both layers**: free text +
   quoted phrases + `from:`/`before:`/`after:`/`type:`/`has:` now filter. The Web
   layer sends the free-text term + native `from:` (when fully qualified) to the
   homeserver `/search` and post-filters the rest (so a page may return fewer than
   `limit`); `has:` is never pushed to the server (Matrix `contains_url` ≠ our
   body-URL `has:link`). Filter-only queries (no free text) are served from the
   loaded-timeline scan, since `/search` requires a non-empty term. **A
   space-kind scope now narrows in both layers (2026-07-01):** `{kind:"space"}`
   searches the space's direct children (the `in-space:` semantics), intersected
   with any operator set; an unknown space yields no results. **`in:`/
   `in-space:` now resolve in both layers** (match a room/space by id/name/
   canonical-alias via the shared `roomMatchesRef`; `in-space:` contributes the
   space's direct child rooms; an unknown name → no results, never a match-all).
   The Web layer scopes the server `/search` to the resolved room ids (`rooms`
   filter) and the loaded-timeline fallback to the same set. **Typo-tolerant
   (fuzzy) matching now ships** as a fallback: when an exact text search finds
   nothing, both layers run a bounded-edit-distance scan over loaded messages and
   return those flagged `fuzzy` (the UI labels them "similar"). Remaining: a
   persistent / offline / E2EE-capable index (IL-4-gated) — fuzzy today is
   loaded-corpus-only. **PERF-2 ✅ (2026-07-01):** local/fuzzy/encrypted-index
   paging (`l:`/`f:`/`e:` cursors) now slices a per-query snapshot instead of
   re-running the scan + crawl + sort each page — also making pagination stable
   against live inserts. Snapshot is session-scoped (cleared on logout; it holds
   message bodies).
5. **Audit log (M4).** Web in-memory recorder + admin viewer shipped. Moderation
   - invite + room-settings + **room/space creation** (incl. a space's
     auto-created landing channel) + **space-child add/remove** + **join/leave**
     all record success **and denied/failed** (Forbidden → denied, else failed)
     via the shared `auditedAction` wrapper. **Crypto actions now audit too**
     (2026-07-01): bootstrap → `key_backup_created`, restore →
     `key_backup_restored`, sign-out-device →
     `device_removed` — success/failed only (InvalidInput = user-correctable
     input, not a state change), never any key/password material, recorder
     captured pre-await so mid-flow re-login can't cross session logs.
     Remaining: push actions (with the real push impl — Web `enablePush` is
     still Unsupported) and the on-disk + SIEM sinks (Tauri/M7).
6. **Real-homeserver verification.** 🟢 The opt-in **automated suite**
   (`WebDataLayer.integration.test.ts`, env-gated via `VITE_MATRIX_TEST_*` in
   `.env.local`, `node` env, skipped by default) has been **run green against a
   real Synapse** — login + sync round-trip, the homeserver `/search`, spaces
   (room hierarchy + tree + add-room), reaction/edit/redaction, power levels, and
   (with a second account) **invite accept/decline + the audit-`denied` path** (an
   under-powered member's Forbidden action is recorded as `denied`). No product
   bugs surfaced; two real-server quirks are handled in the harness (room-creation
   burst rate-limiting → retry + shared room; `m.room.power_levels` arriving via
   sync just after createRoom → poll). Also automated (2026-07-01):
   **authenticated media** (upload → mxc → in-memory Blob round-trip, the IL-4
   path) and **room-directory reading** (see the spaces item above). Also automated: the
   **E2EE placeholder** (a crypto-less member sees 🔒, never plaintext). The
   manual **runbook + checklist + throwaway-Synapse compose** in
   [`verification/`](../verification/README.md) now covers only
   `discoverHomeserver`/`.well-known` (spec-mandated https discovery — not
   reproducible against localhost).
7. **Offline outbound-queue persistence (M2 tail).** BLOCKED by IL-4 — needs a
   data-at-rest risk decision before queued sends can survive reload. See memory
   `outbound-queue-persistence-deferred`.
8. **Lost-code crypto recovery + compliance archival — DECIDED 2026-07-04; BUILD
   pending (server/infra + small client).** Both halves resolved (Tomas ratified);
   full write-up + sources in **`docs/crypto-recovery-and-archival-decision.md`**.
   - **(a) Recovery mechanism = admin-mediated re-provision.** No self-service
     destructive reset (the SDK's delete-before-auth is why reset was removed). An
     admin verifies identity out-of-band → resets the crypto identity → fresh
     recovery code, audited. **Build:** an admin-console re-provision affordance +
     the server-side reset tooling. Not built yet.
   - **(b) Content posture = transparent compliance archival member (Element
     "Audit Bot" pattern) — NOT pure E2EE, NOT a secret escrow key.** Researched:
     "CUI = 7yr" is a misconception (CUI marking ≠ retention); the real driver is
     the **Federal Records Act + NARA GRS 6.1 (Capstone chat/IM, 3–30yr by role) +
     FOIA/litigation holds** — official-business chat is a federal record, so pure
     E2EE with no decryption path is non-compliant (the "Signalgate" failure). A
     **declared, un-hideable room-member service account** receives Megolm keys
     legitimately and decrypts to the 7-yr WORM archive; E2EE stays intact (keys
     only to declared members), recording is disclosed. **Extends the audit-trail
     decision** from action-metadata to message content — server/infra, like the
     SIEM sink. **Build:** the archival service account + a client "recorded for
     compliance" indicator. Not built yet.
   - **Remaining = AO/records-mgmt SCOPE dials only** (not the mechanism): which
     rooms/DMs are in-scope + the exact Capstone retention schedule. See memory
     `crypto-recovery-escrow-decision`.

### Smaller / opportunistic

- **Real avatars are Web-only** — InMemory leaves `EventDTO.senderAvatarUrl` unset
  (initials in dev/tests). Correct by design (no media); not actionable.
- **Deferred review-sweep leftovers (low value)** — prune the unreachable
  reset-UI scaffolding (`ResetEncryptionDialog`/`showReset`, kept intentionally as
  a future safe-flow shell — Tomas's call before deleting). ~~wire `knip`~~ ✅
  **done 2026-07-07** — `knip.jsonc` + `npm run deadcode`, BLOCKING in the CI gate
  (report was clean at wiring; tailwind/emojibase ignored with reasons; the M7
  `AuditConfig` sink contract tagged `@public`; dead `SettingsIcon` deleted).
  ~~`openPopupOrThrow` DRY~~ — **evaluated + dropped 2026-07-07**: the two popups
  share only the null-check (different wait semantics + user copy), so the
  extraction is indirection, not DRY.
- **List windowing (TanStack) — deferred, latent-scale-only.** `content-visibility`
  now covers both message rows and room-list rows (skips off-screen paint while
  keeping the DOM whole). True windowing (bounding DOM node count) would help only
  at extreme scale — thousands of rooms / tens of thousands of loaded messages —
  and trades UX (browser find, focus stability, scroll feel). If ever played, aim
  it at the **timeline** (unbounded via load-older), not the room list; the shared
  scroll rail would need one virtualizer over a flattened section+item list.
- ~~Revisit the rail default landing view (DMs default, Rooms second tab)~~ —
  **resolved** by the unified-Home redesign (DMs + Rooms now show together; no
  tab/default-view question). See Recently shipped.

---

## Board package boundaries — decided 2026-07-29

Where board code lives, and what triggers moving it. Recorded because the current
split partly reflects which repository someone was working in, and the next reader
would otherwise take it for intent.

- **Core board-kit keeps board ids OPAQUE.** The port needs to resolve a board to
  its capabilities, not to read a scope out of its id. Matrix encodes the room
  because state events are room-scoped and it has no global board index; a host with
  a lookup table or a globally addressable id needs no encoding. A grammar in core —
  even an optional helper, even a conformance rule — would make Matrix's storage
  constraint a requirement every host has to satisfy. Noted in
  `board-kit/packages/contracts/src/host.ts` at `capabilitiesForBoard`, which is
  where someone would otherwise add one.

- **Chat's built `board-identity` package is the Stage 1 solution** and stays put.
  It is Matrix-adapter-specific, not host-agnostic.

- **`@board-kit/matrix` is a real future boundary, triggered by a second Matrix
  consumer or a genuine publication/build path** — not before. And it is not a file
  move: `packages/board-matrix` is not generic merely because its inputs are
  Matrix-shaped. It depends on Chat's DTOs, the data-layer contract, capability
  policy, runtime configuration and wire namespace. Extraction means defining a
  minimal Matrix-operations port and independent codecs. `board-identity` travels
  with it when it happens.

- **The comment cache is an extraction candidate only after Buzz.** Window
  extension, stale-load protection and lifetime fencing are reusable. Key-arrival
  rebuild is a Megolm concept, room departure a membership concept, redaction a
  Matrix event concept, and the window contract is shaped by `/messages`
  continuation semantics. A second implementation decides which mechanisms are
  actually shared; abstracting from one exports Matrix semantics as universal.

- **Matrix event namespace changes need a compatibility plan, not a refactor.**
  Rooms persist `us.teambespin.chat.*` indefinitely. Changing it requires a
  namespace the project can govern, a versioned schema, and defined
  dual-read/migration behaviour. Injecting the namespace per deployment is worse
  than either: it destroys interoperability between deployments outright.

## Jam board deletion and retention — stated limits (Stage 1, Task 17)

Board deletion is service-observed: `jam-sync`'s own account sweeps the rooms
whose boards it stores, stamps `deleted_at` when a board is gone or `deleted`,
and purges after a configurable retention window (default 30 days; un-deletion
within the window is a full undo). A room the service cannot read yields no
conclusion — never a deletion — and is named on the health endpoint for
re-provisioning. Purges are written to an audit sink (structured stdout by
default; SIEM sinks ride the M4/M7 audit path).

> **Per-element Matrix redaction is not supported for jam scenes.** A redaction
> removes a Matrix event; a scene is rows in Postgres, and nothing in the Matrix
> model reaches them. Board deletion purges the whole scene, subject to the
> retention window. **Jam does not claim IL-4 readiness** until the retention
> policy and its audit behaviour are approved by the security officer.

## Potential UX — needs stakeholder decision (not an eng call)

Convenience features that trade against the CUI/content-minimization posture. These are **not
blocked on engineering** — they're a security-officer / product-owner decision, gated on
deployment sensitivity. Recorded here so they neither get silently built nor silently dropped.

- **Room-list message preview** (`RoomDTO.lastMessage`). Show the last message body under each
  room in the list, readable **without opening the room** (Signal/WhatsApp-style). _Convenience:_
  triage at a glance. _Cost:_ puts CUI on-screen the instant the app opens — visible to
  shoulder-surfers, screenshots, and screen-shares — the same class of exposure as lock-screen
  notification previews that secure deployments suppress. **Current state:** the `lastMessage?`
  field exists in the contract but is **deliberately unpopulated and unrendered** (no web/native
  adapter sets it, no UI reads it); the room list shows a **last-activity time** only ("5m ago"),
  which gives the triage signal without the content. **Decision needed:** leave off (default), or
  make it an opt-in, off-by-default setting for a low-sensitivity deployment. (Owner: Tomas asked
  2026-07-05; parked here pending a stakeholder call.)
- **Rich push notification content** (sender + message body on the lock screen). Same tradeoff as
  above. The M6 push work should expose "show content" vs "generic ('New message')" as a
  configurable toggle, defaulting to **generic**. Decision needed at the same time as the preview.

## Recently shipped (so the history isn't lost on context clear)

Newest first. Each was its own `feat/…` branch, gated, ff-merged to `main`.

- **Workspace tier rebuilt: documents are user-owned, not room artifacts
  (2026-08-31, `feat/workspace-tier`, NOT YET MERGED).** The CryptPad tier was
  E2EE-keyed — the session key sealed in a megolm event — and that one choice
  propagated: megolm events live in rooms, so documents became room artifacts,
  so a document needed an encrypted room, an account crypto identity, and a
  passphrase on every web reload. Four setup steps before you could open a doc,
  in a product aiming at Drive. Redesigned (spec
  `docs/superpowers/specs/2026-08-29-workspace-tier-rev4-design.md`, rev.5e,
  Codex-reviewed through eight rounds) so a document is a **user-owned object in
  gateway custody** with an ACL over five principal kinds — user, room/space,
  domain, idp-group, link.

  Two new services. **`identity-link/`** holds the ONLY Synapse admin credential
  and answers one question, `mxid -> {issuer, subject} | null`; POST-only, no
  enumeration surface, constant-time caller auth, audit that never records the
  subject. **`workspace-gateway/`** owns document bytes and CryptPad session keys
  (AES-256-GCM at rest) and re-authorises every release AND every write, never
  from a cache. Rules that survived review and are load-bearing: membership means
  `join`, never state readability (a user who LEFT still reads state-as-of-leave);
  failure is never denial (an unreachable homeserver/IdP is a retryable 503);
  groups resolve only when they could change the answer, so an IdP outage never
  denies access that never needed it.

  App side: contract + all three data layers off the pad model, the Workspace hub
  restored to the `activity` surface the registry originally reserved, a
  five-audience share dialog, and the whole E2EE-attachment path deleted
  (`workspace-document.ts`, `crawl-workspace-pads.ts`, `matrix-encrypt-attachment`).

  **Verified in a real browser**, not asserted: OnlyOffice word processor mounts,
  types, autosaves, and the bytes land as ~21KB of ciphertext in
  `document_blobs`. Three findings only a live run could produce — the Integration
  API REQUIRES `document.url` (an empty blob hangs it forever, so a new document
  is seeded with a minimal valid blank OOXML package), `editorConfig` is required
  even when empty, and the Vite `/workspace` proxy must be anchored with a
  trailing slash or it swallows the app's own `workspace-host.html`.

- **Keycloak as the dev IdP + Synapse OIDC (2026-08-30).** Closes `go-live.md` §3
  and unblocks everything above: `external_ids` do not exist until accounts are
  SSO-provisioned. `subject_claim` is pinned to `sub` — spec invariant 7.11, and
  not a preference: Synapse keeps `subject_claim` and `localpart_template`
  separately, localparts can be user-chosen/normalised/collision-suffixed, and
  `allow_existing_users` binds OIDC logins to pre-existing accounts, so a
  localpart heuristic would let a password account inherit a real subject's
  groups. Five runtime defects fixed along the way (split-horizon DNS, unset
  `public_baseurl`, Synapse refusing a non-HTTPS `token_endpoint`, Keycloak's H2
  having no volume so a recreate re-minted every user UUID, and `auth_provider`
  being `oidc-keycloak` rather than `keycloak`).

- **Runtime config loader + go-live handoff (2026-07-04)** — made deployment a
  real handoff. `loadRuntimeConfig` fetches a deployment-provided `/config.json`
  (homeserver URL, branding, feature flags) and merges it per-field over compiled
  defaults, falling back gracefully (404 / network error / non-JSON SPA-shell) — so
  **one static build deploys against any homeserver** by dropping one file, no
  rebuild. `deploy/config.example.json` template + an nginx `location = /config.json`
  (no-store, 404 vs index.html fallthrough). Plus `docs/go-live.md`: the single
  guide taking a receiving team from the dev Synapse template to a live deploy —
  the dev→prod deltas (open registration must NOT ship), client wiring, SSO,
  audit→SIEM, admin provisioning, and the decisions they own. Memory
  `deployment-handoff-model`.
- **Enable encryption on an existing room (2026-07-04)** — closed audit #2's
  "E2EE is create-time only" gap. One-way `enableRoomEncryption(roomId)` (a
  dedicated method, not a `RoomSettingsPatch` boolean — Matrix can't un-encrypt),
  sends `m.room.encryption` + audits it, rejects already-encrypted / unknown-room;
  contract-tested on **both** layers (Web harness taught to model the
  encryption-state transition). UI: a room-settings encryption row (🔒 badge, or a
  power-gated "Enable encryption" with an irreversible confirm, disabled + hinted
  until the account's own E2EE is ready). The create-time toggle now shows
  **disabled-with-hint** instead of hidden when E2EE isn't ready (which is what led
  a user to think there was no option).
- **Review batch — F1–F6 + Low sweep (2026-07-03/04)** — a large reviewer audit,
  each finding verified-then-fixed with red-first tests: **F1** COOP →
  `same-origin-allow-popups` (was silently breaking SSO/UIA popups in prod);
  **F2** O(n²) list drain → single-pass local room/DM/space lists (dropped the
  `fetchAllPages` cursor machinery, shared `useLocalList`); **F3** no public source
  maps (hidden maps + nginx 404); **F4** shield used a forgeable own-sender check →
  switched to local-echo `status`; **F5** UIA popup could hang → 5-min timeout (and
  the same fix for the SSO **login** popup). Low sweep: concurrency-limiter
  `max<=0` deadlock + over-admission race; a dead `allowSso` param; unified the two
  errcode readers; **`content-visibility` on room-list rows** (parity with message
  rows — the audit's room-list scale gap). Full windowing (TanStack) evaluated +
  deliberately deferred (latent-scale-only; content-visibility keeps the DOM whole,
  preserving find-in-page/focus).
- **Real-homeserver verification (run green)** — the opt-in integration suite
  (`WebDataLayer.integration.test.ts`) was authored but never run. Ran it against
  a live Synapse and extended it from login→create→send→read to also cover the
  real-server-only paths: the homeserver `/search`, spaces (room hierarchy, tree,
  add-room), reaction/edit/redaction, power levels, and — with a second account —
  invite accept/decline plus the audit-`denied` path (an under-powered member's
  Forbidden action recorded as `denied`). All green; no product bugs. Two
  real-server quirks handled in the harness, not product code: room-creation
  burst rate-limiting (retry-with-backoff plus a shared room instead of one per
  test) and `m.room.power_levels` landing via sync just after createRoom (poll).
  First time the Web data layer has run against a real server.
- **SSO sign-in (popup loginToken flow, M6 half)** — SSO login now works,
  IL-4-clean. `loginSsoStart(server)` returns the homeserver `/login/sso/redirect`
  URL + a CSRF `state` nonce held **in memory** (the popup model means the opener
  never navigates, so no `sessionStorage`/`localStorage` — the data-at-rest
  boundary the redirect flow would have crossed). `useLoginSso` opens the popup; a
  static `public/sso-callback.html` postMessages `{ state, loginToken }` back
  (origin- + type-checked); `loginSsoComplete(state, code)` verifies the nonce and
  exchanges the loginToken via `m.login.token`, reusing the password flow's
  session setup (`establishSession`). LoginForm gained a "Sign in with SSO" button
  (gated on `allowSso`) and now renders SSO-only deployments. Push is still
  stubbed (Sygnal). Follow-ups: per-IdP buttons + gating on discovered
  `supportsSso`.
- **Fuzzy / typo-tolerant search fallback** — the homeserver `/search` (whole-word,
  exact) and the substring scan can't match typos, so "buget" returned nothing.
  Now when an exact text search comes up empty, both layers fall back to a
  bounded-edit-distance scan over loaded messages and return those flagged
  `SearchHitDTO.fuzzy`, so "buget" surfaces "budget". New pure
  `shared-types/search/fuzzy.ts` (`boundedEditDistance` + `fuzzyMatchesText`:
  per-term exact-substring-or-edit-budget, short terms strict, phrases exact, AND
  across terms). Web namespaces the fuzzy page cursor `f:`; GlobalSearch +
  RoomMessageSearch label fuzzy results "No exact matches — showing similar."
  Loaded-corpus-only by nature (the server can't fuzzy); a persistent/offline/
  E2EE index is still future + IL-4-gated.
- **Unified Home rail + account menu (UX redesign)** — the Direct messages |
  Rooms **tab switcher is gone**; Home now shows both as titled `ConversationSection`s
  at once, each with a "+" beside the noun it creates (Start direct message / Add
  room), Invites above them, and one filter box across both (matching neither
  collapses to a single "No conversations match your filter."). The header
  simplified to app-name/breadcrumb + global-search; the "+" moved out of it. The
  footer's competing Manage/Sign-out buttons became one `AccountMenu` (avatar +
  identity + a `⋯` menu: Change profile image / Manage console / Sign out-danger),
  guarded against overlapping uploads + double sign-out (`ActionMenuItem` gained
  `disabled`). Space-scoped view unchanged. `RailView`/the view state removed.
- **Perf H1 — memoised bubbles + content-visibility virtualization** —
  `MessageBubble` is `React.memo`'d with a field comparator (compares the rendered
  `EventDTO` fields by value, since `useTimeline` rebuilds the array each refetch),
  and each row carries `content-visibility: auto` + `contain-intrinsic-size`, so
  the browser skips style/layout/paint for off-screen rows while every row stays
  in the DOM — preserving getElementById/scrollIntoView jumps, the load-older
  anchor restore, and follow-to-bottom, with zero test rework. Chosen over a JS
  windowing lib (can't measure in jsdom → would force mocking ~15 timeline tests;
  would replace the custom scroll system). DOM node-count reduction (the one thing
  it doesn't do) is now minor — memo removed the re-render cost and the window is
  bounded by the paging limit. A react-virtuoso pass can follow if node count
  matters.
- **Search slice 4b — Web `in:`/`in-space:` resolution** — the Web layer resolves
  the scope operators like InMemory (room by id/name/canonical-alias; `in-space:`
  → the space's direct child rooms; OR within an operator, AND across) and scopes
  **both** backends: the server `/search` gets the resolved ids as its `rooms`
  filter (+ a room-id post-filter backstop), the loaded-timeline fallback filters
  to the same set. Named-nothing-known → empty (no server call); a room scope
  outside the set short-circuits. Replaces the old "refuse in:/in-space" stub.
- **Perf: bridge activity-emit coalescing** — `emitRoomActivity` coalesces
  leading-edge per room within a microtask: the first `room.updated{activity}` for
  a room emits synchronously (no latency), further activity for that room is
  suppressed until the microtask drains — so a /sync burst collapses to one
  invalidation per room instead of N. Different rooms keep their own first emit;
  structural `room.updated` is never coalesced.
- **Perf M4 — roomId threaded into edit/redact/react** — `editMessage` /
  `redactMessage` / `addReaction` / `removeReaction` now take `roomId` first
  (every caller already has it on the message DTO), so the data layer addresses
  the room directly instead of scanning every joined room (`roomForEvent` in Web /
  a `timelines` walk in InMemory) to find the event. Contract + both impls + the
  three hooks + their callers + tests updated; `roomForEvent` deleted.
- **Perf: lean `room.updated` + scoped invalidation (M3+M2)** — `room.updated` now
  carries only `{ roomId, changed? }` instead of a full `RoomDTO`, so the bridge
  no longer builds + discards a `roomToDto` on every timeline event (the router,
  the sole subscriber, only ever needed the id). High-frequency message/unread
  emits are tagged `changed: "activity"`, so the router invalidates narrowly (room
  list + that room's detail) instead of all ~9 room-scoped families — a busy chat
  no longer re-derives the whole space/member/power surface at message rate.
  Structural changes (membership, power, settings, space children, new room) stay
  broad. (The follow-ups noted here — M4 roomId threading, bridge emit coalescing,
  and H1 — have all since shipped; see the newer entries above.)

- **Add room/space IA split (UX)** — the one overloaded "＋ Add a room or space"
  (four tabs) is gone. Each object type owns its add-surface: the DM header ＋ =
  New direct message, the Rooms header ＋ = **Add room** (`RoomAddPanel`:
  Create / Join), and a persistent **Add space** ＋ in the space rail = **Add
  space** (`SpaceAddPanel`: Create / Join). Tabs are verb-only (the modal title
  gives the noun; also avoids colliding with the forms' "Create room/space"
  buttons), via a shared `TabBar` primitive. The space rail is now **always
  visible** (Home + Add space) so creating/joining a space is always reachable —
  spaces are a primary nav object, not a room sub-action. `RoomCreatePanel`
  removed.
- **Audit log (web recorder + admin viewer)** — the web layer now keeps an
  in-memory, hash-chained audit log for the signed-in session (IL-4: heap-only,
  never IndexedDB/disk, lost on reload; SHA-256 `prevHash` chain; bounded to the
  newest 1000). It records the moderation actions it performs
  (`power_level_changed`, `kick_member`, `ban_member`, `unban_member`,
  `redact_event`) and emits `audit.emitted`. New `AuditRecorder`; `getAuditLog`
  implemented (was stubbed), newest-first, room-filterable; InMemory aligned to
  newest-first; shared `paginate` extracted to `src/data/pagination.ts`. UI: a
  `useAuditLog` hook + `AuditLogView` + an admin-only collapsible **Audit log**
  section in Room-info (refreshes on `audit.emitted`). Parity audit contract.
  Coverage: moderation (power/kick/ban/unban/redact) + invite_member +
  room_setting_changed + room_created (createRoom/createSpace — including a
  space's best-effort landing channel, tied to its parent via
  `context.spaceId`) + space_room_added/space_room_removed
  (createSpace + addRoomToSpace/removeRoomFromSpace) + join_room/leave_room
  (join records the canonical id on success, the requested id/alias on a denied
  attempt; a no-op leave and a 404 self-heal are handled — no-op isn't audited,
  self-heal records success) record **both success and denied/failed** (Forbidden
  → denied, else failed) via a shared `auditedAction<T>` wrapper — the wrapper
  passes the run's value through, derives the success target (the new/joined
  room/space id) from it, never re-translates an error the run already translated,
  and skips a client-side `InvalidInput` (e.g. a blank name) since it never
  reached the server. Follow-ups: denied/failed for crypto/push actions; on-disk
  and SIEM sinks (Tauri/M7).
- **Graceful encrypted-message rendering (M5 groundwork)** — `m.room.encrypted`
  events the client can't decrypt are no longer dropped from the timeline; a new
  `MessageContentDTO` `encrypted` variant carries them and the message bubble
  shows a "🔒 Encrypted message — can't be shown (no keys)" placeholder
  (parallels search's `encryptedNoKeys`). The events adapter surfaces
  `m.room.encrypted` (a decrypted event reports its clear `m.room.message` type,
  so only undecryptable ones hit this path). Needs no crypto init or key storage,
  so it's IL-4-neutral. Real encrypt/decrypt is gated on the crypto-storage
  decision (see M5 note).
- **PWA installable shell** — the app is now installable: a web manifest
  (`name`/`short_name`/`start_url`/`scope`/`standalone`/`theme_color`) with icons
  — an SVG (`purpose: any`) plus rasterized **PNGs: 192 + 512 (`any`), a 512
  maskable, and a 180 apple-touch-icon** (generated from the SVG via
  `npm run icons`) — and `index.html` meta (manifest link, theme-color, PNG
  apple-touch-icon + PNG favicon fallback). **No service worker by design** —
  under IL-4 nothing is
  cached to disk (no offline message/secret/static storage; a reload
  re-authenticates), so the shell is install-only, not offline-capable. A
  `pwa-shell` test validates the manifest + wiring and guards against a service
  worker slipping in unreviewed. A static-asset-only SW could be added later if
  offline shell load is wanted, with an explicit never-cache-API/media policy.
- **Manage mode (M8 slice 1)** — a "Manage" toggle in the rail account chip swaps
  the chat shell for a `ManageConsole`: a list of the spaces + rooms you're in
  (filterable), each opening its existing management surface wrapped in a
  `ManageDetail` pane (titled with the room/space name) — `ManageSpace` for
  spaces, `RoomInfoPanel` for rooms. (`RoomInfoPanel` was later decomposed into a
  plain content component so the caller owns the overlay/header/scroll; RoomView
  supplies the room-view overlay, ManageDetail the console chrome.) Reuses
  everything; scoped to what your own token + power levels allow. Org-wide
  oversight and server-level user admin are later slices (need the Synapse Admin
  API + the
  server-admin auth decision).
- **Top-level space directory** — discover + join public **spaces** you're not in
  at all. New contract method `searchPublicSpaces` (Web queries the directory with
  `room_types: [m.space]`; a shared `searchDirectory` helper backs both it and
  `searchPublicRooms` with opposite type filters; InMemory has a `publicSpaces`
  directory). A `SpaceSearch` UI (mirror of `RoomSearch`, with direct-join
  fallback for unlisted ids) powers space discovery; joining selects the space in
  the rail. (Originally a "Join space" tab in the shared create panel; now the
  **Join** tab of the space rail's **Add space** modal — see the IA split above.)
  Parity contract + tests.
- **Sub-space discovery / join** — a "Spaces you can join" section lists the
  selected space's **unjoined** nested spaces (hierarchy-backed `getSpaceRooms`,
  `isSpace && !joined`, suggested first); Join drills straight in via the
  breadcrumb. The counterpart to sub-space navigation (joined nesting) and
  symmetric with the rooms "you can join" section — closes the gap where
  discoverable sub-spaces were invisible. Top-level public-space discovery (a
  directory of spaces you're not in at all) is still open.
- **Sub-space navigation** — nested spaces (a space added as a child of another)
  are now navigable instead of filtered out. A `SpaceSubspacesList` shows the
  selected space's `kind: "space"` children (from `getSpaceTree`); clicking one
  drills in. The Shell now tracks a **space path** (`spacePath`) rather than a
  single selection — Home is `[]`, a rail pick resets to `[space]`, drilling
  pushes, and a `SpaceBreadcrumb` in the rail header lets you click any ancestor
  to go back up. Renders nothing when a space is flat (no sub-spaces). Scope:
  **joined** sub-spaces — `getSpaceTree` classifies children by local SDK room
  state, so unjoined children fall back to `kind: "room"` and are hidden;
  surfacing _discoverable_ (unjoined) sub-spaces needs a join flow and is part of
  space discovery/join below.
- **Full-history search (server-side `/search`)** — `WebDataLayer.search` now
  queries the homeserver's `/search` so results span **all history**, not just the
  loaded timeline window. IL-4-clean: the server already indexes messages, results
  stream over the wire, nothing is fetched or stored locally. Sender names come
  from the response's `context.profile_info` (no room load needed); pagination
  rides the server's `next_batch`. Cursors are namespaced (`s:` server,
  `l:` local) so paging stays on one backend, and the prior loaded-timeline scan
  is kept as a **first-page fallback** when a homeserver has `/search` disabled.
  Encrypted hits with no readable body are flagged `encryptedNoKeys`. Caveats:
  the server can't search E2EE bodies (local index is the future path); real-
  homeserver verification is still pending; and matching is **whole-word/stemmed**
  (the homeserver's full-text index), not substring — e.g. "he" won't match "hey".
  Substring/prefix matching would need the local in-memory index (future).
- **Jump-to-exact-event (global search)** — picking a cross-room search hit now
  opens its room **and scrolls to the matched message**, not just the room top.
  `GlobalSearch.onSelect` hands back `(roomId, eventId)`; the Shell tracks a
  `jump` target and passes `jumpToEventId` through `RoomPane` → `RoomView`, which
  scrolls to `#event-<id>` once its timeline has loaded the event then signals
  `onJumped` to clear it (fires once; plain navigation cancels a stale jump).
  Works within the loaded-timeline window search already covers; deep history
  jumps land with the full-history index.
- **Search result-snippet highlighting** — matched query terms are wrapped in
  `<mark>` in both per-room and global search results. Highlighting is structural
  (a `HighlightedText` primitive splits the snippet into plain-text segments and
  wraps matches in real `<mark>` nodes — never injected HTML, so it stays
  XSS-safe over arbitrary message bodies). `lib/search-highlight` extracts the
  free-text terms (drops `key:value` operators, keeps quoted phrases) and does
  the case-insensitive, longest-first segmentation; both are unit-tested.
- **Profile + member images** — member, message-sender, and own-profile avatars
  now render through the blob pipeline. `MemberDTO.avatarMxc` +
  `EventDTO.senderAvatarMxc` + `SessionDTO.avatarMxc` (Web reads the raw mxc via
  `RoomMember.getMxcAvatarUrl` / the live `User.avatarUrl`; InMemory has a fake
  store). New contract method `setProfileAvatar(image)` (Web: `uploadContent` +
  `setAvatarUrl` + `session.state` emit so the session refetches; InMemory fake)
  with a parity contract test. Swapped to `MediaAvatar`: member + banned rows,
  ManageSpaceMembers, message bubbles, DM rows (partner avatar), and the rail
  account chip — whose avatar doubles as the profile-image picker
  (`useSetProfileAvatar`). With the shared blob cache, repeated senders/members
  cost one fetch.
- **Room images** — room avatars now render through the blob pipeline everywhere
  a room shows: room-list rows, DM rows (keeping the partner presence dot), and
  the room-view header (`Avatar(avatarUrl)` → `MediaAvatar(mxc)`). The Room-info
  settings editor gained an image picker (mirrors the space one, reusing
  `useSetRoomAvatar`), gated by the same edit-power check now that it includes
  `m.room.avatar`. `MediaAvatar` gained a `presence` passthrough. DM rows still
  show the _room_ avatar — the partner's own avatar lands with member images.
- **Shared media blob cache** — `resolveMediaBlob(mxc, fetcher)` dedups the
  authed-media fetch by mxc across all consumers, so the same avatar in many list
  rows (member lists, timelines) costs one network round-trip instead of one
  per mount. Object URLs are still per-consumer (each creates + revokes its own
  from the shared Blob — no reference counting). IL-4-safe: a module-level Map in
  the JS heap only, LRU-bounded (256), wiped on reload and on logout
  (`clearMediaBlobCache` in `useLogout`). Prerequisite for rolling avatars into
  lists. `useMediaBlobUrl` now goes through it.
- **Global / cross-room message search** — a header search icon (always visible in
  the conversation rail) opens a `GlobalSearch` dialog that runs the existing
  `search()` with the `global` scope (all rooms' loaded timelines). Hits are
  labelled by room + sender; picking one opens that room. Builds on the data
  layer's already-cross-room `search()` + `useSearch`. Follow-ups: jump to the
  exact event in another room, and a full-history index (IL-4 memory-only).
- **Space avatar (blob-fetched media pipeline)** — the first media work: upload a
  space image in the Manage-space Info section; it shows in the space rail. New
  contract methods `setRoomAvatar(roomId, image)` (upload → `m.room.avatar`) and
  `resolveMedia(mxc)` (fetch as a Blob). **IL-4-clean display:** `useMediaBlobUrl`
  fetches media as an in-memory object URL (revoked on unmount) and `MediaAvatar`
  renders it — never an `<img src=https-url>` the browser disk-caches. `avatarMxc`
  added to RoomDTO/SpaceDTO (Web reads `m.room.avatar`; InMemory has a fake media
  store). `useSetRoomAvatar` hook; SpaceRail + SpaceInfoForm + the **Invites list**
  use it (an invite's avatar is blob-fetched from its stripped `m.room.avatar` —
  fixing the broken `<img>` an invitee saw, since authed media can't load via a
  plain URL; falls back to initials if the server won't serve prejoin media).
  The pipeline now also drives room avatars (see "Room images"); member/profile
  avatars are next. Caveat: real-homeserver authed-media verification still pending.
- **Space visibility editing** — the Manage-space Info section now has a
  Private/Public toggle (via `updateRoom`, alongside name + description). The Info
  form reads the space as a `RoomDetailDTO` (`useRoom`) for its `joinRule`;
  InMemory now tracks a space's join rule (`spaceJoinRules`) so visibility
  round-trips through getRoom/updateRoom (createSpace seeds it; leaveRoom clears
  it). Image is the only remaining Info field.
- **Default channel per space + leave a space** — creating a space now also
  creates a real chat room **named after the space** (inheriting its visibility +
  invitees, added as a suggested child) — so a space has a place to chat from the
  start, reachable in its room list (`useCreateSpace` orchestrates createSpace →
  createRoom → addRoomToSpace, best-effort). The space header gear became a `⋯`
  **Space actions** menu: **Leave space** (every member) + **Manage space**
  (managers). InMemory `leaveRoom` now drops a space from the rail; `getRoom`
  resolves a space id. Replaces `ManageSpaceButton` with `SpaceActionsMenu`.
- **Space-invite routing fix** — a space invite was indistinguishable from a room
  invite, so accepting it opened the **space as a RoomView with a composer**
  (you could "message the space") and then it was unreachable. `RoomInviteDTO`
  now carries `isSpace` (Web reads it from the invite's stripped create event);
  the Invites row labels it "Space invite"; `onAccepted` hands back the joined
  `RoomDTO` so the shell routes a space to **rail selection** (`switchSpace`),
  never `openRoom`. InMemory `joinRoom` accepts a space invite into the spaces
  store. Tests across data layer + InvitesList + a Shell end-to-end (accept →
  rail, no composer).
- **Manage-space screen** — the header gear opens a single-screen **Manage space**
  dialog (full-screen on mobile): **Info** (rename + description via `updateRoom`
  — InMemory now resolves a space id too, a parity fix), **Rooms** (add/remove +
  suggested), and **People** (member list + roles/kick/ban via the reused
  `MemberActions`, plus **inviting** via a new `inviteUser` data-layer method —
  both layers + contract; InMemory now seeds the creator as a member and resolves
  spaces in `listMembers`). `canModerate` moved to `lib/rbac` (shared with the
  room panel). New `ManageSpace` / `SpaceInfoForm` / `ManageSpaceMembers`;
  `ManageSpaceRoomsButton` → `ManageSpaceButton`. Image + visibility editing next.
- **Space-rail toggle consistency** — the collapse "«" now sits at the top of the
  expanded rail (was bottom), matching the expand "»" position in the collapsed
  strip so it doesn't jump between states.
- **Suggested-room join view (member side)** — `getSpaceRooms(spaceId)` on the
  contract (both layers + contract tests), backed by the homeserver **room-
  hierarchy API** (`getRoomHierarchy`) on Web so even **not-yet-joined** children
  carry real name / topic / member-count + `suggested` + `joined` flags (InMemory
  mirrors it from its children map). `useSpaceRooms` hook (new `spaceRooms` query
  key, broadly invalidated on any room.updated/removed so a join refreshes it); a
  **"Rooms you can join"** section under the space's joined list — not-yet-joined
  rooms, suggested-first + badged, each with a Join that navigates on success.
  Sub-spaces filtered out for now. Closes the inprocessing loop: admin sets up the
  space + marks rooms suggested, a newcomer joins them in a click.
- **Add rooms to a space** — `addRoomToSpace(spaceId, roomId, suggested)` +
  `removeRoomFromSpace` on the contract (both layers + contract tests). Web writes
  `m.space.child` state (via + suggested; empty content tombstones on remove);
  InMemory mutates its space-children map + childCount. Both emit `room.updated` on
  the space so `getSpaceTree` (and the open space view) refresh. `useSpaceChildren`
  hooks; a power-gated **"Manage rooms"** dialog in the space header — your joined
  rooms as a checklist (check = in space) with a per-row **Suggested** toggle.
  Gate uses the per-event power level for `m.space.child` (state-default 50);
  InMemory `createSpace` now seeds the creator as admin so the gate lights up.
  Next: the member-side suggested-room **join** view.
- **Remove the native search "×"** — hid the WebKit `::-webkit-search-cancel-button`
  on `input[type="search"]` (message search + rail filters) in `global.css`.
- **Create a space** — `createSpace(input)` on the contract (both layers +
  contract tests; `CreateSpaceInput` = name / visibility / invite). Web creates an
  `m.space`-type room (`creation_content: { type: m.space }`); public → open join,
  and on a real homeserver the space room may also be directory-listed + get a
  best-effort hidden alias (InMemory skips both for spaces). Both emit
  `room.updated` (a space is a room) so the spaces rail refreshes. **Spaces are
  kept out of the "Join room" search** — `searchPublicRooms` requests rooms-only
  server-side (`room_types: [null]`) with a client-side guard — so a timeline-less
  space can't be opened/joined as a RoomView (no in-app space discovery yet).
  `useCreateSpace` hook; a `NewSpaceForm` (originally a "New space" tab in the
  shared create dialog; now the **Create** tab of the space rail's **Add space**
  modal — see the IA split above), always reachable even with zero spaces;
  creating one selects it in the rail. Shared `parseInviteList` extracted to
  `lib/format`. Aimed at spaces-as-suborgs for inprocessing new members.
- **Room settings** — Room-info is now editable: `updateRoom(roomId, patch)` in
  the contract (both layers + contract tests; `RoomSettingsPatch` = name / topic /
  visibility, only-changed-fields applied), `useUpdateRoom`, and a power-gated
  editor in `RoomInfoPanel` (name, description, Private/Public toggle). Gate uses
  the per-event power level (`events[type]` or state-default 50); the homeserver
  stays the final authority (denied edits surface as `Forbidden`). Flipping a room
  to public best-effort mints a hidden unique alias (`#name-<suffix>:server`) when
  it has none, so it has a stable shareable handle even where the directory is
  restricted (mirrors create). Avatar editing deferred (no media / IL-4).
- **Per-room message search** — a header search icon opens an in-room search
  overlay (full-screen on mobile, side panel on desktop) that scans the **loaded**
  timeline (case-insensitive, recent-first) and jumps to the matched event.
  Memory-only per IL-4; full-history index deferred.
- **Room-info full-screen on mobile** — the info panel now covers the room view on
  mobile (like the room covers the rail) instead of squeezing the timeline; static
  side panel on desktop.
- **UX + bug-fix pass** (post-Spaces):
  - **Create/join in a modal** — a `Dialog` primitive (centered on desktop,
    full-screen sheet on mobile; Escape/backdrop/✕ close, focus trap, focuses the
    first field) replaces the cramped in-rail "+" panel.
  - **Collapsible space rail** — renders nothing when you're in no spaces; `«`/`»`
    collapse to a thin strip otherwise.
  - **Mobile grouped-message time** — a touch tap reveals a continuation
    message's gutter time (desktop had hover-only).
  - **Join by room id** — directory results join via the room id, not a possibly
    stale/case-mismatched `canonical_alias` (fixed `#Public:localhost` → "no room
    found").
  - **Public rooms = open join + best-effort directory listing** — createRoom's
    `visibility:"public"` requests the listing, but the homeserver may restrict
    the directory (`room_list_publication_rules`), so it's best-effort and not
    forced/surfaced as an error; the room is created + joinable regardless. When
    possible, public rooms also get a hidden unique alias (`PublicNew` →
    `#PublicNew-<suffix>:server`) so duplicate display names do not collide.
    UI copy says as much. InMemory lists public rooms in its permissive dev
    directory so create→search→join is testable locally.
  - **Rail width** — nav is `flex-1 md:w-80`, inputs `min-w-0`, so the "+" panel
    can't overflow the rail.
- **Spaces** — `listSpaces` + `getSpaceTree` on both layers (spaces adapter:
  isSpace, spaceToDto, spaceChildRefs) + contract; `useSpaces`/`useSpaceTree`;
  far-left `SpaceRail` (Home + space icons) scoping the conversation rail to a
  space's rooms via `SpaceRoomsList`. Web `listRooms` now excludes spaces so a
  container can't leak into the room list. Plus a rail fix: `min-w-0` on the
  search / new-DM inputs so the "+" panel doesn't overflow the rail.
- **Create-room** — `CreateRoomInput` and `createRoom` in the contract (both
  layers, with contract tests); `useCreateRoom`; a `NewRoomForm` (name, a
  Private/Public toggle, comma-separated invites) behind the Rooms "+" — first
  via a `RoomCreatePanel` "New room | Join room" toggle, now `RoomAddPanel`
  (Create / Join; see the IA split above). Rooms are unencrypted (E2EE is M5).
- **Review-driven cleanup** — security (createDm error translation; SDK-logger
  trust-boundary note), data-layer DRY (requireClient, requirePositiveLimit,
  shared liveState/readStateContent, matrix-error.ts, localpartOf), and UI
  primitives (AsyncStates, InlineError, InlineConfirm, Avatar consolidation +
  relocation to primitives/, memberCount/filterByName helpers).
- **Pending invites surface** — `listInvites` in the contract (RoomInviteDTO,
  both layers + contract tests); `useInvites`; central router invalidates
  `invites` on room.updated/removed; `InvitesList` in the rail (Accept→join+nav /
  Decline). **Reject-invite UI** = Decline. **Dead-invite self-heal** (M_NOT_FOUND
  only): dm-auto-accept leaves+forgets a gone DM invite; `InvitesList` auto-declines
  a gone room invite; **`WebDataLayer.leaveRoom` hardened** to best-effort
  `forget` + emit `room.removed` when `leave` 404s.
- **Segmented `Direct messages | Rooms` rail** — one list at a time, single filter
  per view + a `＋` for the add flow (collapses the 3-search-bar clutter); account
  chip pinned at the bottom; DMs the first/default view. (The `＋` originally
  revealed an inline create panel in the scroll region; add flows now open in a
  modal — see the IA split above.)
- **Rail reorg** — DMs to the top, account to the bottom.
- **Message rendering** — left-aligned avatar/name rows (no bubbles) + real sender
  avatars; 5-min grouping + date dividers + hover exact-time; timeline scroll
  behavior (stick-to-bottom, anchored load-older); "N new since you left" jump +
  divider; visibility/near-bottom-gated auto-mark-read; delayed "Sending…".
- **DMs** — `listDms`/`createDm`, New-DM form, DM-row presence specialization,
  **DM-invite auto-accept** (single shared room, m.direct reconcile).
- **Admin** — RBAC, kick/ban/unban + Banned section, `redactEvent` (mod delete),
  redaction power-level fidelity; uniform Web error translation.
- **Quiet login** — dm-auto-accept dedup, isSpaceRoom create-event guard, benign
  push-rule warning filter.

Full detail is in `git log` and the memory `deferred-followups`.

---

## How to use this file

- When you finish a chunk: move it from backlog → "Recently shipped," and update
  the milestone tracker if a milestone advanced.
- When a new idea/plan appears: add it to the backlog (don't let it live only in
  conversation).
- Keep the memory file `deferred-followups` as a lightweight pointer to this file;
  this file is the source of truth.
