# Final decision packet — Git forge integration for Chat

Campaign: 2026-07-30, four waves, seven specialist agents + orchestrator
verification. Every material claim traces to `../evidence/evidence-ledger.csv`
(E001–E026), the per-area findings, or live code (file:line). Contradictions:
`../evidence/contradictions.md` (16 entries). Confidence taxonomy:
`../evidence/confidence-summary.md` (VERIFIED / INFERRED / RECOMMENDED /
UNKNOWN). This packet is self-sufficient; sibling files carry full detail.

Sibling packet files: `executive-brief.md` · `architecture.md` ·
`provider-matrix.md` · `threat-model.md` · `implementation-roadmap.md` ·
`adrs.md` · `open-questions.md` · `annotated-bibliography.md`.

---

## 1. Feasibility verdict by feature slice

| Slice                                          | Verdict                                             | Basis                                                                                                                                             |
| ---------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Room↔repo binding + repo/PR/CI visibility      | **FEASIBLE — easy-to-moderate**                     | Verified APIs everywhere; Chat seams mapped (RoomView, DTOs, query router)                                                                        |
| Signed webhooks → filtered room notifications  | **FEASIBLE — moderate**                             | HMAC everywhere except Azure; dedup/ordering semantics designed and spike-reviewed                                                                |
| Rich PR/pipeline cards                         | **FEASIBLE — moderate**                             | Card variant fits MessageContentDTO + no-HTML pipeline; CSP blocks provider avatars (accepted)                                                    |
| E2EE-room notifications                        | **FEASIBLE — hard, gated**                          | Bot proven in-repo (archival-bot); fail-closed is gateway-enforced (SDK does not); trust-point acceptance is a stakeholder call                   |
| Membership sync                                | **FEASIBLE — hard, gated, phase 2**                 | APIs sufficient (GitHub IAT + Members:write verified); provenance gaps force a gateway grant ledger; revocation side effects real (fork deletion) |
| User-attributed actions (rerun, review, merge) | **FEASIBLE — later**                                | Per-user OAuth + capability flags; provider verb asymmetry documented                                                                             |
| Azure DevOps                                   | **INADVISABLE for CUI without explicit acceptance** | Unsigned webhooks; no app model                                                                                                                   |
| Bitbucket                                      | **DEFER**                                           | Membership surface in deprecation flight; no PKCE; no revoke endpoint                                                                             |

## 2. Recommended decisions (all RECOMMENDED; evidence in adrs.md)

- **Provider order:** GitHub.com → GitLab → Forgejo/Gitea; GHES/GitLab-SM
  in-boundary for IL-4 (ADR-10).
- **Authentication model:** Bearer→whoami→discard → ≤15-min HMAC session
  (device-identifier-bound, audience-bound); OpenID fallback (ADR-1).
  Per-user OAuth linking keyed (instance_id, numeric account_id) (ADR-4).
- **Room authorization:** T1 force-fresh for mutations / T2 event-invalidated
  reconciler / T3 60s cached reads / per-delivery custodian fast path 60s,
  fail-closed (architecture.md §6).
- **E2EE bot:** dedicated bot account, fail-closed tri-state encryption map
  (ADR-2, ADR-3). End-to-bot trust point stated plainly.
- **Repository placement:** in-repo `forge-gateway/`; extraction triggers
  named (ADR-6). BoardKit untouched (ADR-12).
- **Package/service layout:** `forge-gateway/` (api + ingress + bot +
  reconciler-phase-2 + migrations + Dockerfile), `packages/contracts` +4
  methods + card DTO, `src/…/forge/` ForgeClient + panel + card renderer,
  nginx `/forge`, compose service (architecture.md §8).

## 3. Architecture (full diagrams: architecture.md)

System: client (UI + MatrixDataLayer + ForgeClient) → same-origin nginx
`/forge` → gateway (API / ingress / bot / Postgres) → homeserver + registered
forge instances. Trust boundaries: device → edge → gateway domain (new:
confused deputy, credentialed egress, internet ingress) → external. Identity,
binding, and delivery sequence diagrams: architecture.md §3–§4.

## 4. Membership reconciliation state machine (full: 03-identity/)

Gateway grant ledger = system of record. Six-way provenance:
desired/observed/pending/inherited/manual/integration-owned +
externally-managed. Only integration-owned revocable. Staged 72h revocation;
ban-immediate ONLY for restorable team/group-mediated grants (outside-
collaborator direct grants staged even on ban — fork-deletion hazard);
never blind; max-delta circuit breaker; dry-run first; outage ⇒ no
revocations. Fencing: idempotency keys + binding generation + subject
version. Notify-only is the explicit stakeholder alternative (S2).

## 5. Provider matrix (full: provider-matrix.md + 02-providers/)

