# Implementation roadmap — forge-gateway

Directional estimates assume 2–3 engineers (1 backend-leaning, 1
frontend-leaning, part-time security review). Estimates are directional, not
commitments; every phase has explicit exit criteria. Gate items G1–G5 and the
red-team P0/P1 lists (`../05-security/verdict.md` §3) are the real schedule
drivers. Spike design: `../06-spike/`.

## Phases

### Phase 0 — Technical spike (2–4 weeks)

Build the Wave-3 spike: forge-gateway-spike service + FakeProvider + GitHub
adapter + dev-flagged standalone Development panel + E2EE bot, in Docker
compose against a dev Synapse.

- **Exit:** all 10 proofs green; 0 failure criteria tripped; bot sync latency
  - payload sizes + sweep read volumes MEASURED and recorded; FakeProvider
    pass first, live-GitHub (throwaway org) second.
- **Explicitly not production:** no D-PROV anywhere; dev KEK; reduced SSRF
  battery; standalone panel behind dev flag.
- **Build notes from review (must not be lost):** no-id dedup class requires
  normalize + binding resolution BEFORE the dedup insert; mirror repair
  requires the bot to hold state-write PL in bound rooms.

### Phase 1 — Read-only pilot (4–8 weeks after Phase 0)

Productionize into `forge-gateway/` on jam-sync conventions. Session exchange,
OAuth linking, binding with registered-instance gate + custodian proof, HMAC
ingress with dedup, timeline cards (E2EE fail-closed), Development panel-lite
in RoomView (third peer surface), audit ledger, hash-chained audit events,
deploy behind nginx `/forge`.

- **Exit:** red-team P0 items 1–8 closed (SSRF pipeline, credential store
  schema, D-READ/D-PROV compose split, binding data model + registered-instance
  check, per-provider HMAC module, audit schema, CR-I repairs carried
  unchanged, timer table verified); G1–G4 tests green; **Tauri packaged-build
  service-URL wiring solved (W7 — EXIT BLOCKER)**; deployment on non-CUI repos
  only pending stakeholder S1.
- **Contracts touched:** MatrixDataLayer +4 methods (all three layers +
  contract suite); MessageContentDTO card variant (web + Rust parity);
  RoomView surface; nginx; compose; runtime config.

### Phase 2a — E2EE delivery hardening (2–3 weeks, can overlap Phase 1 tail)

Bot key-recovery runbook + drill; honest presence; held-queue drain drills;
shields/verification UX decision; suspended-queue retention wiring (72h
default, AO-configurable).

- **Exit:** P1 items 9–11, 14–15 closed (event-driven invalidation shipped and
  tested; staged-revocation machinery in place for 2b; fail-closed bot with
  function-split identities; custodianship + card provenance + dedup
  instance_id + leave-on-unbind; log-hygiene battery).

### Phase 2b — Membership sync (4–6 weeks, separately gated)

Reconciler worker with D-PROV credentials; six-way provenance grant ledger;
staged revocation (72h default; ban-immediate scoped to restorable paths);
never-blind + max-delta circuit breaker + dry-run-first; per-deployment
feature flag, default off.

- **Exit:** G5 tests green; P1 items 12–13 closed; security-officer enablement
  audit (decision 5); revocation-latency SLO measured; notify-only mode
  available if stakeholder S2 selects it.

### Phase 3 — Second provider + user-attributed actions (4–6 weeks)

GitLab adapter (group access tokens, created_by cross-check, HMAC ≥19.1 with
legacy-token fallback flagged); action verbs (request review, rerun/cancel)
with capability-flag-driven UI, user-attributed execution, outcome
re-verification; confirmation UX for destructive verbs.

- **Exit:** adapter-neutrality proven by port (interface unchanged except
  adapter + registration); T29 controls live; contract tests per provider.

### Later (unscheduled)

Forgejo/Gitea adapters; Bitbucket (after its membership surface stabilizes);
Azure (only with stakeholder acceptance of unsigned-hook compensating
controls); per-user inbox (needs push substrate); work-item list panel views;
CI-as-reactions.

