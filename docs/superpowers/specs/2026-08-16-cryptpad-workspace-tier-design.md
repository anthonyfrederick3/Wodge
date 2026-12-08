# CryptPad Workspace Tier — Design

**Date:** 2026-08-16 (rev. 3 — after a LIVE spike + two Codex reviews)
**Status:** Direction validated to **prototype** (not production-approved — see §9).
**Scope:** Sub-project **B** of "make the add-on tiers modular." Fills the Workspace
slot the registry reserved in A with a real CryptPad integration: collaborative
**docs / sheets / slides / forms** as **room artifacts keyed via Matrix E2EE**. Builds
on the merged registry (`workspaceOrigin`, `resolveWorkspaceOrigin`, `AddonId
"workspace"`).

---

## 0. How this design was reached (revisions)

- **rev.1** proposed a forge-style reverse-proxy `cryptpad-gateway`. **Wrong** — Codex
  review: CryptPad needs two origins (main + sandbox), can't run under a sub-path, and
  needs WebSocket. Gateway removed.
- **rev.2** proposed a direct cross-origin iframe embed + sealing the **pad URL** in an
  E2EE Matrix event. Codex flagged: capturing the URL is SOP-blocked, the URL needs
  CryptPad's version-specific crypto derivation, anonymous pads expire, and it has no
  revocation.
- **rev.3 (this):** a **LIVE spike** (real CryptPad in docker + real Chromium; findings
  in `audits/Chat/cryptpad-spike/FINDINGS.md`) proved embedding works and surfaced
  CryptPad's official **Integration API**, which replaces the pad-URL model and
  resolves every rev.2 concern. A second Codex review confirmed the direction is sound
  to **prototype** and listed the remaining design + live-validation blockers (§9).

## 1. Model — Integration API, app-managed E2EE (spike-validated)

CryptPad ships an **Integration API** (`window.CryptPadAPI(containerId, config)` via
`/cryptpad-api.js`) whose model is a perfect fit:

- **The app manages STORAGE and KEYS. CryptPad provides only the E2EE collaborative
  session** (it does not durably persist the document).
- `config.document.url` = the content (an in-app `URL.createObjectURL` blob is fine);
  `config.document.key` = the collaborative **session key**. If the key is
  omitted/deprecated, CryptPad **generates one and hands it back via `onNewKey(data,
cb)`** — with `data.old`/`data.new` for **compare-and-swap** when several clients
  cold-open at once. `config.events.onSave(file, cb)` streams the updated content back
  for the app to store.

So the Chat model is: **store the document as an E2EE Matrix artifact; seal the CryptPad
SESSION KEY in the E2EE Matrix event; room members decrypt the key → join the E2EE
editing session; `onSave` writes the document back to Matrix.** "Keyed via Matrix E2EE,"
and — because the app owns the key — **revocable** (rotate/delete the key + force reload).

Spike-verified live: the app-origin page loaded `cryptpad-api.js`, mounted the editor
(rendered the passed document), and `onNewKey` returned a session key.

**Workspace is a per-room artifact tier** (`surface: "room"`, Activities panel), not the
activity-hub tile A reserved.

### How this resolves the rev.2 concerns

| rev.2 concern                          | rev.3 (Integration API)                                |
| -------------------------------------- | ------------------------------------------------------ |
| Capturing a pad URL is SOP-blocked     | the key arrives via the `onNewKey` callback            |
| Reimplement CryptPad's URL crypto      | CryptPad generates the key — nothing to port           |
| Anonymous pads expire (server-managed) | the **app** stores the document (E2EE Matrix artifact) |
| No revocation                          | app owns the key → rotate/delete + reload **revokes**  |

## 2. Isolation — the app origin, and the bridge

- The heavy, untrusted **editor** runs in a **nested cross-origin iframe** on CryptPad's
  origin (`workspaceOrigin`, which `resolveWorkspaceOrigin` keeps ≠ the app origin).
  SOP contains a CryptPad XSS; CryptPad's own two-origin sandbox contains untrusted pad
  content. Spike-verified: an app on a third origin embedded all four app types,
  SOP-isolated, with no frame-ancestors violation.
- **The `cryptpad-api.js` bridge, however, executes wherever it is loaded.** It must NOT
  run in the top app origin that holds the Matrix E2EE keys. Containment (per Codex):
  - Host it in an **app-served OPAQUE-sandbox iframe**: `<iframe sandbox="allow-scripts">`
    **without** `allow-same-origin` (combining the two would let the bridge read the app
    origin and defeat the point).
  - A **narrow postMessage protocol** between the app and that wrapper: pass ONLY the
    current workspace document + its session key — **never general Matrix credentials**;
    validate `event.source` + an exact message schema; restrictive wrapper CSP;
    disallow top-navigation, popups, forms, and arbitrary network destinations.
  - **Vendor + version-review the exact `cryptpad-api.js`**; SRI-pin it. **SRI alone is
    insufficient:** the bridge is entrusted with the workspace plaintext + session key
    and could exfiltrate _those_ through an allowed CryptPad origin — containment
    protects the app's OTHER secrets (Matrix account/session keys), and cannot make the
    workspace content invisible to a malicious bridge it legitimately handles. That
    residual trust in the pinned CryptPad bridge version is an accepted, documented risk.

