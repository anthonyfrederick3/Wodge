# Recommended architecture — forge-gateway for Chat

Basis: `../01-codebase/insertion-plan.md` (placement, seams, invariants),
`../03-identity/` (identity/membership), `../04-webhooks-ux/` (delivery/UX),
`../05-security/` (controls), `../06-spike/` (contracts, reviewed + signed off).
Placement decision: ADR-6 in adrs.md.

## 1. System diagram

```mermaid
flowchart LR
  subgraph Client[Chat client — web PWA / Tauri]
    UI[React UI<br/>Development panel + timeline cards]
    DL[MatrixDataLayer<br/>+4 link-state methods]
    FC[ForgeClient<br/>gateway wire DTOs only]
    UI --> DL
    UI --> FC
  end

  subgraph Edge[Same-origin edge]
    NGX[nginx<br/>/forge route, CSP unchanged]
  end

  subgraph GW[forge-gateway — new in-repo service]
    API[Gateway API<br/>session exchange · OAuth · bindings · panel reads]
    ING[Ingress worker<br/>webhook verify → dedup → normalize → queue]
    BOT[Matrix bot<br/>E2EE delivery, fail-closed]
    REC[Reconciler worker — PHASE 2<br/>membership sync, D-PROV only]
    DB[(Postgres<br/>bindings · links · grant ledger ·<br/>deliveries · queues · hash-chained audit)]
  end

  HS[(Matrix homeserver<br/>Synapse)]
  subgraph Forges[Registered forge instances — deployment-admin allowlist]
    GH[github.com / GHES]
    GL[GitLab — phase 3]
    FJ[Forgejo — later]
  end

  DL -->|Matrix C-S| HS
  FC -->|same-origin /forge| NGX
  NGX --> API
  NGX --> ING
  API --> DB
  ING --> DB
  BOT --> DB
  REC --> DB
  API -->|whoami discard| HS
  BOT -->|C-S + Megolm keys| HS
  API -->|D-READ reads| GH
  REC -->|D-PROV writes — phase 2| GH
  GH -->|signed webhooks| ING
  GL --> ING
  FJ --> ING
```

## 2. Trust-boundary diagram

```mermaid
flowchart TB
  subgraph TB1[Boundary 1 — user device]
    BR[Browser: heap-only tokens<br/>no persistence]
    TA[Tauri: tokens in Rust only<br/>webview holds none]
  end
  subgraph TB2[Boundary 2 — deployment edge]
    NG[nginx same-origin<br/>no CORS surface]
  end
  subgraph TB3[Boundary 3 — gateway trust domain NEW]
    AP[API: session proof grading]
    IG[Ingress: internet-facing NEW]
    BT[Bot: holds room Megolm keys<br/>plaintext trust point — declared]
    RC[Reconciler: D-PROV<br/>org-admin-equivalent — phase 2]
    PG[(Postgres: envelope-encrypted credentials<br/>grant ledger · audit)]
  end
  subgraph TB4[Boundary 4 — external]
    H[Homeserver: whoami + room state authority]
    P[Forge APIs: credential-scoped reads/writes]
    W[Webhook senders: untrusted until HMAC-verified]
  end
  TB1 --> TB2 --> TB3
  TB3 --> TB4
```

Key boundary rules (verified in `../01-codebase/architecture-map.md` §15 +
`../05-security/credential-domains.md`): user Matrix tokens cross device→edge
only as one-time Bearer to `/forge/session` (web) or Rust-side exchange
(Tauri); provider credentials NEVER reach the client; D-PROV env vars are
absent from API/ingress/bot processes (absence proven by readiness assertion);
webhook payloads are untrusted input until per-provider HMAC verification
succeeds (raw body, before parse/log/queue).

## 3. Identity sequence — session exchange + linking

```mermaid
sequenceDiagram
  participant U as Chat client
  participant G as forge-gateway API
  participant H as Homeserver
  participant P as Forge (GitHub)

  U->>G: POST /forge/session (Authorization: Bearer matrix-token)
  G->>H: GET /_matrix/client/v3/account/whoami
  H-->>G: {user_id, device_id}
  Note over G: token DISCARDED (never referenced again)
  G-->>U: ≤15-min HMAC session {sub, device-identifier, aud, exp, jti}
  U->>G: POST /forge/links/github/start (session)
  G-->>U: authorizeUrl (MXID-bound single-use state, PKCE S256)
  U->>P: OAuth authorize (user consent)
  P-->>G: callback (code, state)
  G->>P: token exchange
  Note over G: link stored keyed (instance_id, numeric account_id)<br/>NEVER username/email/localpart
  G-->>U: link established (audit row)
```

Fallback path (config-flagged): client calls `POST
/_matrix/client/v3/user/{userId}/openid/request_token` on its homeserver;
gateway verifies via `GET /_matrix/federation/v1/openid/userinfo`; same
session format issued. Verified supported in matrix-js-sdk
(`getOpenIdToken`) and matrix-sdk 0.17 (`Account::request_openid_token` —
the pinned Tauri version).

## 4. Binding + delivery sequence