Decisive rows: app/installation identity = GitHub only; webhook HMAC = all
except Azure (unsigned); grant expiry = GitLab only; provenance = none
first-class (GitLab `created_by` sole integration-created-grant marker);
audit = tier-gated almost everywhere. DO-NOT-NORMALIZE list honored by the
adapter interface (16 capability flags).

## 6. Normalized domain model + adapter interface (full: 06-spike/interfaces.md)

`ForgeProvider` adapter: repo discovery, PR/MR reads, pipeline reads,
statuses, webhook management, membership reads (writes behind phase-2
interface), with `capabilities` flag-set; verbs `retry`/`cancel` OPTIONAL
per-adapter. Gateway domain: Instance (registered), Binding (+custodians,
+webhook registration), IdentityLink, WorkItem (root card correlation),
Delivery, QueuedEvent, GrantRecord, AuditEvent. Card DTO:
`us.teambespin.chat.forge.card` msgtype, structured no-HTML content,
mandatory plaintext body fallback, delivery provenance field, registered-
origin link validation.

## 7. Gateway database schema (full DDL: 06-spike/data-model.md)

`registered_instance` (allowlist) · `identity_link` ((instance_id, numeric
account_id) ↔ MXID) · `oauth_state` (single-use) · `room_binding` (delivery
route; instance_id + numeric repo id + room_id) · `binding_custodian` ·
`webhook_registration` (per-binding hook + secret) · `work_item_root` ·
`deliveries` (UNIQUE(provider, instance_id, delivery_id); no-id class stores
binding-scoped content hash AS delivery_id) · `delivery_queue` (normalized
events only) · `grant_ledger` + `reconcile_op` (phase-2 shaped) ·
`audit_event` (hash-chained). G4 byte-scan: no credential plaintext anywhere.

## 8. Frontend integration plan (full: 06-spike/frontend-integration.md)

MatrixDataLayer +4 methods (link state events + ticket) on all three layers +
contract suite; separate ForgeClient (injected, fakeable); card variant in
MessageContentDTO (web renderer + Rust parity; never grouped/continuation);
Development panel as third RoomView peer surface + actions-menu "Link
repository"; 3 query keys + one router invalidation line; InMemory seeds +
renderWithProviders + fake provider for tests; Tauri session exchange
Rust-side (no provider credential in webview — spike proof 9).

## 9. Security controls (full: threat-model.md + 05-security/)

