# Confidence summary — forge integration campaign

How much trust to place in each campaign conclusion, and why. Levels:
**VERIFIED** (primary source or live code, accessed 2026-07-30, most
double-checked), **INFERRED** (sound reasoning over verified facts),
**RECOMMENDED** (engineering judgment — the campaign's advice, not a fact),
**UNKNOWN** (genuinely unresolved; listed in open-questions.md).

## VERIFIED (high confidence)

- Chat credential boundaries: web tokens heap-only; Tauri tokens Rust-only;
  SessionDTO token-free; jam-sync Bearer→whoami→discard; archival-bot sole
  CUI-at-rest surface. (Live code, multiple independent readers, spot-checked
  by orchestrator.)
- BoardKit/Excalidraw/Penpot status: jam engine = @chat/engine-jam inside Chat
  (Excalidraw 0.18.1 pin); board-kit = contracts+ceremonies+boards shell + fake
  engine; Penpot = docs-only + test gates. (Live code + manifests + git log.)
- GitHub App installation token with org "Members" (write) manages org team
  membership/invitations (double-verified: orchestrator + ProviderLead,
  GitHub permission reference). Exceptions: IdP-synced teams (403), enterprise
  teams (422 → enterprise endpoints), EMU constraints.
- No provider exposes full permission provenance first-class; GitLab
  `created_by` is the only integration-created-grant marker. (All-provider
  matrix research.)
- Provider endpoint/permission matrices incl. tier/version gates (per-provider
  files; spot-checked by orchestrator: GitHub teams, Bitbucket app-password
  removal 2026-07-28, webhook HMAC schemes).
- Matrix OpenID request_token (C-S v1.19) + federation userinfo (S-S v1.19)
  exist; matrix-js-sdk getOpenIdToken; matrix-sdk 0.17 (the pinned Tauri
  version) exposes Account::request_openid_token. (Spec + docs.rs.)
- E2EE bot viability: dedicated bot account on matrix-bot-sdk +
  matrix-sdk-crypto-nodejs works — proven by in-repo archival-bot plus
  upstream SDK source trace. matrix-bot-sdk does NOT reject plaintext sends
  into encrypted rooms; fail-closed must be gateway-enforced.
- GitHub webhook mechanics: HMAC-SHA256 (X-Hub-Signature-256), X-GitHub-
  Delivery GUIDs, 10s ACK limit, 3-day delivery window. (Current docs.)
- Azure DevOps service hooks are UNSIGNED (no verifiable authenticity).
- Bitbucket Cloud app passwords fully removed 2026-07-28; API tokens replace.
- Hookshot architecture (source-inspected @ b6d407b): OpenID exchange auth,
  room-state bindings, end-to-bridge E2EE (MSC3202/4203, Synapse-specific,
  Redis, no worker mode, destructive crypto reset).
- The 32-threat register with 9-field treatments and G1–G5 gate mitigations
  (cross-reviewed; spike design passed security + codebase-fit review with all
  blocking findings fixed and signed off).

## INFERRED (medium-high confidence)

- In-repo forge-gateway placement beats a sibling repo (evidence: board-kit
  sibling-path npm-ci debt; jam-sync precedent) — engineering judgment over
  verified debt facts.
- GitHub.com as first provider "by a wide margin" under the public-SaaS
  assumption (judgment over verified capability facts).
- Bearer-primary/OpenID-fallback identity proof ordering (judgment: in-repo
  precedent + both SDK surfaces verified; fallback kept because operator
  policies vary).
- Hybrid presentation (cards + panel) as best UX/architecture fit (judgment
  over verified Chat seams + survey patterns).
- Revocation-latency expectations ("seconds" for T2 invalidation) — INFERENCE
  until the spike measures bot sync latency under load.

## RECOMMENDED (decisions, not facts — see adrs.md)

- D1 identity proof (B+C+D primary, A fallback). D2 dedicated bot account,
  fail-closed tri-state map. D3 three-way credential split. D4 staged
  revocation (72h, ban-immediate, never-blind, integration-owned-only,
  circuit breaker, dry-run). D5 hybrid MVP presentation. D6 in-repo service
  with named extraction triggers. Deployment-admin instance allowlist (open
  mode config-gated opt-in). Read-only pilot first; Domain W + E2EE delivery
  as separately gated phase 2.

## UNKNOWN (carried to open-questions.md)

- IL-4/FedRAMP authorization status of every SaaS forge (stakeholder S1).
- GHES field coverage (access_source/inherited; fork-deletion doc vintage).
- GitLab webhook signing-token via REST; created_by for SAML/SCIM JIT.
- Forgejo webhook retry semantics; Bitbucket Cloud revoke endpoint + legacy
  1.0 membership API endgame; BB retry semantics (secondary only).
- KMS/secret-manager availability in the target enclave.
- CI-on-main green given board-kit sibling path (not locally verifiable).
- matrix-bot-sdk 0.8 / crypto-nodejs 0.4 maintenance trajectory.
- Bot sync-stream latency under load (spike measurement).
- Real webhook payload sizes at production scale (body-cap calibration).
- GitHub-for-Teams internals (closed source).

## Evidence hygiene notes

- Zero fabricated local citations (every spike citation re-verified against
  live code; 10 ±1–6-line drifts corrected; archaeologist's own Wave-1 notes
  corrected in 6 places).
- Secondary-evidence claims are explicitly listed per provider file and
  rolled up in 02-providers/source-ledger.md; none is load-bearing for a
  gate decision except where labeled (C13, C16 — both defaulted safe).
- Every contradiction is registered with disposition in
  evidence/contradictions.md (16 entries, 11 resolved, 5 bounded-open).