```mermaid
sequenceDiagram
  participant M as Room manager (custodian)
  participant G as Gateway API
  participant B as Matrix bot
  participant P as Forge
  participant R as Room

  M->>G: bind(room, instance, repo) [session]
  G->>G: registered-instance gate (allowlist)
  G->>B: force-fresh membership+PL read (T1)
  G->>P: custodian's UAT: GET /repos/{o}/{r} → permissions.admin
  G->>P: create webhook (per-binding secret)
  G->>G: binding row materializes (audit)
  G->>R: mirror state event us.teambespin.chat.forge.link
  P-->>G: webhook delivery (X-Hub-Signature-256)
  G->>G: raw-body HMAC → dedup UNIQUE(provider,instance,delivery_id) → normalize → queue
  G->>G: route by binding row (instance_id, repo numeric id, room_id)
  G->>B: deliver (tri-state encryption map: unknown ⇒ HOLD)
  B->>R: m.room.encrypted card event (content-addressed txnID)
```

## 5. Membership reconciliation (phase 2, D-PROV)

State machine in full: `../03-identity/reconciliation-state-machine.md`;
algorithm + pseudocode: `../03-identity/reconciliation-algorithm.md`.
Essentials:

- **System of record:** gateway grant ledger. Six-way provenance —
  desired / observed / pending / inherited / manual / integration-owned
  (+ externally-managed for IdP/SCIM-controlled grants, read-only).
  ONLY integration-owned grants are revocable.
- **Triggers are hints:** desired state is always re-derived from current
  room state (invite/join/leave/kick/ban/unban, room upgrade, binding
  enable/disable, link/unlink, forge invitation states).
- **Fencing:** idempotency keys + binding-generation + subject-version;
  concurrent reconciles serialize; stale generations cannot commit.
- **Revocation:** staged 72h default (notification + cancel-on-rejoin);
  immediate on ban ONLY for restorable team/group-mediated grants;
  outside-collaborator direct grants staged even on ban (fork-deletion
  hazard); never blind (fresh provider evidence required); max-delta
  circuit breaker; dry-run first. Provider outage ⇒ no revocations.
- **Failure handling:** retry with backoff; dead-letter state; manual
  repair controls; failure NEVER presented as denial.

## 6. Room authorization model (three tiers + fast path)

| Tier                           | Use                                                                                                                                       | Freshness          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| T1 mutating governance actions | force-fresh membership + PL read at write time (zero cache)                                                                               | read-at-write      |
| T2 reconciler                  | event-driven invalidation (acl-bridge `invalidate`/`invalidateUser` — shipped, tested gate item; caller-less today) + 6h full-sweep floor | seconds (measured) |
| T3 panel/status reads          | 60s generation-guarded cache                                                                                                              | ≤60s               |
| Custodian fast path            | per-delivery custodian-access check, 60s generation-guarded cache, fail-closed                                                            | ≤60s               |

## 7. Data authority split

| Data                               | Authoritative home                                                  | Mirror/cache                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Room↔repo bindings                 | gateway `bindings` table                                            | room state event (bot-repaired mirror; out-of-band edits rewritten within one sync cycle, editor audited) |
| Identity links                     | gateway `identity_links` ((instance_id, numeric account_id) ↔ MXID) | —                                                                                                         |
| Grant provenance                   | gateway grant ledger                                                | provider APIs (observed state; GitLab `created_by` sole cross-check)                                      |
| Room membership/PL                 | homeserver                                                          | acl-bridge caches (generation-guarded)                                                                    |
| Delivery records                   | gateway `deliveries` (dedup + queue)                                | provider delivery APIs (GitHub 3-day window)                                                              |
| Compliance record of notifications | room events → archival-bot                                          | gateway delivery log (operational, NOT compliance)                                                        |

## 8. What changes in Chat proper (contract surface)

- `MatrixDataLayer`: exactly 4 additive methods (list/put/remove forge link
  state events + forge ticket mint) — Matrix-state operations only.
- `ForgeClient` (new, separate): all gateway wire DTOs; injected into the
  panel (BoardsPanel pattern); fake implementation for tests.
- `MessageContentDTO`: one card variant (structured no-HTML content +
  mandatory plaintext `body` fallback); web renderer + Rust DTO parity;
  comparators/grouping guards (cards never group; never `isContinuation`).
- RoomView: third peer surface "Development" (`RoomTab` union,
  `RoomView.tsx:49`) + header button + actions-menu "Link repository".
- Query layer: 3 query keys + one router invalidation line.
- nginx: `/forge` route copying the jam-sync variable-proxy_pass pattern
  (`deploy/nginx.conf:99-124`); CSP unchanged.
- Deploy: forge-gateway service in compose (Postgres; jam-sync Dockerfile
  conventions); runtime config `forgeGatewayUrl` + `forgeServiceUserId`.

## 9. Invariants that must not break (from insertion-plan §10 + reviews)

1. SessionDTO stays credential-free; no token in any DTO/URL/localStorage.
2. Web heap-only, Tauri Rust-only credential handling.
3. All browser egress same-origin (CSP `connect-src 'self'` unchanged).
4. Denial-vs-failure discipline (401/403 final vs 503 retryable) everywhere.
5. Delivery routes only by binding rows keyed (instance_id, numeric repo id,
   room_id); instance allowlist honored at binding materialization.
6. Fail-closed E2EE (tri-state map; unknown ⇒ hold).
7. D-PROV absent from non-reconciler processes (readiness-asserted).
8. Contract suite gains forge coverage across Web/Tauri/InMemory layers.
9. Binding config mutates only via T1-graded gateway API; state event is a
   repaired mirror.
10. No Git CLI operations anywhere in v1 (T31 absent-by-design).
