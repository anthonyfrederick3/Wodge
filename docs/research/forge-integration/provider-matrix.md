# Provider capability & permission matrix (synthesis view)

Full detail lives in `../02-providers/` (per-provider endpoint matrices with
HTTP method+path, token type, permission/scope, installation-vs-user support,
rate limits, side effects, idempotency, error codes, tier gates, doc URLs).
This file is the decision-relevant condensation. Version snapshot (verified
2026-07-30): GitHub.com rolling; GHES 3.17–3.21; GitLab 19.2.1; Forgejo v16.0
(LTS 15.0.x); Gitea 1.27.1; Bitbucket Cloud rolling / DC 10.2–10.4; Azure
DevOps Services 7.1 / Server 2022.2.

## 1. Decisive capabilities for this integration

| Capability                              | GitHub.com/GHEC                   | GHES                | GitLab.com                              | GitLab SM   | Forgejo                                            | Gitea        | BB Cloud                      | BB DC              | Azure            |
| --------------------------------------- | --------------------------------- | ------------------- | --------------------------------------- | ----------- | -------------------------------------------------- | ------------ | ----------------------------- | ------------------ | ---------------- |
| App/installation machine identity       | ✅ only true model                | ✅                  | ⭕                                      | ⭕          | 🟡 Authorized Integrations v16 (JWT, not installs) | ⭕           | 🟡 Connect (workspace)        | ⭕                 | ⭕               |
| Webhook HMAC signing                    | ✅ always                         | ✅                  | ✅ GA 19.1 (legacy static token older)  | ✅ ≥19.0    | ✅                                                 | ✅ ≥1.15     | ✅ ≥2024-11-06                | ✅ per-hook secret | ⭕ **UNSIGNED**  |
| Webhook delivery IDs                    | ✅ GUID                           | ✅                  | ✅ (19.0+/17.4+ legacy UUID)            | ✅          | ✅                                                 | ✅           | ✅                            | 🟡 partial         | ⭕               |
| Org/team membership writes by app token | ✅ IAT + Members:write            | ✅                  | ✅ group access token                   | ✅          | 🟡 team-mediated only                              | 🟡 same      | 🟡 user-token only/legacy 1.0 | ✅ admin           | ✅ Entra         |
| Grant expiry (`expires_at`)             | ⭕                                | ⭕                  | ✅ unique                               | ✅          | ⭕                                                 | ⭕           | ⭕                            | ⭕                 | ⭕               |
| Permission provenance                   | 🟡 4-endpoint reconstruction      | 🟡                  | 🟡 direct-vs-effective + **created_by** | 🟡          | 🟡 reconstruct                                     | 🟡           | 🟡 enumerable                 | 🟡                 | 🟡 opaque        |
| Checks (rich CI annotations)            | ✅ Check Runs                     | ✅                  | 🟡 💰 Ultimate ext. status checks       | 🟡 💰       | ⭕                                                 | ⭕           | 🟡 Code Insights              | ⭕                 | 🟡 policies      |
| Pipeline rerun / cancel                 | ✅ / ✅                           | ✅                  | ✅ / ✅                                 | ✅          | ⭕ / ✅ v16                                        | ✅ 1.25 / ⭕ | ⭕ API / ✅ stop              | ⭕ / ⭕            | 🟡 / ✅          |
| Device flow                             | ✅                                | ✅                  | ✅ ≥17.9                                | ✅ ≥17.9    | ⭕                                                 | ⭕           | ⭕                            | ⭕                 | 🟡               |
| Audit API                               | 💰 GHEC                           | 🟡 PAT-classic only | 💰 Premium+                             | 💰 Premium+ | ⭕                                                 | ⭕           | 💰 Guard                      | 💰 DC license      | 🟡 Services only |
| Invitations API                         | ✅ (caps 50–500/24h)              | ✅                  | ✅                                      | ✅          | 🟡 UI-only v16                                     | ⭕           | 🟡 legacy 1.0                 | ⭕                 | 🟡               |
| IdP-synced structures                   | 💰 GHEC team sync (API-immutable) | 🟡 SAML/SCIM        | 💰 Premium+                             | 💰 Premium+ | ⭕                                                 | ⭕ OSS       | 💰 Guard                      | 🟡                 | ✅ Entra         |

Legend: ✅ full · 🟡 partial/shaped · ⭕ absent (verified) · 💰 tier-gated.

## 2. What the gateway MUST NOT normalize (pretend-support list)

App installations (GitHub only); device flow (GitHub + GitLab≥17.9); grant
expiry (GitLab only); Checks API (GitHub only); symmetric pipeline rerun+cancel
(every provider has a different verb set); deployments (absent Forgejo/Gitea/
BB DC); audit API (tier-gated or absent everywhere except as listed);
API-driven invitations (GitHub/GitLab only); SCIM/SAML management via forge
API (tier-gated, externally-managed); webhook authenticity on Azure (absent);
first-class permission provenance (absent everywhere — GitLab closest).

Adapter capability flags proposed: `app_installations, device_flow, pkce,
machine_accounts, grant_expiry, checks_api, pipeline_rerun, pipeline_cancel,
deployments, webhook_signing, webhook_delivery_ids, invitations_api,
access_expiration_grants, audit_api, provenance, subgroups_or_nested_teams`
— verbatim in `../02-providers/provider-matrix.md` §2.3.

## 3. First-provider decision (per deployment assumption)

| Assumption        | First                                                                                                      | Runner-up              | Key accepted risk                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------- |
| Public SaaS       | **GitHub.com**                                                                                             | GitLab.com             | org-wide Members write blast radius; no audit on Free/Team |
| GitHub Enterprise | **GitHub (GHEC/GHES, same adapter)**                                                                       | —                      | GHES: PAT-classic audit; rate limits off by default        |
| Self-hosted OSS   | **Forgejo v15/v16**                                                                                        | Gitea 1.27 / GitLab SM | no app model; governance carried by gateway ledger         |
| Managed IL-4/CUI  | **GHES or GitLab SM in-boundary** (incumbent-decided); GitLab Dedicated if managed+single-tenant mandatory | —                      | SaaS authorization status UNVERIFIED (S1)                  |

Rationale per assumption with full citations: `../02-providers/first-provider.md`.

## 4. Provider-specific hazards (top per provider)

- **GitHub:** org-wide "Members" write scope; IdP-synced teams 403 with no
  detection field; outside-collaborator removal hard-deletes private forks;
  invitation email caps; opaque secondary rate limits.
- **GitLab:** group webhooks Premium+; provenance collapses in /members/all;
  cancel returns 200 regardless of state (outcome re-read required); Free tier
  removes group hooks/audit/service accounts.
- **Forgejo/Gitea:** no server rate limiting (client self-throttles); PATs
  never expire (Forgejo); webhook event sets diverge between the forks; v16 is
  non-LTS (EOL 2026-10-29) — pin LTS 15.0.x or accept upgrade cadence.
- **Bitbucket:** app passwords REMOVED 2026-07-28; membership surface is
  legacy 1.0 in deprecation flight; no PKCE; no documented OAuth revocation
  endpoint; rename rewrites slug and breaks URLs.
- **Azure DevOps:** unsigned webhooks (untrusted input even with compensating
  controls); no app model; no review objects; Services-only audit/Entra.

Full hazard register: `../02-providers/hazards.md`.
