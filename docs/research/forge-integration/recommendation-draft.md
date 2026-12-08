# Recommendation draft for final adversarial review (NOT the packet — input to it)

Orchestrator's consolidated recommendation, assembled 2026-07-30 from all waves.
Each item: decision + one-line basis. RedTeamLead: attack this. Look for the
broken assumption, the unpriced risk, the claim that outran its evidence.

## Verdict

BUILD, WITH CONDITIONS — feasible end to end. Read-only pilot first
(notifications + Development panel + timeline cards); membership sync (Domain W)
and E2EE-room delivery are separately gated phase-2 features per red-team
verdict. Basis: 05-security/verdict.md §1; all Wave 1–3 gates passed.

## D1 — Matrix identity proof

PRIMARY: same-origin Bearer → one-time whoami → immediate discard (jam-sync
mint pattern) → ≤15-min device-identifier-bound HMAC gateway session
(ticket.ts crypto; device-identifier binding is log-scrape replay defense,
not device proof — CR-I-7).
FALLBACK: Matrix OpenID request_token + federation userinfo, config-flagged
(matrix-js-sdk getOpenIdToken E008; matrix-sdk 0.17 Account::request_openid_token
E014 — the pinned Tauri version IS confirmed). Gateway room identity: ordinary
service-account bot. Appservice and Synapse modules rejected.

## D2 — E2EE bot model

Dedicated bot account, matrix-bot-sdk + matrix-sdk-crypto-nodejs (archival-bot
precedent, in-repo, working). Gateway-authoritative tri-state encryption map
(encrypted/unencrypted/unknown; unknown ⇒ hold, never send). Fail-closed is
gateway-enforced (SDK does not reject plaintext into encrypted rooms, E011).
Appservice end-to-bridge (MSC3202/4203) rejected: same plaintext trust point,
worse ops. Plainly stated: the bot is a plaintext trust point (end-to-bot).

## D3 — Credential domains

Unconditional three-way split: D-READ (read-only provider credentials),
D-PROV (provisioning credentials — reconciler worker only, absent from
ingestion processes), per-user OAuth (identity linking + user-attributed
actions). GitHub App private keys KMS/HSM-held, audit-per-mint; IATs
memory-only; envelope encryption at rest; tokens never in URLs/DTOs/logs.

## D4 — Revocation default

STAGED (72h grace + notification + cancel-on-rejoin) as the default for all
integration-owned grants. IMMEDIATE revocation on Matrix ban ONLY where the
revocation path is RESTORABLE (team/group-mediated grants); GitHub
outside-collaborator direct grants stay STAGED even on ban with a nonzero
grace floor — outside collaborators can never be team-mediated, and their
removal HARD-DELETES private forks (CR-I-2 repair; revocation-policy.md §7).
Never revoke blind (fresh provider evidence required); only integration-owned
grants are revocable (six-way provenance: desired/observed/pending/inherited/
manual/integration-owned + externally-managed); max-delta circuit breaker;
dry-run first. Side effects documented: GitHub outside-collaborator removal
hard-deletes private forks; GitLab invited users consume seats; IdP-synced
teams are API-immutable (observe-and-report only). STAKEHOLDER ALTERNATIVE
(S2, open): notify-only revocation (report, never write) — carry both to the
stakeholder; engineering default is staged as above.

## D5 — Presentation MVP

Hybrid: timeline cards (custom msgtype, structured no-HTML content, mandatory
plaintext body fallback, edit-in-place, thread-per-work-item, 2s aggregation,
quiet-by-default) + Development panel (third RoomView peer surface: bindings,
health, failures). MVP cut: cards + panel-lite + link dialog. Deferred:
work-item lists, write actions, CI-as-reactions, thread UI, per-user inbox.

## D6 — Placement

