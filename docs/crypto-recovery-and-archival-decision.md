# Crypto recovery + E2EE compliance archival — decision

**Status:** Decided 2026-07-04 (Tomas ratified both calls). Mechanism is settled; a
few **scope dials** remain the AO / records-management call (see §5). Supersedes the
"OPEN" framing in `ROADMAP` backlog #6 and the memory `crypto-recovery-escrow-decision`.

## Context

Self-service **encryption reset** (the E2EE crypto-identity reset — _not_ login
password, which is the IdP's job) was **removed 2026-07-03**: `matrix-rust-sdk`'s
`resetEncryption` deletes key backups + secret storage (4S) _before_ the UIA
callback, so a wrong password or cancelled SSO popup could strand an account
half-reset. `resetEncryption` now throws `Unsupported`; `canReset` is always false.

That left two questions, which are independent and were being conflated:

1. **Recovery mechanism** — how a user who lost their recovery code gets a working
   encryption identity back.
2. **Content posture** — whether E2EE message _content_ must be recoverable/retained
   at all (escrow vs. pure E2EE), given federal records obligations.

## 1. Decision — recovery mechanism: **admin-mediated re-provision**

A lost-code user does **not** self-serve a destructive reset. Instead:

- An admin / helpdesk verifies identity **out-of-band** (CAC, in person, ticket).
- The admin then resets the user's crypto identity; the user establishes a fresh
  identity + a new recovery code.
- The action is **audited**; there is no silent, self-service destruction of keying
  material (the DoD-standard, auditable posture).

The user loses convenient access to their _own_ prior E2EE history — inherent to
client-held keys — but the **record of that content is safe** because of decision 2,
and the identity is recoverable. Chosen over a self-service pre-authenticated reset
(more code + risk; `matrix-rust-sdk` doesn't cleanly support auth-before-delete).

## 2. Decision — content posture: **transparent compliance archival member** (not pure E2EE, not a secret escrow key)

For a federal/DoD deployment, message content created in official business is a
**federal record** and is subject to **FOIA + litigation holds**. **Pure E2EE with
no ability to decrypt is incompatible with those obligations** — you cannot preserve
or produce for FOIA/litigation what no one can read. (This is the "Signalgate"
failure mode: pure-E2EE Signal used for official business → a court preservation
order and an FRA-violation firestorm; DoD/DOJ/DHS are now actively buying tools to
archive encrypted chat.)

The **premise "CUI mandates 7-year retention" is not quite right** — CUI marking
(`32 CFR 2002`) governs handling, not retention. The real driver is the **Federal
Records Act + NARA schedules** (GRS 6.1 "Capstone" now covers chat/IM, **3–30 years
by the sender's role**) plus FOIA/litigation holds. Same conclusion, stronger basis.

**The mechanism is a _transparent compliance member_, not a backdoor:**

- A **service account that is a declared member of the room**, so it legitimately
  receives the Megolm keys and decrypts to the retained archive.
- **Visible in the member list and un-hideable** — every participant knows the room
  is recorded.
- Configurable scope (group rooms only, exclude DMs, per-policy).

This is exactly **Element's "Audit Bot"** pattern (their government/enterprise
product). It keeps E2EE **intact** — keys are still shared only with _declared_
members; no crypto is broken and no silent key escrow exists — while meeting the
records/FOIA obligation, and it's **honest** (disclosed recording).

> This revises an earlier draft recommendation (a "per-room split" where
> records-bound content goes in unencrypted rooms). That relies on every user
> correctly classifying every message — the exact thing that fails in practice
> (Signalgate). Per-room encryption still decides _whether_ a room is E2EE; the
> compliance member decides that it's _captured_ regardless.

## 3. How it fits the existing architecture

- **Extends the audit-trail decision** (`docs/audit-trail-architecture.md`): the
  record-of-record is already server-side (Synapse → SIEM, 7-yr WORM). The
  compliance member extends that from _action metadata_ to _message content_ for
  E2EE rooms. It is **server/infra**, like the SIEM sink — not a client rewrite.
- **Client side is small and mostly present:** rooms are member-aware and Megolm
  already shares to members. The one real client add is a **"recorded for
  compliance" indicator** (which the transparency requirement makes mandatory
  anyway) — a natural extension of the existing member/shield UI.
- **Composes with decision 1:** because content lives in the compliance archive, a
  lost-code user loses only convenient access to their own old history; the record
  is safe and the admin re-provisions the identity.
- **IL-4 unaffected** (`il4-no-at-rest-persistence`): the archive is server-side; the
  browser still holds nothing at rest beyond the sanctioned crypto-store carve-out.

## 4. Build implications (not yet built)

- **Server/infra (owns the heavy lift):** a compliance archival service account,
  auto-invited to in-scope rooms, decrypting to the 7-yr WORM archive; an
  admin-mediated crypto-identity re-provision tool/flow.
- **Client (small):** a visible "this room is recorded for compliance" indicator;
  ensure Megolm key-sharing includes the compliance member (standard — it's a
  member); an admin-console affordance for the re-provision flow.
- Neither is a near-term client blocker; both are tracked in `ROADMAP` backlog #6.

## 5. Remaining AO / records-management dials (scope, not mechanism)

The mechanism is decided; these are policy settings on it, owned by the AO /
records officer:

- Which rooms/spaces are in-scope; whether **DMs** are captured.
- The exact **retention schedule** per Capstone tier (3–30 yr).
- Legal-hold / eDiscovery workflow on the archive.

## Sources

- NARA — [About CUI](https://www.archives.gov/cui/about); [32 CFR Part 2002](https://www.ecfr.gov/current/title-32/subtitle-B/chapter-XX/part-2002)
- NARA — [GRS 6.1 electronic-messages FAQ](https://www.archives.gov/records-mgmt/grs/grs06-1-faqs-sec2); [GRS Transmittal 33 (2023 chat/text expansion)](https://www.federalregister.gov/documents/2023/01/11/2023-00379/records-management-general-records-schedule-grs-grs-transmittal-33)
- DOI — [Preserving Text/Instant Messages as Federal Records](https://www.doi.gov/sites/doi.gov/files/rmp-2020-11-no-memo-508-compliant-version-complete.pdf); [FOIA bulletin on text messages](https://www.doi.gov/sites/doi.gov/files/foia-bulletin-on-collecting-text-messages-.pdf)
- Element — [Audit Bot](https://docs.element.io/latest/element-cloud-documentation/integrations/audit-bot/); [Server Suite auditing](https://element.io/en/server-suite/auditing)
- [Signalgate → government chat-archiving interest (AFERM)](https://resources.aferm.org/erm_feed/signalgate-spurs-government-interest-in-chat-archiving-services/)
