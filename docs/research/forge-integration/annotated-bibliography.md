# Annotated bibliography — forge integration campaign

Primary sources cited across the findings, with what each one establishes and
how it was used. All accessed 2026-07-30 unless noted. The full machine-readable
ledger is `../evidence/evidence-ledger.csv` (E001–E026); per-provider source
ledgers with per-endpoint URLs are in `../02-providers/source-ledger.md` and the
per-provider files.

## Matrix protocol & SDKs (primary)

1. **Matrix Client-Server API v1.19 — OpenID section** —
   https://spec.matrix.org/latest/client-server-api/#openid
   Establishes `POST /_matrix/client/v3/user/{userId}/openid/request_token`
   (E004). Basis for the OpenID fallback identity path (ADR-1).
2. **Matrix Server-Server API v1.19 — OpenID** —
   https://spec.matrix.org/latest/server-server-api/#openid
   Establishes `GET /_matrix/federation/v1/openid/userinfo` (E007) — how the
   gateway verifies an OpenID token against the issuing homeserver.
3. **matrix-js-sdk MatrixClient typedoc — getOpenIdToken** —
   https://matrix-org.github.io/matrix-js-sdk/classes/matrix.MatrixClient.html#getopenidtoken
   Web client support for the OpenID path (E008).
4. **matrix-sdk 0.17.0 rustdoc — Account** —
   https://docs.rs/matrix-sdk/0.17.0/matrix_sdk/struct.Account.html
   `Account::request_openid_token()` exists at the exact version Chat's
   src-tauri pins (E014) — closes the Tauri-side OpenID question.
5. **matrix-rust-sdk Account docs (latest)** —
   https://matrix-org.github.io/matrix-rust-sdk/matrix_sdk/struct.Account.html
   Cross-check for E005 (latest docs) before 0.17 was pinned down.
6. **matrix-bot-sdk source — MatrixClient.ts** —
   https://github.com/turt2live/matrix-bot-sdk/blob/main/src/MatrixClient.ts
   Per-room encryption gate (`isRoomEncrypted`); does NOT reject plaintext
   sends into encrypted rooms (E011) — the reason fail-closed is a gateway
   requirement, not a library guarantee.
7. **matrix-bot-sdk encryption tutorial** —
   https://turt2live.github.io/matrix-bot-sdk/tutorial-encryption.html
   Crypto must be deliberately enabled (ICryptoStorageProvider); corroborates
   E011's setup semantics.

## GitHub (primary)

8. **Permissions required for GitHub Apps** —
   https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps
   Org permission "Members" (write) covers PUT/DELETE team memberships for
   BOTH user and installation tokens (E001) — the Wave-1 gate answer.
9. **REST API endpoints for team members** —
   https://docs.github.com/en/rest/teams/members
   Invitation side effects (non-org-member → email invitation, pending state);
   IdP team-sync blocks API writes (E002/E003); enterprise teams 422 at org
   level.
10. **Validating webhook deliveries** —
    https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
    HMAC-SHA256 `X-Hub-Signature-256`, constant-time compare, per-hook secret
    (E009). Basis of the ingress verification module.
11. **Handling webhook deliveries** —
    https://docs.github.com/en/webhooks/using-webhooks/handling-webhook-deliveries
    10-second ACK limit (E015) — drives the ACK-fast (<2s) ingress budget.
12. **Viewing webhook deliveries** —
    https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/viewing-webhook-deliveries
    Delivery records retained 3 days across repo/org/App hooks (E013) —
    resolves the 3d-vs-7d contradiction (C9); dedup retention sized from it.
13. **Removing outside collaborators / org members (via
    ../03-identity/revocation-policy.md citations)** — outside-collaborator
    removal hard-deletes private forks; member removal restorable ≤3 months
    (E026, C8). Drives the staged-revocation default.

## Other providers (primary — full per-endpoint ledgers in 02-providers/)

14. **GitLab docs (docs.gitlab.com)** — members/invitations APIs, `created_by`
    provenance field, `expires_at` on grants, group hooks (Premium+), Standard
    Webhooks HMAC GA 19.1, device flow GA 17.9. See
    `../02-providers/gitlab.md` for per-endpoint URLs.
15. **Forgejo docs + OpenAPI (codeberg.org/forgejo)** — webhook signing header
    family, Authorized Integrations (v16), scoped PATs (v15), admin token API
    (v16), run-cancel (v16). See `../02-providers/forgejo-gitea.md`.
16. **Gitea docs + OpenAPI (docs.gitea.io)** — webhook signing since 1.15,
    granular OAuth2 scopes (1.23), Actions rerun (1.25), self-revoke (1.27).
    Divergence matrix with Forgejo: `../02-providers/forgejo-gitea.md` D1–D9.
17. **Bitbucket Cloud changelog** —
    https://developer.atlassian.com/cloud/bitbucket/changelog/
    App passwords fully removed 2026-07-28; scoped API tokens with mandatory
    expiry replace them (E012).
18. **Bitbucket Cloud/DC + Azure DevOps REST docs** — webhook signing
    (2024-11-06 per-hook secret), permissions-config user-token-only surface,
    Azure service hooks UNSIGNED, no review objects. See
    `../02-providers/bitbucket-azure.md`.

## Existing integrations (primary source inspection + official docs)

19. **matrix-hookshot source @ b6d407b (github.com/matrix-org/matrix-hookshot)**
    — cloned to /tmp and inspected: OpenID exchange (`/v1/exchange_openid`),
    room-state repo bindings, HMAC-SHA256 GitHub webhook verification, GitLab
    static-token-only, end-to-bridge E2EE (MSC3202/4203) constraints.
    `../04-webhooks-ux/competitive/hookshot.md`. Basis of ADR-11 (build, not
    buy).
20. **GitHub for Slack / Teams official docs; Mattermost plugin source; Zulip
    integration docs; go-neb/maubot source; Forgejo docs (Matrix webhook)** —
    per-product files in `../04-webhooks-ux/competitive/`. Behavioral patterns
    (threading, aggregation, quiet defaults, permission checks, failed-
    delivery UX) harvested into the UX design.

## Local code (primary — the campaign's ground truth)

21. **Chat repo** — `packages/contracts/src/data-layer.ts` (MatrixDataLayer),
    `packages/contracts/src/dtos/auth.ts:33-41` (SessionDTO token-free),
    `jam-sync/src/mint.ts:69-203` + `ticket.ts` (Bearer→whoami→discard +
    ticket crypto), `acl-bridge/src/` (authorization + caching),
    `archival-bot/` (E2EE bot precedent), `src/components/rooms/RoomView.tsx`
    (surface seams), `src/lib/query.ts` (event router), `deploy/nginx.conf`
    (CSP + proxy pattern), `src-tauri/` (Rust credential boundary).
    Mapped with file:line citations in `../01-codebase/`.
22. **board-kit repo** — packages/contracts, ceremonies, boards (+ fake
    engine); docs/CONSUMING.md (sibling-path debt). Status verified in
    `../01-codebase/boardkit-status.md`.

## Secondary evidence (labeled, non-load-bearing)

23. Svix/Hookdeck webhook-retry writeups (Bitbucket retry semantics — C13,
    treated as UNKNOWN in design).
24. matrix-widget-api issues #10/#13 (widget OpenID is NOT the C-S flow —
    E010, terminology guard).
25. element-web #2277 (go-neb hosted deployment did not participate in E2EE
    rooms — C3).
26. Atlassian community deprecation notices (corroborate E012; primary is the
    changelog).
