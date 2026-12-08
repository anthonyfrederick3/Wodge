# Threat model (synthesis view)

Full register: `../05-security/threat-model.md` (STRIDE-per-boundary over 14
trust boundaries; 32 threats T1–T32 with preconditions, attack path, assets,
severity, detectability, preventive control, detective control, recovery,
required test). Deep dives: `../05-security/ssrf-and-url-governance.md`,
`../05-security/credential-domains.md`, `../05-security/compliance-review.md`.
This file is the decision-relevant condensation.

## 1. Trust boundaries

Browser (heap-only credentials) · Tauri webview (no credentials) · Tauri Rust
(session + mint) · forge-gateway API · ingress worker · reconciler worker
(phase 2, D-PROV) · Matrix bot (room keys + delivery) · gateway Postgres ·
secret manager/KMS · Matrix homeserver · provider OAuth callbacks · provider
APIs · webhook ingress (internet-facing) · reverse proxy (nginx same-origin) ·
CI/CD.

The gateway concentrates three firsts for this deployment: first designed
confused deputy holding org-admin-equivalent credentials; first credentialed,
attacker-influenceable outbound requester; first internet-facing ingress.

## 2. Gate threats and their concrete controls (G1–G5)

| Gate        | Threat                                       | Control (summary)                                                                                                                                                                                                                                                                                                                                                                                 | Required test                                                                                                  |
| ----------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| G1 Critical | SSRF / DNS rebinding via forge URLs (T8/T9)  | Deployment-admin instance allowlist; full validation pipeline (https-only, no userinfo, IP-literal deny, full-record DNS + private-range deny incl. IPv4-mapped/ULA/CGNAT/metadata, pin-and-connect with SNI+hostname verification, per-hop redirect re-validation, credential origin-scoping, response caps); egress default-deny backstop; registered-instance check at binding materialization | Denylist encodings; rebinding simulation; redirect-to-internal; no-auth-bytes-to-unregistered-origin assertion |
| G2 Critical | Confused deputy (T1)                         | Binding creation requires custodian's OWN provider-verified admin proof; gateway credentials never substitute for caller authority; mutations graded force-fresh against current room state                                                                                                                                                                                                       | PL-sufficient member without repo rights binds private repo → nothing; audit row; indistinguishable denial     |
| G3 Critical | Cross-room binding leakage (T6/T28/T32)      | Delivery routes ONLY by authority-checked binding rows keyed (instance_id, repo numeric id, room_id); roomId in every cache key; per-binding webhook secrets; tombstone → suspension                                                                                                                                                                                                              | Two-rooms-same-repo battery; cross-instance identically-named repos; GUID-collision suppression                |
| G4 Critical | Token/private-key theft (T24/T25)            | Three credential domains (D-READ/D-PROV/per-user) with process isolation; envelope encryption; KMS/HSM-held app keys with audit-per-mint; IATs memory-only; tokens never in URLs/DTOs/logs                                                                                                                                                                                                        | Byte-scan of dumps/backups/layers/logs; KMS-deny → fail-closed startup; revocation drill                       |
| G5 High     | Demotion races / stale authority (T21/T4/T5) | Grade at action time; event-driven invalidation wiring (shipped, TESTED — caller-less today); generation fencing; single-replica; outcome re-verification (GitLab cancel-200 trap)                                                                                                                                                                                                                | Demote+kick concurrent-action test; overlapping-sync fencing test; revocation-latency e2e                      |

## 3. High-severity threats beyond the gates (register refs)

T2 impersonation (MXID/numeric-id keying; bot badge) · T3 forged room id
(server-side scope derivation) · T7 cross-provider collision ((instance,
numeric id) link keys) · T10 OAuth state/PKCE (MXID-bound single-use state;
S256; BB server-side broker) · T11 token substitution (typed credential store;
audience pinning) · T12 webhook forgery/replay (per-provider HMAC, reject-
empty/sha1, dedup, Azure default-refuse) · T14 payload bombs (layered caps,
streaming bytes-read cap) · T15 log token leakage (header denylists, canary CI)
· T17 markdown/HTML injection (no-HTML structured cards; mandatory plaintext
fallback) · T18 rich-card XSS (parse-time URL allowlist; DTO parity web/Rust)
· T19 malicious provider URLs (registered-origin validation on response data)
· T20 response poisoning (schema validation; error-vs-empty; circuit breakers)
· T22 cache-retained privilege (TTL budget + event invalidation + generation
guards) · T23 destructive revocation (ledger-only; staged; never-blind; max-
delta circuit breaker; dry-run; ban-immediate scoped to restorable paths only)
· T26 compromised bot (function-split bots; least rooms; kill-switch drill) ·
T27 E2EE plaintext fallback (fail-closed; explicit opt-in; honesty) · T28
wrong-room posting · T29 unauthorized rerun/merge (user-attributed execution;
capability flags; outcome re-read) · T30 supply chain (lockfiles in osv scope;
minimal SDKs; egress backstop) · T32 multi-tenant leakage (instance_id
everywhere; numeric repo ids).

## 4. Abuse cases that shaped the design

- **Repo-name injection / card XSS:** provider-controlled strings (repo names,
  PR titles) render through the no-HTML card pipeline with parse-time URL
  allowlisting; other Matrix clients are the residual sink (T17/T18).
- **Webhook payload bomb:** streaming bytes-read cap before parse; layered
  size limits; per-IP rejection rate limiting (T14; spike SR-5).
- **Instance enumeration via ingress errors:** uniform external 401 + identical
  body for unknown-instance and all verification failures (spike SR-4).
- **Azure-class no-delivery-id dedup collapse:** class-uniform key —
  binding-scoped content hash stored AS delivery_id under the same UNIQUE
  constraint (spike SR-1, signed off).
- **Out-of-band binding-event edits:** state event is a MIRROR of the binding
  row, never a second write path; bot repairs divergence within one sync cycle
  and audits the editor (spike SR-2, signed off).
- **Session theft replay:** device-identifier-bound, audience-bound ≤15-min
  sessions (log-scrape replay defense, not device proof); identity-only mint —
  re-mint for a kicked user SUCCEEDS; denial lands at graded calls (SR-3).

## 5. Verdict

BUILD, WITH CONDITIONS: read-only pilot first; Domain W (provisioning) and
E2EE delivery separately gated in phase 2; G1–G5 tests green before the
corresponding features ship. Full text + P0/P1/P2 remediation list:
`../05-security/verdict.md`.

What would flip this to DO-NOT-BUILD: per-room arbitrary forge URL
registration as a requirement; membership sync without the revocation fences;
or E2EE-room notifications demanded while the bot trust point is refused (the
only remaining option would be plaintext fallback — unacceptable).

## 6. Security-officer decisions required (from compliance-review §7)

1. Boundary admission of the gateway (plaintext trust point) + SaaS-forge
   egress policy (S1). 2. FIPS path for gateway stores (N5-class residual).
2. Retention rulings (grant ledger, delivery log, suspended queue 72h
   default). 4. Repo-name sensitivity classification. 5. Membership-sync
   enablement flag (default off). 6. Bot key-recovery plan approval.
3. Identity-link proof policy (OAuth-only vs IdP-corroborated). 8. Azure
   DevOps scope decision (unsigned webhooks).
