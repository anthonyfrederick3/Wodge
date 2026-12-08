# Executive brief — Git forge integration for Chat

**Verdict: BUILD, WITH CONDITIONS.** The feature is feasible end to end. Ship a
read-only pilot first (repo notifications + timeline cards + a Development
panel in the room); gate membership synchronization and E2EE-room delivery as
separately-approved phase-2 features. Full packet: `final-decision-packet.md`.

## What was investigated

Eight forge providers (GitHub.com/GHES, GitLab.com/Self-Managed/Dedicated,
Forgejo, Gitea, Bitbucket Cloud/DC, Azure DevOps), both local codebases
(Chat + board-kit) with file:line-verified architecture, nine competing
integrations (Hookshot source-inspected), the Matrix spec and both Matrix
SDKs, a 32-threat red-team model, and a fully reviewed technical spike design.
~45 findings documents under `research-prompts/findings/`.

## The recommendation in eight lines

1. **Architecture:** new in-repo `forge-gateway/` service (jam-sync
   conventions) + gateway API + webhook ingress worker + E2EE Matrix bot +
   Postgres; phase 2 adds a reconciler worker. Frontend gets a third room
   surface ("Development") + timeline cards. No production code changes yet.
2. **Identity:** user proves Matrix identity via one-time Bearer→whoami→
   discard (the existing jam-sync pattern) → ≤15-min gateway session; OpenID
   fallback verified on both SDKs (including the pinned matrix-sdk 0.17).
   Forge identity: per-user OAuth keyed on numeric provider account IDs —
   never emails/usernames.
3. **Bot:** dedicated Matrix bot account on the archival-bot stack (proven
   in-repo); fail-closed into E2EE rooms — unknown encryption state means
   hold, never plaintext. The bot is a declared plaintext trust point.
4. **Credentials:** three separated blast-radius domains (read-only /
   provisioning / per-user); GitHub App keys in KMS/HSM; provisioning
   credentials exist only in the phase-2 reconciler.
5. **Membership sync (phase 2):** gateway-owned grant ledger with six-way
   provenance; only integration-owned grants revocable; staged 72h revocation
   (immediate on ban only where restorable — GitHub outside-collaborator
   removal hard-deletes private forks); never blind; circuit breaker.
6. **First provider:** GitHub (only true app/installation model; verified
   that an installation token can manage org team membership). GitLab second.
   Bitbucket/Azure deferred (deprecation flight; unsigned webhooks).
7. **Placement:** Chat repo now; extract only on named triggers (release
   cadence, second consumer, CI cost, ATO boundary). BoardKit stays
   untouched.
8. **Build, don't buy:** Hookshot's end-to-bridge model is a plaintext trust
   point holding room keys AND user tokens — unacceptable as the long-term
   IL-4 posture; acceptable only as an interim pilot.

## Highest-risk unknowns

IL-4/FedRAMP status of all SaaS forges (unverified — stakeholder call);
Tauri packaged builds cannot reach ANY service today (W7 — Phase-1 exit
blocker); bot sync latency vs revocation-latency SLO (spike must measure);
GitHub IdP-synced teams are API-invisible until a 403.

## The next decision

Green-light Phase 0 (the designed technical spike, 2–4 weeks, non-CUI repos)
and route the 8 stakeholder questions (`open-questions.md` §1) — above all
S1 (SaaS-forge acceptability) and S2 (revocation appetite).