In-repo `forge-gateway/` standalone service on jam-sync conventions (Postgres,
migrations, Dockerfile, fail-closed startup, `npm run test:standalone`).
Separate-repo extraction triggers: (a) independent release cadence demanded;
(b) a second consumer product appears; (c) gateway CI matrix measurably slows
Chat gates; (d) org/ATO boundary requires separate ownership. Extraction must
ship CI provisioning on day one — board-kit's sibling-path `npm ci` debt
(CONSUMING.md) is the cautionary tale; do not repeat it.

## First provider

GitHub.com (public SaaS assumption); GitHub GHEC/GHES (enterprise, same
adapter); Forgejo v15/v16 (self-hosted OSS); GHES-or-GitLab-SM in-boundary for
IL-4/CUI (incumbent-decided; GitLab Dedicated if managed single-tenant is
mandatory). GitLab second adapter. Bitbucket/Azure deferred (reasons documented:
BB membership surface in deprecation flight + no PKCE; Azure unsigned webhooks).

## Architecture skeleton

Browser/Tauri → same-origin nginx `/forge` route → forge-gateway (session
exchange, OAuth, binding API, panel/status reads) + ingress worker (webhook
verify/dedup/normalize/queue) + reconciler worker (phase 2, D-PROV) + Matrix
bot (E2EE delivery) + Postgres (bindings, links, grant ledger, deliveries,
queues, hash-chained audit). MatrixDataLayer gains only 4 Matrix-state methods
(link state event + ticket); all provider traffic behind a separate
ForgeClient. Instance allowlist is deployment-admin-managed; bindings honor
only registered instances (CR-W-7). Custodianship: N custodians per binding
(verified identity link + provider admin proof); zero valid custodians ⇒
suspended (one liveness semantic for delivery and sync).

## Room authorization

T1 mutating actions: force-fresh membership+PL read at write time (zero cache).
T2 reconciler: event-invalidated. T3 reads: 60s generation-guarded cache.
Per-delivery custodian fast path: fail-closed custodian-access check behind a
60s generation-guarded cache (CR-W-1) — distinct from the T3 cache.
Event-driven invalidation wiring (acl-bridge invalidate/invalidateUser) is a
shipped, tested gate item (it is caller-less today). Forge authority: a
custodian's own UAT proves repo admin at bind/change + per-delivery fast path

- 24h re-proof floor. Binding configuration mutates EXCLUSIVELY through the
  T1-graded gateway API; the room state event is a bot-repaired MIRROR of the
  binding row — out-of-band edits are rewritten within one sync cycle and the
  editor audited (SR-2; binding rows are the only delivery route).

## Timer table (CR-X-3, tabulated per red-team requirement)

| Timer                                | Value                            | Governs                                                                                                                 |
| ------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Gateway session TTL                  | ≤15 min                          | D1 session (proof-8 residual bound)                                                                                     |
| T3 authority cache                   | 60 s                             | panel/status reads                                                                                                      |
| Custodian fast-path cache            | 60 s                             | per-delivery custodian check (CR-W-1)                                                                                   |
| Webhook ACK budget                   | <2 s (10 s provider limit, E015) | ingress                                                                                                                 |
| Aggregation window                   | 2 s                              | card updates                                                                                                            |
| Custodian forge-admin re-proof floor | 24 h                             | custodianship (M8)                                                                                                      |
| T2 full-sweep floor                  | 6 h (+ boot, + gen++)            | reconciler catch-up                                                                                                     |
| Revocation grace                     | 72 h (configurable)              | staged revocation                                                                                                       |
| authority_lost window                | 7 d                              | provisioning-credential-loss confirmation: freeze + alert; staged revocation COMPLETES if no operator response (CR-I-4) |
| Reauth grace                         | 30 d                             | identity link staleness                                                                                                 |
| Suspended-queue retention            | 72 h (AO-configurable)           | held deliveries                                                                                                         |
| GitHub delivery window               | 3 d (E013)                       | dedup retention sizing                                                                                                  |

## MVP scope

