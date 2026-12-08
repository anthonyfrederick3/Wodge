# Open questions — forge integration campaign

Everything unresolved, classified. Nothing here blocks the read-only pilot
unless marked BLOCKING. Stakeholder decisions are engineering cannot make.

## 1. Stakeholder decisions required (program/security-officer)

| ID  | Question                                                                                                                  | Options laid out                                                                                                                                          | Default if unanswered                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| S1  | Is public-SaaS forge egress acceptable for CUI programs, or self-hosted-only?                                             | (a) SaaS for non-CUI repos only; (b) self-hosted forge in-boundary (GHES/GitLab SM); (c) GitLab Dedicated (managed single-tenant; IL-4 status UNVERIFIED) | Phase 0/1 restricted to NON-CUI repos                                   |
| S2  | Automatic revocation appetite                                                                                             | (a) staged 72h (engineering recommendation); (b) notify-only (report, never write); (c) immediate on all exits (NOT recommended — fork-deletion hazard)   | Staged, flag-gated, phase 2 only                                        |
| S3  | Retention rulings: grant ledger, delivery log, suspended-queue (design default 72h), whether delivery-log metadata is CUI | Per compliance-review §7.3                                                                                                                                | 72h suspended queue; rest pending                                       |
| S4  | Bot E2EE trust-point acceptance (end-to-bot; bot holds room keys)                                                         | (a) accept (same posture as archival-bot); (b) no forge notifications in E2EE rooms                                                                       | Pilot posts to E2EE rooms fail-closed; AO sign-off required for phase 2 |
| S5  | Membership-sync enablement on an IL-4 system                                                                              | per-deployment flag, default OFF                                                                                                                          | OFF                                                                     |
| S6  | FIPS path for gateway credential store + bot crypto store (N5-class residual)                                             | extend N5 acceptance / validated module / waiver                                                                                                          | residual recorded, not claimed                                          |
| S7  | Identity-link proof policy                                                                                                | OAuth-only proof vs IdP-corroborated attribute                                                                                                            | OAuth-only (per-user consent)                                           |
| S8  | Azure DevOps scope                                                                                                        | exclude (unsigned webhooks) vs untrusted-opt-in with compensating controls                                                                                | excluded                                                                |

## 2. Bounded technical unknowns (research-exhausted; engineering handles by design)

| ID  | Unknown                                                                                                        | Design treatment                                                                            |
| --- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| U1  | GHES 3.17–3.21 coverage of access_source/inherited/EMU fields; fork-deletion doc-vintage divergence            | feature-detect by version; conservative provenance default; treat fork deletion as possible |
| U2  | GitLab webhook signing token settable via REST; created_by for SAML/SCIM JIT memberships                       | ambiguous provenance ⇒ manual/never-revoke (safe direction)                                 |
| U3  | Forgejo webhook retry semantics; delivery guarantees                                                           | polling reconciliation; event-as-hint rendering                                             |
| U4  | Bitbucket Cloud: no OAuth revoke endpoint; legacy 1.0 membership API endgame; retry semantics (secondary only) | unlink = discard + ≤1h expiry; defer BB adapter                                             |
| U5  | KMS/secret-manager availability in target enclave                                                              | credential-domains surveys options; deployment decides                                      |
| U6  | CI-on-main green given board-kit sibling path                                                                  | verify before Phase 1 (affects placement hygiene, not design)                               |
| U7  | matrix-bot-sdk 0.8 / crypto-nodejs 0.4 maintenance trajectory                                                  | supply-chain watch (osv); pin + SBOM                                                        |
| U8  | Repo-name sensitivity classification                                                                           | numeric ids as keys; names as display metadata with retention rules                         |
| U9  | Bot sync-stream latency under load (T2 "seconds" claim)                                                        | Phase 0 MEASURES; revocation-latency SLO set from measurement                               |
| U10 | Real webhook payload sizes at scale                                                                            | Phase 0 measures; body caps calibrated                                                      |
| U11 | GitHub-for-Teams internals (closed source)                                                                     | excluded from competitive evidence                                                          |
| U12 | Element Extensions Store catalog state                                                                         | cosmetic; no dependency                                                                     |

## 3. Doc-ambiguity flags (primary sources disagree internally)

- GitHub team-membership endpoint prose ("org owner or team maintainer") vs
  permission tables (IAT allowed): resolved in favor of tables (E001) but
  flagged — GitHub's prose lags its permission reference. Watch for behavior
  changes on GHES.
- GitHub org-member removal fork semantics differ by doc vintage (C8):
  outside-collaborator removal hard-deletes private forks TODAY; member
  removal is restorable ≤3 months on current docs. Reconciliation treats all
  direct outside-collaborator grants as destruction-risk.

## 4. Resolved during the campaign (audit trail)

Q1 (GitHub IAT team management — YES, E001) · Q2 (matrix-sdk 0.17 OpenID —
YES, E014) · Q3 (permission provenance — none first-class; GitLab closest) ·
Q8 (GitHub delivery window — 3 days, E013) · W4 (bot-sdk plaintext behavior —
E011) · W8 (bot-sdk storage never persists access token) · CR-I-1/CR-I-2,
CR-X-1/CR-X-2 (cross-review repairs) · SR-1..SR-6 (spike review fixes, signed
off) · C1/C2/C6/C7/C9/C10/C11/C12/C14 (contradictions register).
