# Architecture Decision Records — forge integration

Each ADR: context, decision, alternatives considered, consequences, evidence.
Status: all PROPOSED (pending stakeholder sign-off where flagged). Full
reasoning lives in the cited findings files.

## ADR-1: Matrix identity proof — Bearer→whoami→discard + short-lived session

- **Context:** the gateway must authenticate the calling Matrix user without
  violating Chat's credential posture (web heap-only, Tauri Rust-only,
  SessionDTO token-free).
- **Decision:** PRIMARY: client sends its Matrix access token once as a Bearer
  header to same-origin `POST /forge/session`; gateway calls whoami, discards
  the token immediately (jam-sync `mint.ts:162-164` pattern), and issues a
  ≤15-min HMAC session (device-identifier-bound — log-scrape replay defense,
  not device proof; audience-bound). FALLBACK: Matrix OpenID request_token +
  federation userinfo behind a config flag.
- **Alternatives:** OpenID-primary (rejected as primary: no in-repo precedent,
  adds SSRF-guarded homeserver lookup; kept as fallback — SDK support verified
  on both surfaces); long-lived gateway sessions (rejected: theft window);
  appservice tokens (see ADR-2).
- **Consequences:** zero new trust regimes; both client surfaces already
  implement the hard part; session theft replay bounded to ≤15 min.
- **Evidence:** `../03-identity/matrix-identity-options.md`; ledger
  E004/E005/E007/E008/E014.

## ADR-2: Gateway room identity — ordinary service-account bot; no appservice

- **Context:** the gateway needs a Matrix identity to read room state and post
  notifications, including in E2EE rooms.
- **Decision:** ordinary bot account per deployment (jam-sync/archival-bot
  precedent), with function-split identities as the fleet grows. Application
  services and Synapse modules REJECTED for v1.
- **Alternatives:** appservice end-to-bridge (MSC3202/4203 — rejected: no
  confidentiality gain over bot model, Synapse-specific experimental MSCs,
  Redis mandatory, no worker mode, destructive crypto reset, ambient
  impersonation collapses per-room containment); Synapse modules (rejected:
  in-process coupling, Synapse-only).
- **Consequences:** per-room containment (compromised gateway gains nothing in
  rooms it was never invited to); ghost-user attribution forgone (cards carry
  attribution instead). Bot is a declared plaintext trust point for E2EE rooms
  — stated plainly for the AO.
- **Evidence:** `../04-webhooks-ux/e2ee-bot-design.md` §8;
  `../03-identity/matrix-identity-options.md` options D–F.

## ADR-3: E2EE delivery — dedicated bot with fail-closed tri-state encryption map

- **Context:** Matrix encryption is per-room; matrix-bot-sdk does NOT reject
  plaintext sends into encrypted rooms (E011); the SDK has a real fail-open
  edge (`RoomTracker.ts:65-74`).
- **Decision:** dedicated bot account (matrix-bot-sdk +
  matrix-sdk-crypto-nodejs — the archival-bot stack, in-repo and working);
  gateway-authoritative encryption map with encrypted/unencrypted/unknown
  states; unknown ⇒ hold, never send; no plaintext fallback, not even
  content-free error notices; held queue 72h (AO-configurable) with
  custodian-gated drain.
- **Alternatives:** appservice end-to-bridge (ADR-2); unencrypted posting
  (rejected: posture violation); no forge notifications in E2EE rooms
  (rejected as engineering default — it is a scope decision for stakeholders).
- **Consequences:** honest presence requirement; bot key-recovery runbook is a
  phase-2 gate (security-officer decision 6); crypto store treated as
  Secret-tier (0700 dir, FDE, N5-class residual recorded).
- **Evidence:** `../04-webhooks-ux/e2ee-bot-design.md`; ledger E011.

## ADR-4: Credentials — three blast-radius domains, KMS-held app keys

- **Context:** the gateway holds read-only provider credentials, provisioning
  credentials (org-admin-equivalent), per-user OAuth tokens, and GitHub App
  private keys.