G1 SSRF (allowlist + full pipeline + pin-and-connect + egress default-deny) ·
G2 confused deputy (custodian's own admin proof; force-fresh grading) · G3
cross-room leakage (binding-row routing; instance-keyed everything) · G4
token theft (3 domains; KMS/HSM; memory-only IATs; byte-scan tests) · G5
demotion races (grade-at-action; event-driven invalidation; fencing). P0
before build: 8 items (verdict.md §3). P1 before phase 2: 7 items. 32-threat
register with required tests.

## 10. Failure-mode and recovery matrix

| Failure                            | Behavior                                                                                                    | Recovery                              |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Homeserver down during grading     | 503 `FORGE_UPSTREAM_MATRIX` (failure, never denial)                                                         | client retry; no sign-out             |
| Provider outage                    | cards stale-marked, never fabricated; **no revocations**                                                    | resume on recovery; sweep catches up  |
| Webhook duplicate/reorder          | dedup (exactly one card); event-as-hint rendering                                                           | content-addressed txnIDs              |
| No delivery id (Azure-class)       | content-hash-as-delivery_id dedup                                                                           | same                                  |
| Room becomes encrypted mid-binding | fail-closed pause; panel-only surfacing                                                                     | held queue 72h, custodian-gated drain |
| Bot kicked from room               | binding suspended; queue held; digest on resume                                                             | re-invite + custodian action          |
| Bot crypto-store loss              | fail-closed halt (no plaintext fallback)                                                                    | key-recovery runbook (phase-2 gate)   |
| Provider credential revoked        | D-READ degradation flagged; `authority_lost` freeze + alert; staged teardown completes after 7d no-response | operator re-credential                |
| Binding tombstoned (repo transfer) | suspension pending re-validation                                                                            | custodian re-proof                    |
| Zero valid custodians              | binding suspended (delivery + sync)                                                                         | custodian re-link/re-proof            |
| Kicked/demoted user                | graded calls deny within invalidation bound; session re-mint succeeds (identity-only), is useless           | ≤15-min residual measured             |
| GitHub hook delivery gap (>3d)     | polling reconciliation                                                                                      | redelivery API within 3d              |

## 11. Testing strategy

`implementation-roadmap.md` §Testing: unit / contract (3 layers) / fake
provider / provider-live (sandbox org) / Matrix-live / E2EE two-client /
replay / concurrency / property (fast-check) / Tauri-parity / deployment.
Spike proofs 1–10 each carry observable success criteria; 10 hard failure
criteria trip = stop and redesign (06-spike/spike-overview.md §5–§6).

## 12. Deployment, observability, audit

Compose service behind nginx `/forge` (variable proxy_pass pattern); Postgres;
jam-sync Dockerfile conventions; fail-closed startup; runtime config
`forgeGatewayUrl` + `forgeServiceUserId`; D-PROV env absent from non-
reconciler processes (readiness-asserted); egress default-deny with allowlist.
Observability: delivery metrics (verify/dedup/queue/send latencies), binding
health badges, revocation-latency SLO (from spike measurement), sweep volumes
vs rate budgets. Audit: hash-chained `audit_event` for every governance
action + hash-chain for deliveries; SIEM forwarding per
`docs/audit-trail-architecture.md`; retention per stakeholder S3; gateway
delivery log is operational, NOT the compliance record (room events →
archival-bot are).

## 13. Roadmap, MVP, non-goals, estimates

`implementation-roadmap.md`. Phase 0 spike 2–4 wks → Phase 1 read-only pilot
4–8 wks → Phase 2a E2EE hardening 2–3 wks → Phase 2b membership sync 4–6 wks
(gated) → Phase 3 GitLab + actions 4–6 wks. 2–3 engineers, directional.
30/60/90 in the roadmap. MVP: GitHub + FakeProvider, sessions, linking,
binding, HMAC ingress, cards (E2EE fail-closed), panel-lite, demotion
latency, audit. Non-goals: Git CLI ops, tokens in room state, per-room URLs,
appservice ghosts, revoking manual/inherited/external access, IL-4 claims for
SaaS forges, BoardKit changes.

## 14. Top 10 risks (post-review ranking)

R1 SSRF via forge URLs · R2 confused deputy · R3 credential theft blast radius
· R4 revocation damage (fork deletion; scoped ban-immediate) · R5 E2EE trust-
point acceptance · R6 provenance gaps · R7 cross-room/multi-instance leakage
(Critical threats G3/T32 — controls: binding-row routing, instance-keyed
everything, registered-instance gate) · R8 IdP-synced team fights · **R9
PHASE-1 EXIT BLOCKER: Tauri packaged-build service-URL gap (W7)** · R10 bot
sync latency + sweep volumes (unmeasured).

## 15. Top 10 unknowns

U1 SaaS IL-4/FedRAMP status (S1) · U2 GHES field coverage · U3 GitLab
signing-token REST + created_by for JIT · U4 Forgejo retries + Bitbucket
surface · U5 KMS in enclave · U6 CI green re board-kit · U7 bot-SDK
maintenance trajectory · U8 repo-name sensitivity · U9 bot sync latency ·
U10 webhook payload sizes. (open-questions.md §2 has 12 + treatments.)

## 16. Stakeholder decisions required

S1 SaaS-forge acceptability · S2 revocation appetite (staged vs notify-only)
· S3 retention rulings · S4 E2EE trust-point acceptance · S5 sync enablement
(default off) · S6 FIPS path · S7 link-proof policy · S8 Azure scope.
Full option layouts: `open-questions.md` §1.

## 17. ADRs

`adrs.md`: ADR-1 identity proof · ADR-2 bot not appservice · ADR-3 fail-
closed E2EE · ADR-4 credential domains · ADR-5 grant ledger + staged
revocation · ADR-6 placement · ADR-7 hybrid presentation · ADR-8 ingress +
dedup · ADR-9 SSRF allowlist · ADR-10 provider order · ADR-11 build-not-buy ·
ADR-12 BoardKit separation.

## 18. Alternatives considered and why they lose (deliverable 5)

1. **Adopt Hookshot (self-hosted bridge):** loses on trust model (bridge holds
   room keys AND user OAuth tokens/PATs; Synapse-only experimental MSCs;
   Redis; no worker mode; config-actor permission model fails G2). Legitimate
   INTERIM pilot only. ADR-11.
2. **Matrix application service with ghost users:** loses — ambient
   impersonation collapses per-room containment; no required capability;
   harder audit. ADR-2.
3. **Provider-specific plaintext bot (no gateway):** loses — violates E2EE
   and credential posture; no authorization grading; unverifiable webhooks.
4. **Panel-only or messages-only UX:** loses to hybrid — management/failure
   surfacing needs a panel home; ambient awareness needs the timeline. ADR-7.

## 19. What would change the verdict

DO-NOT-BUILD if: per-room arbitrary forge URLs are required; membership sync
must ship without revocation fences; E2EE-room notifications are required
while the bot trust point is refused. Any of these invalidates the security
basis, not just the plan.

## 20. Campaign quality record

Wave gates: Wave 1 (6/6) · Wave 2 (8/8) · spike reviews (security: 6 findings
fixed, 2 blocking signed off; codebase-fit: 10 citation corrections, 0
fabricated, 0 invariant conflicts) · final adversarial review: ENDORSE-WITH-
AMENDMENTS, 9/9 amendments applied and confirmed. Cross-review: 18 findings
repaired same-session. Contradictions: 16 registered, 11 resolved, 5
bounded-open. Zero fabricated citations.
