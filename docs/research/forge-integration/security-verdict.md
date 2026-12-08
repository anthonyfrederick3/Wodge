# Red-team verdict and prioritized remediation

- **Status:** complete
- **Confidence:** high on verdict logic (grounded in threat-model.md register + Wave 1 verified facts); remediation priorities are design judgment, labeled as such
- **Sources consulted:** threat-model.md (this directory, T1–T32); ssrf-and-url-governance.md; credential-domains.md; compliance-review.md; cross-review.md (CR-I/CR-W/CR-X findings); findings/03-identity/ (all files); findings/01-codebase/insertion-plan.md; findings/02-providers/{hazards,provider-matrix,membership-models}.md; docs/data-at-rest-posture.md; docs/audit-trail-architecture.md; docs/security-scanning.md.
- **Open questions:** 3 remaining webhooks-ux UX files pending (cross-review.md amendment log); spike-phase measurements (payload sizes, sync latency, sweep read volumes); stakeholder decisions S1–S8 (compliance-review.md §7).

---

## 1. Verdict

**BUILD, WITH CONDITIONS.** The forge integration is defensible under Chat's documented IL-4/CUI posture — but only if the five gate items below are implemented with their required tests before the membership-sync and E2EE-delivery features ship, and only as a **read-only pilot first** (notifications + panels), with Domain W (provisioning) and E2EE-room delivery as separately-gated phase 2.

The reasoning, in one paragraph. The existing codebase hands the design an unusually strong foundation: credential discipline that is architectural rather than policy (tokens never in URLs, DTOs credential-free, Bearer→whoami→discard), a proven authorization library with the denial-vs-failure invariant and generation-guarded caching, a no-HTML rendering pipeline, and standalone-service conventions with fail-closed startup. The threats that remain are concentrated and known: the gateway is a _designed_ confused deputy holding org-admin-equivalent credentials (GitHub Members:write, hazards §1.1); it is the first component to make credentialed, attacker-influencable outbound requests; it introduces the deployment's first internet-facing ingress; and its membership-sync writes are irreversible on exactly one provider path (GitHub outside-collaborator fork deletion). None of these are reasons not to build — all are reasons the build order and fences matter. The sibling designs (03-identity, 04-webhooks-ux) specify most of the required fences correctly; cross-review.md attacked both, issued 18 findings (7 identity, 11 webhooks-ux), and **all were repaired in-file this session and spot-verified** — including the two that were implementation-blockers (CR-I-1 revocation-by-infrastructure-failure, CR-I-2 irreversible ban-revocation) and the SSRF back door (CR-W-7/CR-W-10). The remaining cross-design work is one synthesis tabulation (timer arithmetic, CR-X-3) and one gate item (invalidate wiring, CR-X-4).