- **Decision:** unconditional split: D-READ / D-PROV / per-user domains with
  separate apps (two GitHub Apps), separate storage, rotation, audit, and
  process boundaries; D-PROV present only in the reconciler worker (phase 2;
  absence from other processes readiness-asserted); GitHub App private keys
  KMS/HSM-held with audit-per-mint; IATs memory-only; envelope encryption at
  rest.
- **Alternatives:** single app with broad permissions (rejected: one theft
  yields read+write blast radius); user-PAT-based sync (rejected: user-bound,
  unauditable, breaks on offboarding).
- **Consequences:** two GitHub Apps to register and govern; KMS availability
  in the enclave is a deployment unknown (U5).
- **Evidence:** `../05-security/credential-domains.md`;
  `../03-identity/credential-domains.md` (independent convergence).

## ADR-5: Membership sync — gateway grant ledger, six-way provenance, staged revocation

- **Context:** no provider attributes grants to this integration (GitLab
  `created_by` is the sole marker); provenance reconstruction is lossy;
  revocation can destroy data (GitHub outside-collaborator fork deletion).
- **Decision:** gateway-owned grant ledger as system of record; six-way
  provenance (desired/observed/pending/inherited/manual/integration-owned +
  externally-managed); ONLY integration-owned grants revocable; staged 72h
  revocation default with cancel-on-rejoin; immediate on ban ONLY for
  restorable team/group-mediated grants — outside-collaborator direct grants
  stay staged even on ban; never revoke blind; max-delta circuit breaker;
  dry-run first; provider outage ⇒ no revocations.
- **Alternatives:** immediate revocation on all exits (rejected: fork-deletion
  and PR-disruption side effects; demotion-race amplification); notify-only
  (carried as the explicit stakeholder alternative S2 — not chosen as the
  engineering default because it leaves access hygiene unenforced, but it is
  the correct fallback for risk-averse programs).
- **Consequences:** sync is a phase-2 feature behind a per-deployment flag
  (default off); externally-managed (IdP/SCIM) structures are observe-and-
  report only.
- **Evidence:** `../03-identity/revocation-policy.md`,
  `reconciliation-algorithm.md`; `../02-providers/membership-models.md`.

## ADR-6: Placement — in-repo `forge-gateway/` service; named extraction triggers

- **Context:** master brief prefers in-repo unless a separate repo is
  materially better; board-kit's sibling-path debt is live evidence of
  extraction costs (`file:../board-kit/*` fails `npm ci`; no CI provisioning).
- **Decision:** build as `forge-gateway/` inside the Chat repo on jam-sync
  standalone-service conventions (Postgres, transactional migrations,
  Dockerfile, fail-closed startup, `test:standalone` inclusion). Extract to a
  separate repo only when a trigger fires: (a) independent release cadence
  demanded; (b) a second consumer product appears; (c) gateway CI matrix
  measurably slows Chat gates; (d) the ATO/org boundary requires separate
  ownership. Extraction ships CI provisioning on day one.
- **Alternatives:** separate repo now (rejected: repeats board-kit's debt
  pattern with zero current benefit); inside the web bundle (rejected:
  credential posture); inside jam-sync (rejected: different trust domain and
  lifecycle).
- **Evidence:** `../01-codebase/insertion-plan.md`, `boardkit-status.md`;
  `../05-security/verdict.md` §1.

## ADR-7: Presentation — hybrid timeline cards + Development panel

- **Context:** five presentation options analyzed against actual Chat seams
  (RoomView tabs, timeline DTOs, query router, CSP).
- **Decision:** hybrid. Timeline cards: `m.room.message` with custom msgtype
  (`us.teambespin.chat.forge.card`), structured no-HTML content, mandatory
  plaintext body fallback, edit-in-place updates, thread-per-work-item roots,
  2s aggregation, quiet-by-default taxonomy. Development panel: third RoomView
  peer surface (bindings, health, failures; link dialog). MVP cut: cards +
  panel-lite + link dialog. Deferred: work-item lists, write actions,
  CI-as-reactions, thread UI, per-user inbox.
- **Alternatives:** plain bot messages (adopted as the fallback layer only);
  panel-only (no ambient awareness); cards-only (no home for binding
  management/failure surfacing); per-user inbox (rejected: no push substrate,
  room-centric architecture).