## 3. Deploy (spike-pinned facts; a live-instance handoff)

1. CryptPad on **two origins** (main + sandbox), WebSocket, persistent storage.
2. Enable embedding via the **`ENABLE_EMBEDDING` admin decree** — it is a persisted
   decree (`data/decree.ndjson`), **not** a config key (`lib/env.js` hardcodes it off);
   it flips `frame-ancestors` to `'self' <protocol> vector:`.
3. Install **OnlyOffice** if **sheets / slides** are in scope (docs/forms don't need it;
   without OnlyOffice sheets/slides stall at "Loading…").
4. The app serving-tier CSP `frame-src` / `connect-src` include the workspace origin(s).
5. `workspaceOrigin` (from A) = CryptPad's **main** origin, ≠ the app origin (enforced).
6. **Pin a consistent version set** and archive it: CryptPad **image digest** + matching
   **source commit** + the **`cryptpad-api.js` hash / API version** + a compatible
   api-examples commit. (The spike used image `2025.3.0` vs cloned source `2026.5.1` —
   fine for a spike, not for shipping.)

## 4. Config / registry / data layer

- Registry: change the `workspace` descriptor `surface: "activity"` → `"room"`.
- Data layer: a pad **artifact** = an E2EE Matrix event `{ kind: doc|sheet|slide|form,
title, sessionKey, docRef }` where `docRef` points at the E2EE-stored document
  (Matrix media/blob). Reuses the per-room catalogue (`listBoardEvents`-style) for
  list/rename/archive + the registry's "off hides surface" kind-filter. **E2EE
  fail-closed:** refuse to create a workspace artifact in a non-E2EE room.
- Contract CRUD across the three data layers with parity (in-memory makes create/list +
  the key-seal/store flow unit-testable with a faked `window.CryptPadAPI`).

## 5. Buildable prototype (no live CryptPad) vs live-validated

**Prototype, unit-testable now:** the opaque-sandbox `workspace-host` page + the narrow
app↔wrapper postMessage protocol; the `CryptPadAPI` wiring behind a faked bridge; the
E2EE Matrix artifact (store document + seal/rotate session key, CAS on `onNewKey`); the
Activities-panel create/list/open UI; the registry surface change. Deterministic with
fakes.

## 6. Test-rigor notes (from the spike review)

The spike's browser checks prove framing + SOP + (via screenshots) rendering — but an
iframe `load` fires even for a blocked/error document, absence of a console string isn't
authoritative CSP proof, and SOP failure only proves the outer page can't read the inner
frame. The scripts also exit 0 when CryptPad is unreachable (SKIP), which can false-pass
in automation. Real editor create/edit/save/reopen was NOT asserted by script (only
screenshotted). The build's tests must assert editor-specific readiness and never treat
"unreachable" as pass.

## 7. Security invariants

1. Origin isolation: `workspaceOrigin` ≠ app origin (parse + use). Editor cross-origin.
2. Pad content + session key never leave E2EE: the document is stored E2EE in Matrix; the
   session key is sealed in an E2EE Matrix event; both reach only the opaque-sandbox
   wrapper via the narrow protocol, never a non-E2EE event or a log.
3. Bridge containment (§2): opaque sandbox, narrow schema, vendored+pinned bridge.
4. Revocation: app owns the key; removal rotates/deletes it + forces reload.

## 8. Out of scope

CryptPad accounts/teams, MS-format fidelity guarantees, per-pad ACL beyond
membership-via-E2EE, the CryptPad instance's own hardening (its ATO track).

## 9. Codex verdict + live-validation gates (before production approval)

**Verdict:** proceed with an Integration-API **prototype**; do NOT treat the spike as
production architecture approval. The storage/session separation is sound; these remain
design + live blockers to clear against a deployed, version-pinned instance:

- Integration API create / edit / save / **close / reopen** for pad, sheet,
  presentation, form.
- OnlyOffice-backed sheet + presentation import/export fidelity.
- Two simultaneous clients converge on one key/session; **cold reopen after all users
  leave** and the generated key is deprecated; **concurrent cold opens CAS** to one key.
- Durable encrypted Matrix-media storage: full-Blob save latency, retry, failure, crash
  recovery; manual save + unsaved-change-on-navigation handling.
- **Adversarial revocation** (a removed client that deliberately keeps the old session
  alive).
- The opaque wrapper sandbox + restrictive CSP against a deliberately malicious bridge.
- Exact production HTTPS domains, proxy paths, WebSocket, COEP/CORP, app CSP, browsers.
- Secure **view-only** behaviour using the API's separate view key.

## 10. Open assumptions

- Anonymous editing is enabled on the instance (or the app supplies a service identity).
- The pinned `cryptpad-api.js` version's contract matches this design (re-verify per
  CryptPad bump).
