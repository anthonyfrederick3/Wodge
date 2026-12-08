# Audit trail architecture (decision)

**Status:** Decided 2026-07-02. Authoritative record is **server-side**; the web
client's recorder is a **non-authoritative in-session view**.
**Driver:** IL-4 / CUI with a **7-year audit-record retention** policy.
**Prompted by:** `docs/audit/2026-07-02-project-audit.md` finding — "client audit
log is heap-only and ephemeral; the authoritative trail is undecided."

## The decision

The authoritative, retained audit trail is **server-side**: the homeserver emits
structured audit events, a log shipper forwards them, and a **SIEM / dedicated
audit archive** is the system of record with **7-year WORM retention**,
FIPS-validated encryption at rest, and access restricted to auditor/privileged
roles.

The in-browser `AuditRecorder` (`src/data/web/audit-recorder.ts`) is **not** the
record of record. It is an in-session convenience/verification view: heap-only
(IL-4 — nothing at rest), reset on reload, and it sees only what _this_ client
did. It is labeled as such in-product (`AuditLogView` banner) and at the source.

## Why the client can't be authoritative

1. **Retention.** 7 years cannot live in a browser (heap, or even IndexedDB).
   Categorically rules the client out as the store (NIST 800-53 **AU-4**, **AU-11**).
2. **Trust boundary.** The client is the thing being audited; it must not be the
   sole trusted logger of its own behavior. Audit records must be protected from
   modification/deletion and readable only by privileged roles (**AU-9**) — that
   requires a store the audited party doesn't control.
3. **Completeness + time.** One browser doesn't see other clients or server-side
   events, and browser clocks aren't trustworthy. Authoritative capture needs a
   server vantage point with NTP-synced time (**AU-2/AU-3/AU-8/AU-12**).

## NIST 800-53 AU control mapping (target)

| Control      | Requirement                                       | Where it's met                                                                                    |
| ------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| AU-2 / AU-12 | Audit relevant events; generate records           | Synapse (moderation actions are Matrix events) + a client→server emit for client-only events      |
| AU-3         | Record content (who/what/when/outcome)            | The existing entry schema (`shared-types/audit.ts`) carried server-side                           |
| AU-4         | Storage capacity                                  | SIEM/archive, not the browser                                                                     |
| AU-6         | Review, analysis, reporting                       | SIEM tooling                                                                                      |
| AU-8         | Trustworthy timestamps                            | Server, NTP-synced (not browser clocks)                                                           |
| AU-9         | Protect audit info (integrity, restricted access) | WORM archive + role restriction; the client hash-chain is an integrity primitive to carry forward |
| AU-11        | **Retention (7 years)**                           | SIEM/archive retention policy                                                                     |

## Scope split

**Server / infrastructure (the real build — not this repo; couples to the
production-homeserver architecture, and the destination may already be dictated
by the enclave's ATO boundary):**

- Configure Synapse audit-relevant logging; ship it (Filebeat/Fluentd/rsyslog)
  to the SIEM/archive.
- 7-year WORM retention + FIPS-validated encryption at rest + role-restricted
  access.
- A small server endpoint to receive **client-only** auditable events the server
  can't otherwise see (E2EE key operations, failed attempts, the `isServerAdmin`
  probe), forwarded to the SIEM.

**Web client (this repo — done / small):**

- ✅ Reposition `AuditRecorder` + `AuditLogView` as explicitly non-authoritative
  (in-product banner + source docs).
- ☐ (ready-when-needed) Define the structured audit-event payload the client
  would POST to the future server endpoint — reuse `AuditEntryDTO`; do NOT build
  the transport until the endpoint exists.

## Explicitly rejected

- **A browser JSON/CSV export as a retention/compliance mechanism.** A
  per-session download from an ephemeral, client-authored log does not satisfy
  AU-9/AU-11 and would give false compliance assurance. Acceptable only as a
  debugging convenience, and not built under the 7-year requirement.