GitHub adapter + FakeProvider; session exchange; OAuth linking; single-repo
binding with registered-instance gate + custodian proof; HMAC webhook ingress
with dedup; timeline cards in E2EE rooms (fail-closed); Development panel-lite;
demotion/leave → prompt gateway-access loss; audit ledger. NOT in MVP:
membership sync writes, user-attributed actions, non-GitHub providers, per-user
inbox, multi-repo bulk ops, HA.

## Non-goals (v1)

No Git CLI operations anywhere (T31 absent-by-design); no provider tokens in
Matrix room state; no per-room arbitrary forge URLs (SSRF posture); no
appservice ghost attribution; no automatic revocation of manual/inherited/
externally-managed access; no claims of IL-4/FedRAMP authorization for any SaaS
forge (stakeholder decision S1); no BoardKit entanglement.

## Phases (directional)

- Phase 0 (spike): the Wave-3 spike as designed; FakeProvider-first, GitHub
  live second pass. Exit: all 10 proofs green, 0 failure criteria tripped.
  Scoped to NON-CUI repos pending stakeholder S1 (public-SaaS egress).
- Phase 1 (read-only pilot): productionize spike → forge-gateway; G1–G4 tests
  pass; audit schema live; deploy behind /forge. Exit: red-team P0 list closed
  - Tauri packaged-build service-URL wiring solved (W7 — Phase-1 EXIT BLOCKER,
    the native shell cannot reach the gateway without it). Non-CUI repos only
    pending S1.
- Phase 2a (E2EE delivery hardening): bot key-recovery runbook, honest
  presence, held-queue drain drills. Exit: P1 items 9–11, 14–15 closed.
- Phase 2b (membership sync): D-PROV introduced; staged revocation; dry-run;
  circuit breaker; per-deployment feature flag, default off. Exit: G5 tests +
  P1 12–13 closed; security-officer enablement audit.
- Phase 3 (second provider + user-attributed actions): GitLab adapter; action
  verbs with capability flags and outcome re-verification.

## Extraction triggers

See D6. Re-evaluate at each phase boundary.

## Top risks (pre-review)

R1. SSRF via forge URLs (mitigated G1; allowlist governance is the load-bearing
control). R2. Gateway as designed confused deputy (G2; caller-authority
grading). R3. Credential theft blast radius (G4; domain split + KMS).
R4. Revocation doing damage (staged + never-blind + circuit breaker; GitHub
fork deletion documented; ban-immediate scoped to restorable paths).
R5. E2EE trust-point acceptance (stakeholder S1/S4; plaintext fallback
forbidden). R6. Provider provenance gaps (own grant ledger; GitLab created_by
sole cross-check). R7. Cross-room / multi-instance leakage (G3/T32, both
Critical: binding-row routing, instance-keyed-everything, registered-instance
gate). R8. IdP-synced team fights (externally-managed, read-only).
R9. PHASE-1 EXIT BLOCKER: Tauri packaged-build service-URL gap (W7 — nothing
sets CHAT_JAM_SYNC_URL/CHAT_FORGE_GATEWAY_URL for packaged builds; native
shell cannot reach the gateway). R10. Bot sync latency vs revocation-latency
SLO + rate-limit/sweep volumes at scale (spike-measured, not promised).

## Top unknowns (pre-review)

U1. IL-4/FedRAMP status of all SaaS forges (unverified; S1). U2. GHES field
coverage (access_source/inherited; fork-deletion parity). U3. GitLab webhook
signing-token settable via REST; created_by for SAML/SCIM JIT. U4. Forgejo
webhook retry semantics; Bitbucket revoke endpoint absence + legacy 1.0
endgame. U5. KMS availability in target enclave. U6. CI-on-main green re
board-kit sibling path (W5). U7. Bot crypto-store FIPS path (N5-class; AO
decision). U8. Repo-name sensitivity classification (S-decision). U9. Element
Extensions Store catalog state. U10. matrix-bot-sdk 0.8/crypto-nodejs 0.4
maintenance trajectory (supply-chain watch).