**What would change this verdict to DO-NOT-BUILD:** a requirement that room-level actors (not deployment admins) may register arbitrary forge instance URLs (the SSRF posture becomes per-room, ssrf doc §5 model C — rejected); a requirement to ship membership sync without the staged-revocation/provenance fences; or a stakeholder refusal to accept the end-to-bridge trust model for E2EE rooms combined with a requirement for E2EE-room notifications (the only remaining option would be plaintext fallback — threat-model T27, unacceptable by the campaign's own posture).

---

## 2. Gate items (Wave 2 gate) — the five, with concrete mitigations

### G1. SSRF via arbitrary forge URL (threat-model T8/T9) — Critical

**Mitigation:** deployment-admin-managed instance allowlist (ssrf doc §5 model A; open mode config-gated opt-in); full validation pipeline (https-only, no userinfo, IP-literal deny, full-record DNS resolution with private-range denylist incl. IPv4-mapped IPv6/ULA/CGNAT/metadata, pin-and-connect with SNI+hostname cert verification, per-hop redirect re-validation, credential origin-scoping, response caps); network-layer egress default-deny as independent backstop.
**Test:** the §6 battery — denylist encodings, rebinding simulation (public→private answers), redirect-to-internal, and an instrumented assertion that no Authorization bytes ever reach a non-registered origin. **Blocks: any build.**

### G2. Confused deputy (T1) — Critical

**Mitigation:** binding creation requires the linker's OWN provider-verified admin proof (03-identity trust-roots §3 / M8 — verified sound under review); gateway credentials never substitute for caller authority; every read/action endpoint grades the caller against current room state (force-fresh for mutations); sync grants justified only by binding + per-user verified links.
**Test:** PL-sufficient member without repo rights binds a gateway-visible private repo → no deliveries/grants, audit row, indistinguishable denial; hostile-writer contract cases for the binding event. **Blocks: any build.**

### G3. Cross-room binding leakage (T6, T28, T32) — Critical

**Mitigation:** delivery routes only by authority-checked binding rows keyed (instance, repo numeric id, room); roomId in every cache key; per-binding webhook secrets; tombstone → binding suspension pending re-validation; `instance_id` in every persistence/cache/dedup/ticket key.
**Test:** two-rooms-same-repo battery (naming without authority yields nothing; cache-poison denied); tombstone suspension; cross-instance identically-named repos never resolve; GUID-collision suppression across instances fails. **Blocks: any build.**

### G4. Token theft (T24, T25) — Critical

**Mitigation:** credential-domains.md in full — envelope encryption with KMS-held keys; D-READ/D-PROV split with process isolation (03-identity credential-domains.md concurs — independent convergence); IATs memory-only; GitHub App keys KMS/HSM-held with audit-per-mint, never in DB/backups/CI; tokens never in URLs/logs (T15 canary discipline).
**Test:** byte-scan of DB dumps/backups/container layers/logs for token prefixes and PEM markers; KMS-deny → fail-closed startup; per-provider revocation drill with the Bitbucket gap runbooked. **Blocks: any build storing credentials.**

### G5. Demotion races (T21, T4, T5) — High

**Mitigation:** grade at action time; event-driven invalidation wiring (`invalidate`/`invalidateUser` on membership/PL events — currently caller-less, must be a gate item, CR-X-4); sync serialization with fencing generations; single-replica deploy; user-attributed action execution so the provider enforces current permission; outcome verification by state re-read (GitLab cancel-200 trap).
**Test:** demote/kick + concurrent action in the same grading window → denied; two overlapping sync runs → newer generation wins, stale cannot commit; revocation-latency e2e ≤ documented budget. **Blocks: membership sync and action verbs.**

---

## 3. Prioritized remediation list

**P0 — before any forge-gateway build (architectural, cheap now, expensive later):**

1. Instance allowlist governance + SSRF pipeline specified into the gateway skeleton (G1).
2. Credential store schema: typed `(provider, instance_id, domain, subject, token_class)`, envelope-encrypted, IAT-class memory-only (G4).
3. D-READ/D-PROV split at the compose/env level — D-PROV variables absent from ingestion processes (G4; 03-identity concurs).
4. Binding data model: binding rows (not state-event naming) as the only delivery route; `instance_id` + numeric repo ids everywhere (G3). **Include the registered-instance check at binding materialization** — the gateway honors only bindings whose `(provider, instance)` matches the deployment-admin registry (CR-W-7; without it the room-writable binding state key is an SSRF back door).
5. Webhook ingress: per-provider HMAC verification module with reject-empty + reject-sha1-downgrade + per-hook secrets + dedup store; Azure default-refuse (T12; matches WebhookUx positions).
6. Audit event schema + hash-chained ledger from day one (T1/T23; 03-identity I-19/I-20; compliance-review §5).
7. ~~Repair the two identity-design contradictions (CR-I-1, CR-I-2)~~ **DONE this session** — tri-state DesiredSet and ban-scoping verified in-file (cross-review.md Addendum 2). Carry the repaired semantics into implementation unchanged.
8. Synthesis tabulates the timer arithmetic in one place (CR-X-3: 60 s custodian cache / 24 h sync floor / 72 h revocation grace / 30 d reauth grace / 7 d authority_lost window) so no timer silently dominates another; the unified binding-liveness definition (CR-X-1, resolved) is referenced verbatim.

**P1 — before membership sync / action verbs / E2EE delivery (phase 2 gates):** 9. Event-driven invalidation wiring as a shipped, tested feature (G5, CR-X-4). 10. Staged revocation + integration-owned-only + never-blind + max-delta circuit breaker + dry-run-first deployment posture (T23; 03-identity algorithm §3/§6 — sound; adopt with CR-I-1/CR-I-2 repairs). 11. Fail-closed E2EE bot with function-split identities, key-recovery plan, honest presence (T26/T27). 12. User-attributed action execution with capability-flag-driven UI and outcome re-verification (T29). 13. Administrative-link write gate enforced in DesiredSet (CR-I-5); `grant_on_invite` inviter-PL rule or removal (CR-I-6). 14. Custodianship model for creator re-verification + public→private reclassification (CR-W-1, CR-W-2 — file-confirmed); card DTO carries delivery provenance and link hosts validate against the registered instance origin (CR-W-3 — file-confirmed); dedup keys gain `instance_id` (CR-W-6); bot leave-on-unbind (CR-W-8). 15. Log-hygiene battery: nginx header denylist, gateway deny-by-default scrubber, canary-token CI test (T15).

**P2 — hardening (post-pilot):** 16. JIT D-PROV issuance from a vault where the deployment offers one (03-identity credential-domains alternatives). 17. Session device-binding upgrade to key-signed challenges if session-theft risk is revisited (CR-I-7). 18. Egress-proxy second validation layer where infra allows (ssrf doc §4). 19. Git-operations sandbox — only if a clone feature is ever approved; v1 keeps git out of the image (T31). 20. Revocation-latency SLO monitoring + sweep read-volume tuning per provider rate budgets (T22; 03-identity open question 1).

---

## 4. Threat → mitigation coverage map (every High/Critical from threat-model.md)

| Threat                       | Severity | Mitigation (register ref)                                                                     | Testable?                        |
| ---------------------------- | -------- | --------------------------------------------------------------------------------------------- | -------------------------------- |
| T1 confused deputy           | Critical | G2                                                                                            | ✅ gate test specified           |
| T2 impersonation             | High     | MXID/numeric-id keying; bot badge; `forgeServiceUserId` config                                | ✅ UI + unit                     |
| T3 forged room id            | High     | server-side scope derivation; request-time grading; roomId-keyed cache                        | ✅ endpoint battery              |
| T4 stale membership          | High     | G5 + session revocation on membership events                                                  | ✅ e2e latency test              |
| T5 stale PL                  | High     | G5 + generation-guarded invalidation                                                          | ✅ unit + integration            |
| T6 cross-room leakage        | Critical | G3                                                                                            | ✅ gate test specified           |
| T7 cross-provider collision  | High     | (instance, numeric id) link keys; OAuth-only linking; DB unique indexes (03-identity — sound) | ✅ integration                   |
| T8 SSRF                      | Critical | G1                                                                                            | ✅ gate test specified           |
| T9 DNS rebinding             | High     | G1 pin-and-connect                                                                            | ✅ rebinding simulation          |
| T10 OAuth state/PKCE         | High     | MXID-bound single-use state; S256 always; BB server-side broker                               | ✅ flow tests specified          |
| T11 token substitution       | High     | typed credential store; per-service ticket keys; audience pinning                             | ✅ class-confusion unit tests    |
| T12 webhook forgery/replay   | High     | per-provider HMAC, reject-empty/sha1, dedup, Azure untrusted                                  | ✅ per-provider battery          |
| T14 payload bombs            | High     | layered body caps, encoding limits, rate limits                                               | ✅ load tests specified          |
| T15 log token leakage        | High     | header denylists, deny-by-default scrubber, canary CI                                         | ✅ canary test                   |
| T17 markdown/HTML injection  | High     | plain-text/structured posts or strict sanitizer (other clients are the sink)                  | ✅ event-schema assertion        |
| T18 rich-card XSS            | High     | parse-time URL allowlist + no-HTML branch + DTO parity                                        | ✅ web + Rust parity tests       |
| T19 malicious provider URLs  | High     | registered-origin URL validation on response data                                             | ✅ fake-provider fixtures        |
| T20 response poisoning       | High     | schema validation; error-vs-empty; sync circuit breakers                                      | ✅ fault-injection tests         |
| T21 demotion races           | High     | G5                                                                                            | ✅ gate test specified           |
| T22 cache-retained privilege | High     | TTL budget + event invalidation + generation guards                                           | ✅ revocation-latency e2e        |
| T23 destructive revocation   | High     | ledger-only revocation; staged; never-blind; breaker (CR-I-2 repair included)                 | ✅ sync fault tests              |
| T24 token theft              | Critical | G4                                                                                            | ✅ gate test specified           |
| T25 private-key theft        | Critical | G4 (KMS/HSM, domain split, audit-per-mint)                                                    | ✅ byte-scan + fail-closed       |
| T26 compromised bot          | High     | function-split bots; least rooms; kill-switch drill                                           | ✅ drill + structural asserts    |
| T27 E2EE plaintext fallback  | High     | fail-closed default; explicit opt-in; honesty in docs                                         | ✅ broken-crypto test            |
| T28 wrong-room posting       | High     | per-binding secrets; post-time routing resolution                                             | ✅ replay + rebind tests         |
| T29 unauthorized rerun/merge | High     | user-attributed execution; capability flags; outcome re-read                                  | ✅ permission-denial tests       |
| T30 supply chain             | High     | lockfiles in osv/audit scope; minimal SDKs; egress backstop                                   | ✅ gate-config proof + seed test |
| T32 multi-tenant leakage     | Critical | `instance_id` everywhere; numeric repo ids                                                    | ✅ cross-instance battery        |

(Medium threats — T13, T16, T31 — carry specified controls and tests in the register; T31 is absent-by-design in v1.)

---

## 5. Non-negotiables carried from the compliance review

1. Nothing in this campaign accredits anything; ATO acceptance is the org's step, and residuals N5/N6 must explicitly cover the gateway's stores (compliance-review §3, §7.2).
2. Public-SaaS forges are a deployment decision only (§7.1).
3. Domain W and E2EE delivery are phase-2 features with their own enablement audits (§7.5).
4. Retention questions (ledger, delivery log, repo-name sensitivity) go to stakeholders with the options laid out (§7.3–7.4) — engineering must not pick defaults silently.

**Bottom line:** the design space is buildable and the sibling designs are closer to right than wrong. The five gate items are concrete, testable, and mostly already specified correctly in 03-identity — repair CR-I-1 and CR-I-2, resolve CR-X-1/CR-X-4 at synthesis, ship read-only first, and the residual risk is consistent with the posture the repo has already documented and the org has already (partially) accepted.
