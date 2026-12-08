# Decision: data-at-rest posture — "protect at rest," not "store nothing"

**Date:** 2026-07-05
**Status:** **ACCEPTED** — owner sign-off 2026-07-05. Records the corrected posture; formal ATO
risk-acceptance remains an org step, and this is the technical basis for it.
**Supersedes the wording of:** the "no data at rest" active constraint (ROADMAP) and the
`il4-no-at-rest-persistence` memory, which stated the rule too broadly.
**Relates to:** `crypto-store-at-rest-decision`, `e2ee-decision`, `biometric-signin-decision`,
`outbound-queue-persistence-deferred`, and the M6 push milestone.

## The correction

The project drifted to a blanket **"persist nothing at rest."** That is stricter than IL-4
actually requires, and it breaks features (push notifications) and UX (re-auth / key entry) for
no compliance gain.

What IL-4 actually requires (DoD Cloud SRG → NIST SP 800-171, esp. 3.13.16 "protect the
confidentiality of CUI at rest" via 3.13.11 FIPS-validated cryptography): **CUI at rest must be
_protected_ — encrypted with validated crypto plus access control — not _absent_.** Data that
isn't CUI (UI preferences, non-secret identifiers, routing tokens) carries no at-rest mandate at
all.

So the honest rule is **"protect what's at rest."** "Store nothing" was really a _browser_
work-around (a web page can't give app-controlled, validated encryption of IndexedDB /
localStorage, so the simplest defensible move there is to persist no CUI) that got over-applied
to the whole system — including the native build, where an OS keychain _does_ let us protect
data at rest. It is also already not literal today: the E2EE key store persists at rest
(FDE-protected — see `crypto-store-at-rest-decision`), and the non-secret `device_id` persists.

## Data tiers

| Data                                                                   | Class                                 | Notes                                           |
| ---------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------- |
| Access / session token                                                 | **Credential** (grants access to CUI) | Bearer secret; protect it                       |
| E2EE keys (Olm/Megolm, cross-signing, backup)                          | **Secret** (decrypts CUI)             | Already persisted; `e2ee-decision` intends this |
| Message content / timeline (event cache), search index, outbound queue | **CUI** (in a CUI deployment)         | Confidentiality-at-rest applies                 |
| Push registration (APNs/FCM token, Web Push subscription)              | **Non-CUI** routing token             | OS/browser owns it regardless                   |
| `device_id`                                                            | **Non-CUI** identifier                | Already a documented carve-out                  |
| UI prefs, branding, runtime `/config.json`                             | **Non-CUI**                           | No mandate                                      |

## Persistence by environment

**Native (Tauri / mobile) — persist, protected.** An OS keychain + mandated FDE give a
_defensible_ at-rest home. Persist, each protected:

- **Session token** → OS keychain (not plaintext to disk). Enables stay-signed-in + background
  push processing.
- **E2EE key store** → keychain-derived `storageKey` (the requirement already on the native
  milestone per `crypto-store-at-rest-decision`).
- **Each native persistence backend** — the matrix-sdk **SQLite** crypto/event store (message
  content), the **Tantivy** search index (`docs/tauri-spike.md`), and any **outbound-queue** store
  (sled/sqlite) — must be **independently** protected by a **keychain-derived key**, FDE underneath.
  These are DISTINCT stores with distinct crypto: one Matrix SQLite passphrase does NOT
  automatically protect the others, so "protected at rest" is validated **per backend** (see the
  FIPS condition below).
- **Push token** → as needed.

**Web (browser) — memory-only for CUI/credentials; the hard case stays hard.**

- Session token + CUI: **memory-only**, reload re-authenticates — because the browser can't do
  validated at-rest. Re-auth is meant to be a **passkey / biometric tap at the IdP**
  (`biometric-signin-decision`), not a password or recovery-code re-entry.
- E2EE key store: **FDE-protected IndexedDB** (accepted residual per `crypto-store-at-rest`).
- Web Push subscription: persists (browser-owned); only **generic** notifications ("New
  message") — no content, since decrypting in a service worker would need keys at rest.
- Non-CUI (prefs, device_id): may persist.

## What this unblocks

- **Push notifications** — _rich_ push (sender + preview) needs a persisted session + keys to
  fetch/decrypt in the background → **native only**. Web gets _generic_ push (subscription only,
  no content). This is the real reason push couldn't work under "store nothing."
- **Seamless open** — native stays signed in (keychain token); web re-auths via passkey/biometric
  (quick tap, not re-typing).
- **Invisible keys** — keys persist (native keychain-encrypted; web FDE), so the recovery code is
  entered only to **enrol a new device**, never on every open. This is the original
  `e2ee-decision` intent; "retype every time" is an unbuilt-intent gap, not the design.
- **Native event cache** — persisting it (protected) un-stubs `last_activity_ts` and unread
  (spike-verified: `event_cache().subscribe()` populates `latest_event_timestamp`). A message-body
  preview is deliberately NOT built — see ROADMAP "Potential UX — needs stakeholder decision".

## Conditions / revisit triggers

- **FIPS validation of each store cipher — CURRENTLY UNMET, recorded residual (N5).** matrix-sdk's
  SQLite store encrypts with **ChaCha20-Poly1305 + PBKDF2**, and the keychain KDF is platform-native
  — none currently FIPS 140-validated. **Recorded as an explicit residual for ATO acceptance**
  (FDE-mitigated, like the web crypto store); acceptance is **pending** the org, along with a
  FIPS-validated store option or a deployment FIPS waiver. Do NOT claim FIPS coverage until
  validated; validate per backend (SQLite, Tantivy, queue).
- **Keychain item access control — CURRENTLY UNMET, recorded residual (N6).** Keyring entries are
  created with **no accessibility ACL**, so the effective boundary is the **OS user**, not per-app
  (notably on Linux Secret Service / Windows Credential Manager). **Recorded residual for ATO
  acceptance** (pending the org); follow-up: set a per-app ACL, plus an optional biometric gate on
  the session token for the quick-unlock variant.
- **Web FDE assumption** holds (mandated BitLocker/FileVault) — see `crypto-store-at-rest`.
- Revisit if a deployment targets endpoints without enforced FDE, or handles data above CUI.

## Where this is recorded

- This doc (the umbrella); the narrower `crypto-store-at-rest-decision` slots under it.
- **Recorded in** the ROADMAP "Active constraints" line + the `il4-no-at-rest-persistence` memory
  ("protect data at rest: native persists via keychain; web memory-only"). Only the **formal ATO
  risk-acceptance** — covering the N5/N6 residuals above — remains **pending** (an org step).
- Enforced in code at each persistence site (keychain wrapper for the token, per-account
  `storageKey`/passphrase for the stores, purge on logout) as the native build implements them.