## 30/60/90-day plan (from green light)

- **Day 30:** Phase 0 spike green on FakeProvider; measurements recorded;
  live-GitHub pass scheduled; stakeholder queue (S1–S3 + 8 security-officer
  decisions) submitted with this packet.
- **Day 60:** Phase 1 core built (session, linking, binding, ingress, cards,
  panel-lite); G1/G2/G3 test batteries green in CI; W7 Tauri URL wiring
  landed; audit schema live.
- **Day 90:** Phase 1 exit (pilot deploy on non-CUI repos); Phase 2a complete
  or in final review; Phase 2b dry-run against a throwaway org if S2/S5
  decisions arrived.

## Backlog epics with acceptance criteria

1. **E1 Gateway skeleton** — service boots fail-closed; migrations run with
   advisory lock; health/readiness endpoints; D-PROV env absence asserted.
   AC: readiness fails when any required config is missing; D-PROV vars are
   unreadable by API/ingress/bot processes.
2. **E2 Session + identity proof** — ADR-1 flows both surfaces. AC: proof-1
   battery (no token in DTO/URL/storage/logs; TTL + device-identifier
   rejection cases).
3. **E3 OAuth linking lifecycle** — link/relink/revoke/unlink with audit. AC:
   state/PKCE single-use; link keyed (instance_id, numeric account_id);
   revoked provider grant surfaces as reauth-required, never as denial.
4. **E4 Binding + custodianship** — registered-instance gate; custodian proof;
   mirror state event + repair rule. AC: G2 gate test; hostile-writer battery;
   zero-custodian ⇒ suspended.
5. **E5 Webhook ingress + dedup** — per-provider HMAC; class-uniform dedup;
   ordered queues. AC: proof-5/7 batteries incl. SR-1 no-id class regression;
   uniform 401 (SR-4); streaming cap (SR-5).
6. **E6 E2EE bot delivery** — tri-state map; fail-closed send; held queue.
   AC: unknown-state fault injection yields zero plaintext; duplicate replay
   yields exactly one room event.
7. **E7 Frontend surfaces** — card variant + Development panel + query keys +
   Rust parity. AC: contract suite covers card DTO on all three layers;
   cards never group/continuation; links validate registered origins.
8. **E8 Reconciliation (phase 2b)** — provenance ledger; staged revocation;
   circuit breaker; dry-run. AC: G5 battery; never-blind proof (outage ⇒ no
   revocations); ban-scope rule (restorable-only immediate) enforced.
9. **E9 Audit + observability** — hash-chained audit; SIEM forwarding;
   delivery metrics. AC: audit rows for every governance action; retention
   sweep is audit-before-destruction; canary-token CI test.
10. **E10 Deployment** — nginx route; compose; Tauri URL wiring (W7). AC:
    packaged Tauri build reaches the gateway; CSP unchanged; egress log shows
    zero browser→forge traffic.

## Testing strategy (summary; full plan in `../06-spike/test-plan.md`)

Unit (denial-vs-failure taxonomy, dedup keys, provenance transitions) ·
contract suite extended (forge DTOs across Web/Tauri/InMemory) · fake provider
(hostile fixtures: poisoning, bombs, replays) · provider-live (throwaway org;
invitation/collaborator side-effect probes in a sandbox) · Matrix-live
(dev Synapse; room-upgrade, kick/ban matrices) · E2EE (two-client encrypted
verification; fail-closed fault injection) · replay/dedup (N≥3 replays ⇒ one
event) · concurrency (overlapping reconciles; demote-during-action) ·
property (fast-check over normalization/dedup/state-machine transitions,
matching repo conventions) · Tauri-parity (DTO parity gate; Rust-side session
exchange) · deployment (compose up from clean; readiness assertions; CSP
diff). CI gates join the existing `test:standalone` + coverage-floor +
knip + osv patterns.