- **Consequences:** m.thread replies are invisible in Chat today
  (`WebDataLayer.ts:1927` reads live timeline) — all user-visible state lives
  on the edited root card; provider avatars excluded (CSP `img-src`).
- **Evidence:** `../04-webhooks-ux/presentation-options.md`,
  `dto-and-events.md`, `event-normalization.md`.

## ADR-8: Webhook ingress — per-provider HMAC, class-uniform dedup, Azure default-refuse

- **Context:** delivery is at-least-once, duplicated, reorderable, delayed;
  Azure DevOps hooks are unsigned; no-id provider classes broke naive dedup
  (SR-1).
- **Decision:** raw-body HMAC verification before parse/log/queue; per-hook
  secrets; reject-empty + reject-sha1-downgrade; dedup
  `UNIQUE(provider, instance_id, delivery_id)` with the no-id class storing a
  binding-scoped content hash AS delivery_id (normalize + binding resolution
  BEFORE insert); ACK-fast (<2s vs 10s provider limit); per-room ordered
  queues; event-as-hint rendering (read-after-event kills ordering hazards);
  polling reconciliation for single-attempt providers; Azure hooks refused by
  default (config-gated opt-in fronted by shared-secret header + IP allowlist,
  treated as untrusted, notifications-only).
- **Evidence:** `../04-webhooks-ux/event-normalization.md`;
  `../06-spike/` (SR-1/SR-2/SR-4/SR-5); `../05-security/spike-review.md`.

## ADR-9: SSRF governance — deployment-admin instance allowlist

- **Context:** arbitrary self-hosted forge URLs are SSRF and credential-
  exfiltration inputs.
- **Decision:** deployment-admin-managed instance registry (model A); bindings
  honor only registered instances at materialization (CR-W-7 — without it the
  room-writable binding state key is an SSRF back door); full validation
  pipeline with pin-and-connect and credential origin-scoping; network egress
  default-deny backstop. Open registration is a config-gated operator opt-in
  only, never per-room.
- **Alternatives:** per-room URLs (rejected — flips the verdict to
  DO-NOT-BUILD); DNS-only validation (rejected: rebinding).
- **Evidence:** `../05-security/ssrf-and-url-governance.md`; threat-model
  G1/T8/T9.

## ADR-10: First provider — GitHub; provider order

- **Decision:** GitHub.com first (public SaaS); GitHub GHEC/GHES same adapter;
  Forgejo v15/v16 for self-hosted OSS; GHES-or-GitLab-SM in-boundary for
  IL-4/CUI (incumbent-decided; GitLab Dedicated if managed single-tenant is
  mandatory). GitLab second adapter. Bitbucket and Azure DevOps deferred
  (BB: membership surface in deprecation flight + no PKCE + no revoke
  endpoint; Azure: unsigned webhooks + structural mismatch).
- **Evidence:** `../02-providers/first-provider.md`, provider-matrix.md;
  Wave-1 gate answer (GitHub IAT + Members:write manages teams — E001).

## ADR-11: Build, don't buy

- **Context:** Hookshot and other bridges exist.
- **Decision:** build the gateway; do not adopt Hookshot. Self-hosted Hookshot
  remains a legitimate INTERIM pilot option where end-to-bridge trust is
  acceptable.
- **Rationale:** Hookshot's bridge is a plaintext trust point holding room
  keys AND user OAuth tokens/PATs; requires Synapse-specific experimental
  MSCs; Redis mandatory; no worker mode; its permission model (config actor
  grants) does not meet G2 caller-authority grading; IL-4 audit story is
  weaker than the in-repo pattern it would displace.
- **Evidence:** `../04-webhooks-ux/competitive/survey-summary.md`,
  `hookshot.md` (source-inspected).

## ADR-12: BoardKit separation

- **Decision:** forge-gateway remains separate from BoardKit — no shared
  packages, no sibling-path dependency. The board system's consumption pattern
  (state events + service account + tickets) is a _precedent to copy_, not
  code to share, until board-kit's own packaging debt is resolved.
- **Evidence:** `../01-codebase/boardkit-status.md`, `dependency-graph.md`;
  board-kit `docs/CONSUMING.md` debt note.
