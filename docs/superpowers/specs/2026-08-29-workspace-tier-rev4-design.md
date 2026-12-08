# Workspace Tier — access-controlled documents (rev.5)

**Date:** 2026-08-30 (rev.5)
**Status:** BUILT — rev.6, reconciled with what actually shipped
(`feat/workspace-tier`). Codex reviewed the design through round 4 and the
implementation through rounds 5–8; §2.5 records what those rounds CHANGED, so
this document describes the system as built rather than as proposed.
**Supersedes:** `2026-08-16-cryptpad-workspace-tier-design.md` (rev.3) for **custody,
authorization and surface**. rev.3's embedding model, bridge containment and deploy
findings carry over unchanged (§3).

---

## 0. How this design was reached

- **rev.3** keyed documents via Matrix E2EE — the CryptPad session key sealed in a
  megolm event, the document an encrypted Matrix attachment.
- **rev.4** replaced that with access-controlled documents in a custody gateway, on the
  grounds that neither approved decision requires operator-blind storage (§1).
- **rev.4a/b** — Codex rounds 1 and 2. Round 1 found the authorization model unsound:
  state _readability_ does not prove membership (a user who left reads state-as-of-leave),
  and an unvalidated grant state event could be forged by any room moderator. Both fixed.
  Round 2 passed the corrected model.
- **rev.5 (this)** — the sharing requirement changed: **the owner must not have to be a
  member of a room to share into it**, and sharing must support link, whole-server, and
  **group** audiences. A Matrix state event must be sent by a joined member, so the
  owner-sent grant of rev.4b cannot express any of that. Grants move into the gateway as
  an ACL with several principal kinds. Matrix cannot express groups at all, so group
  membership comes from the IdP.

**What survives from the Codex rounds and still binds rev.5:** authorization is current
`membership === "join"` via `canAccessAsUser`, never state readability; key release AND
every write authorise with `{ fresh: true }`; a cached grade must never authorise either.

**What rev.5 knowingly gives up:** "no parallel ACL." rev.4 chose room grants precisely
to avoid a second permission system. The new sharing requirements cannot be met inside
Matrix, so the gateway now owns an ACL. This is a deliberate trade, not an oversight.

## 1. The posture this is built to

- **`docs/data-at-rest-posture.md`** (Accepted 2026-07-05): _"PROTECT at rest, not store
  nothing — CUI at rest must be encrypted + access-controlled, not absent."_ Encrypted
  and access-controlled. Not operator-blind.
- **`docs/crypto-recovery-and-archival-decision.md`** (Decided 2026-07-04): pure E2EE is
  incompatible with the Federal Records Act, so a transparent compliance archival member
  decrypts room content into a retained archive.

These establish that operator-blindness is **not required**. They do **not** approve
operator-held plaintext transitively: the archival decision deliberately kept E2EE
intact and explicitly rejected silent escrow, and a gateway holding every document's
plaintext and session keys is a different posture from a declared room member receiving
megolm keys. **It needs its own AO sign-off as a separate trade.**

CryptPad's collaborative session remains end-to-end encrypted between participants
either way. What moves is custody of the key and document, not the wire.

## 2. Model — user-owned documents, gateway ACL

A document is a **user-owned object in gateway custody**. Access is an **ACL held by the
gateway**, evaluated per request.

```
document:  { docId, ownerMxid, kind, title, lifecycle, createdAt, updatedAt }
acl row:   { docId, principal, capability }
capability: "view" | "edit"
```

`view` maps to the Integration API's separate **view key**; `edit` to the session key.
The owner is implicit and always `edit`; the owner need not be a member of anything.

### Principal kinds

| Kind             | Value                 | Evaluated by                                                   |
| ---------------- | --------------------- | -------------------------------------------------------------- |
| `user`           | an MXID               | ticket's verified user id                                      |
| `room` / `space` | a room id             | `acl-bridge.canAccessAsUser` — current `membership === "join"` |
| `domain`         | a server name         | the domain half of the verified MXID                           |
| `idp-group`      | a **stable** group id | the caller's groups, resolved from the IdP (§2.2)              |
| `link`           | a share token         | a valid token **plus** an authenticated caller (§2.3)          |

Everything except `room`/`space` is a gateway-local fact. `room`/`space` still defers to
Matrix, so rooms remain a first-class audience without being the only one.

### 2.1 Evaluation

On every open, the gateway evaluates the verified caller against the document's rows and
takes the **highest capability granted by any matching row**:

1. `ticket.userId === ownerMxid` → `edit`.
2. `user` row matching the verified MXID.
3. `domain` row matching the MXID's server name.
4. `room` / `space` row where `canAccessAsUser(userId, docId, roomId)` allows.
5. `idp-group` row intersecting the caller's resolved groups.
6. `link` row where the caller presented the matching share token AND is authenticated.

No match → denied.

**Key release AND every write authorise with `{ fresh: true }`.** Every cacheable check
— room membership and IdP groups both — is re-read. Cached grades serve listing only.

Freshness on release alone is insufficient: a client holding a live edit session would
otherwise keep calling `PUT /workspace/docs/:docId` after its access was revoked. Session-key
rotation can cut off live collaboration, but only the gateway can stop persisted writes,
so **every save re-authorises `edit`**.

**Failure is never denial.** `acl-bridge`'s doctrine is explicit: a homeserver that did
not answer has not said no, and collapsing the two signs users out. The same holds for
the IdP. An unreachable homeserver or IdP produces a **retryable 503**, never a denial —
callers can retry a throw and cannot retry a `false`.

### 2.2 IdP groups

Matrix has no group primitive. Spaces are user-created room hierarchies, not org
structure. Group membership therefore comes from the IdP.

**The MXID localpart is NOT the IdP subject, and deriving one from the other is
forbidden.** Synapse keeps a distinct external subject (`subject_claim` /
`subject_template`) separately from `localpart_template`; a localpart may come from
`preferred_username`, an email local part, a login name, or the user's own choice, and
may be normalised, suffixed after a collision, and is frozen after first login.
`allow_existing_users` additionally binds OIDC logins to pre-existing accounts. Synapse's
own admin API exposes `external_ids` precisely because the MXID and the external identity
are separate facts.

`whoami` proves only that a token belongs to an MXID — `acl-bridge/src/verify-token.ts`
returns nothing else. So a password account, an admin-created account, a bot, a guest or
a migrated pre-SSO account could take a localpart colliding with a real IdP subject and
inherit that subject's group grants. A localpart heuristic is an impersonation channel.

**Resolution:**

1. Groups resolve ONLY from a **verified external subject** `{issuer, subject}` obtained
   from an authoritative source — never inferred from the MXID.
   1b. **The subject must be immutable and never reassigned** — OIDC `sub`, not a username
   or email. A deployment that configures Synapse's `subject_claim` / `subject_template`
   to a mutable claim reopens the impersonation channel by a slower route: an IdP-side
   rename, or a delete-and-recreate, makes the same external id refer to a different
   human later. This is a **deployment invariant the design depends on** (§7.11), not a
   preference.
2. **An account with no verified external subject never matches an `idp-group` row.**
   Password, admin-created, guest, bot and appservice accounts therefore cannot inherit
   group grants. Fail-closed, and stated as invariant 7.10.
3. The subject's groups are then queried from the IdP, cached with a short TTL, and
   re-read fresh for any release or write. The IdP must also confirm the subject is
   **active/enabled**: a disabled or deleted IdP user holding a still-valid Matrix token
   must stop matching `idp-group` rows immediately.
4. Subject resolution, group resolution and the release or write are ONE request-local
   evaluation with no cache between the steps. A bounded TOCTOU remains — normal for
   external authorization — and the plan should re-read `identity-link` after group
   resolution and retry if the binding changed.

**Recommended shape — a narrow `identity-link` service.** Synapse's authoritative
`external_ids` requires an admin credential, and `workspace-gateway` must not hold one:
`acl-bridge`'s doctrine is that a service holding no privileged token grants an attacker
nothing on compromise. So the admin credential is isolated in a small single-purpose
service exposing exactly one question:

**It must be a SEPARATE PROCESS, not a library.** `acl-bridge` and `board-identity` are
in-process libraries (`main: dist/index.js`, no HTTP server) — the narrow-question
_doctrine_ comes from them, but their _shape_ is wrong here. A library would load the
admin credential into `workspace-gateway`'s own process, which is precisely the blast
radius this split exists to remove. The deployment shape to copy is `jam-sync` /
`design-gateway`: a standalone service with `main.ts`, its own env, and its own gate.

```
POST /identity-link   { mxid }  →  { issuer, subject } | null
```

**It is a privileged internal service, not a casual lookup API.** `POST` with a body, so
MXIDs stay out of internal HTTP logs and the natural implementation is not an enumeration
endpoint. No list, search or wildcard. Service-to-service authentication (mTLS or signed
requests) with `workspace-gateway` as the only permitted caller. Strict rate limits that
make bulk enumeration noisy, and per-MXID audit that records lookup metadata without raw
subjects.

The `{issuer, subject}` it returns is itself sensitive: a stable external identifier that
correlates a Matrix account to an IdP record. A compromised `workspace-gateway` with a
freely queryable `identity-link` could map every MXID it can observe to an IdP subject
and then probe group membership with its own IdP client credential. That is not a worse
confidentiality class than total gateway compromise — the gateway already holds document
custody — but it is additional directory leakage, and the controls above exist to bound
it.

**DECIDED 2026-08-30 (Tomas): approved.** `identity-link` is a component of this design,
not a proposal. It is the ONLY holder of a Synapse admin credential in the workspace
tier, it answers only this one question, and it never returns anything else about a user.
Its accreditation obligations — scoping, rotation, audit — are recorded in §9.1.

`identity-link` inherits the same denial-vs-failure doctrine: unreachable means a
retryable error, never `null`. Returning `null` on a failed lookup would silently strip a
real user's group access, which is a denial nobody decided.

**Alternatives considered.** Minting the workspace ticket from a directly validated OIDC
token and carrying `{mxid, issuer, subject}` in it is cryptographically cleaner, but the
current SSO flow exchanges a loginToken for a Matrix token and retains no OIDC token —
keeping one would put a second credential in the browser, contrary to the IL-4 posture.
OIDC-native Matrix (MAS / MSC3861) would make the access token introspectable for its
subject with no admin credential anywhere; that is the best long-term answer and is not
in this build. Revisit if MAS lands.

**Consequence: the IdP becomes a hard runtime dependency of the workspace tier**, not
merely the authentication path. Standing up Keycloak stops being a dev convenience and
becomes a prerequisite.

**IdP failure is evaluated per principal, not globally.** Group resolution is attempted
only when it could change the answer: if a `user`, `domain`, `room` or `link` row already
grants the needed capability, an IdP outage is irrelevant and the request succeeds. Only
when no non-group row suffices AND a group row could be decisive does an unreachable IdP
produce a retryable 503. An outage must never turn into a blanket denial for users whose
access never depended on groups.

This does leak a little ACL shape — a 503 tells the caller a group grant might be
relevant. That is metadata, not document access, and is accepted. Two consequences for
the plan: the error body is a **generic** "authorization unavailable", never specific
about which principal kind was consulted; and the gateway must NOT "normalise" by
querying the IdP when it doesn't need to, which would turn an optional dependency into a
global availability dependency.

### 2.3 Link sharing

A link share is a **separate high-entropy share token**, never the `docId`. `docId`
appears in URLs, listings and logs, and rev.4's invariant that authorization must not
depend on its secrecy is retained. The token is independently revocable, and revoking it
does not disturb any other row.

A link share still requires an **authenticated** caller — "anyone signed in with the
link," never anonymous. Note honestly what that is worth: it adds auditability and
excludes the anonymous internet, but where any user can register it is not much stronger
than the token alone **unless a domain restriction is mandatory**.

Any `domain` restriction belongs to the **link row itself** and is evaluated atomically
with it. It must never be satisfied by an unrelated `domain` row, which would let two
independent grants combine into a capability neither conferred.

**Token placement:** the token travels in the URL **fragment** or a one-time landing
flow, and reaches the gateway in a body or header — never in a path or query string. The
workspace surface sets `Referrer-Policy: no-referrer` so it cannot leak to CryptPad's
origin, proxy logs, analytics or a support screenshot.

**Link sharing is deployment-gated and defaults OFF.** It is the classic CUI leak path
and some deployments will forbid it outright; that is an AO decision, not a UI toggle
(§9.4).

### 2.4 Revocation

Deleting a row denies the next request — immediate, because releases and writes both
authorise fresh.
Session-key rotation remains available to cut off an already-live editing session, which
no authorization check can reach.

The rev.4b question of what happens when an owner leaves a room **dissolves**: owners
are never required to be members, so departure changes nothing.

### 2.5 What the implementation reviews changed (rounds 5–8)

The design above is what was proposed. Reviewing the BUILT code changed five
things, and the code is the authority where they differ:

1. **A link grants `view` only.** An edit link would have to carry its token on
   every save and every session-key registration, widening where the secret
   travels for the riskiest audience there is. The gateway refuses
   `capability: "edit"` on a `link` principal, and so does the in-memory fake.
2. **`?room=` requires membership of that room.** Filtering a document list by
   room, having authorised only the DOCUMENT, let a caller who could see a
   document by some other route (a `domain` grant, say) learn it was shared into
   a room they are not in. An association oracle over room metadata. The route
   now gates on a fresh `isJoined` first.
3. **Opening grades TWICE.** `authorize` stops as soon as the requested level is
   satisfied, so grading an open at `view` under-reports a caller whose group row
   grants `edit` — a read-only editor for someone entitled to write. But grading
   only at `edit` makes the IdP decide whether a plain `domain:view` row can open
   at all, so an outage withholds access that never needed it. So: establish
   access at `view`, then ATTEMPT the upgrade, keeping `view` when it cannot be
   determined. A DEFINITE denial from the second pass wins — it is fresher, and
   discarding it would release a key to someone whose access was just revoked.
4. **Grant and revoke parse separately.** They disagree about exactly one thing —
   a grant MINTS a link token, a revoke names an existing row by its stored hash
   — and a shared boolean left them one edit apart. Revoking used to re-mint,
   delete a row that never existed, and report success while the live link kept
   working.
5. **Two endpoints the design did not have.**
   `POST /workspace/docs/:docId/session-key` registers the key CryptPad generates
   at `onNewKey`, compare-and-swapping so concurrent cold opens converge on one
   key rather than forking; setting it requires `edit`, because it is a write.
   `PATCH /workspace/docs/:docId` renames and archives, owner-only — an `edit`
   grant is permission over a document's CONTENT, not its identity or existence.

Also: Keycloak group resolution requires the subject to be `enabled === true`,
not merely `!== false`. A missing or non-boolean value means we did not get an
answer we understand, and "could not confirm this account is active" must not
read as "it is active".

## 3. Carried over from rev.3 unchanged

None of this depended on key custody:

- Integration API (`window.CryptPadAPI` via `/cryptpad-api.js`); `document.url` +
  `document.key`; `onNewKey` compare-and-swap; `onSave` write-back; the separate view key.
- Editor in a nested cross-origin iframe on `workspaceOrigin` ≠ app origin.
- The bridge in an app-served **opaque-sandbox** iframe (`sandbox="allow-scripts"`
  WITHOUT `allow-same-origin`), the narrow validated postMessage protocol, the vendored +
  SRI-pinned `cryptpad-api.js`, and the documented residual trust in it.
- The deploy section — two origins, `ENABLE_EMBEDDING` decree, OnlyOffice for
  sheets/slides, CSP, version pinning (rev.3 §3).
- The test-rigor notes (rev.3 §6), still binding.

**Retained code:** `src/workspace-host/`, `packages/contracts/src/workspace/`, and the
`CryptPadAPI` wiring. rev.5 replaces storage and authorization beneath them.

## 4. `workspace-gateway`

rev.1's gateway was rejected for trying to **reverse-proxy CryptPad** (two origins, no
sub-path, WebSocket). This gateway does not proxy CryptPad — the editor still loads from
CryptPad's own origin. It is a **custody + authorization API**, so those objections do
not apply. Its precedent is **jam-sync**, not forge-gateway.

Two services, deliberately split so only the smaller one is privileged:

| Service             | Holds                                              | Answers                            |
| ------------------- | -------------------------------------------------- | ---------------------------------- |
| `workspace-gateway` | a Matrix service account, an IdP client credential | custody + authorization            |
| `identity-link`     | **the Synapse admin credential — the only one**    | `mxid → {issuer, subject} \| null` |

| Concern          | Shape                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------ |
| Auth             | Matrix bearer → whoami → discard → short-lived HMAC ticket (ADR-1)                         |
| Authorization    | the §2.1 evaluation; sole authorization point                                              |
| Room grading     | `bridge.canAccessAsUser` with the SERVICE token                                            |
| Group resolution | IdP query by subject, short TTL, fresh on every release and write                          |
| Storage          | Postgres + object store; documents **encrypted at rest**                                   |
| Credentials      | a service Matrix account (jam-sync pattern) + an IdP client credential; never a user token |
| Gating           | self-gating package, outside the root toolchain (`test:standalone`)                        |

Endpoints (shapes fixed by the plan):

- `POST /workspace/_gateway/session` — mint a ticket from a Matrix bearer.
- `POST /workspace/docs` — create.
- `GET  /workspace/docs` — the caller's visible documents. `?room=<id>` filters to
  what is shared into that room, and requires the caller to be JOINED to it (§2.5).
- `GET  /workspace/docs/:docId` — content + the key for the granted capability.
  Graded fresh, and twice (§2.5).
- `PUT  /workspace/docs/:docId` — `onSave` write-back. Re-authorises `edit` on
  EVERY write, so a revoked client cannot keep saving from a live editor.
- `PATCH /workspace/docs/:docId` — rename / archive. Owner only.
- `POST /workspace/docs/:docId/session-key` — register CryptPad's generated key,
  compare-and-swapped. Requires `edit`.
- `POST|DELETE /workspace/docs/:docId/acl` — manage rows. Owner only.

## 5. Surface — the global tile

The registry **already reserved** Workspace as `surface: "activity"`, the class Git
occupies, with a multi-surface hub layout designed for it. rev.3 changed it to `"room"`
only because pads had become room artifacts. rev.5 restores it.

- **Workspace hub** (`ActivityHub`) — everything you can see, in one place: your
  documents and everything shared with you by any principal kind. Create, open, rename,
  archive, and manage sharing.
- **Room Activities panel** — documents with a `room` row for this room, alongside
  boards and designs.
- **Sharing UI** — a Drive-shaped panel: people, rooms/spaces, groups, whole-server, and
  link (when the deployment allows it), each at view or edit.

Listing is a gateway query. Unlike rev.4 there is no Matrix state to enumerate from
sync, so the hub's list is one authenticated call.

## 6. Data layer

| Removed (rev.3 room-scoped)           | Added                                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `listWorkspacePads(roomId)`           | `listWorkspaceDocs()`                                                                                                        |
| `putWorkspacePad(roomId, content)`    | `listWorkspaceDocsForRoom(roomId)`                                                                                           |
| `putWorkspaceDocument(roomId, bytes)` | `createWorkspaceDoc(kind, title)`                                                                                            |
| `getWorkspaceDocument(roomId, ref)`   | `openWorkspaceDoc(docId)` → content + key + capability                                                                       |
|                                       | `saveWorkspaceDoc(docId, bytes)`                                                                                             |
|                                       | `listWorkspaceAcl(docId)` / `grantWorkspaceAccess(docId, principal, capability)` / `revokeWorkspaceAccess(docId, principal)` |

`WorkspacePadContentDTO` is replaced by `WorkspaceDocDTO` + `WorkspaceAclEntryDTO`;
`sessionKey` and `docRef` leave the DTOs entirely. The E2EE fail-closed check in
`putWorkspacePad` is deleted with the method. Contract parity across all three layers;
the in-memory layer keeps create/list/share/open unit-testable against a faked
`CryptPadAPI` and a faked IdP.

## 7. Security invariants

1. **Origin isolation** — `workspaceOrigin` ≠ app origin; editor cross-origin; bridge in
   an opaque sandbox (rev.3 §2, §7.1, §7.3).
2. **The gateway is the sole authorization point.** No client-side grading; the UI's view
   of who can see a document is advisory and never enforcing.
3. **The browser holds no gateway credential** beyond a short-lived, audience-bound
   ticket. App-origin JS _does_ handle document bytes and the key on their way to the
   wrapper (`src/components/workspace/workspace-client.ts`, unchanged from today) — the
   opaque sandbox contains the **bridge** from the app's Matrix credentials, it does not
   hide the key from app JS.
4. **The gateway holds no user token.** Membership grading uses the service token; the
   user's bearer is discarded immediately after whoami.
5. **Documents are encrypted at rest.**
6. **Key release AND every write authorise fresh.** Membership, subject and group reads
   are re-read per release and per save; cached grades serve listing only.
7. **Failure is never denial.** An unreachable homeserver or IdP is a retryable error,
   not a `false` (`acl-bridge` doctrine).
8. **The share token is not the `docId`.** Authorization never depends on `docId` secrecy.
9. **ACL writes are owner-only**, enforced at the gateway against `ownerMxid` — and
   additionally reject any principal that cannot be evaluated safely: an unverified IdP
   subject, a guest/bot/appservice MXID for an `idp-group` row, a malformed domain, a
   weak link token, or an `edit` link grant where deployment policy forbids one.
10. **No verified external subject, no group access.** An account without an
    authoritative `{issuer, subject}` never matches an `idp-group` row (§2.2). The MXID
    localpart is never used to infer a subject.
11. **Identifiers used in authorization are immutable.** The external subject is OIDC
    `sub` or equivalent; `idp-group` rows store stable group IDs, never display names or
    paths. A mutable identifier in either position is an impersonation channel on a delay.
12. **`identity-link` is reachable only from `workspace-gateway`**, over authenticated
    service-to-service transport, with no enumeration surface and per-lookup audit.

### Accepted, deliberate losses

- **Operator-blind storage.** The gateway and its operator can read documents. §1's
  decisions permit this; they do not pre-approve it. AO sign-off required.
- **"No parallel ACL."** The gateway owns a permission model beside Matrix's. Rooms
  remain one audience among several rather than the mechanism.
- **A hard IdP dependency** for `idp-group` audiences (§2.2).

**Records posture improves.** Documents in an enumerable custody store with an explicit
ACL are tractable for retention, FOIA and legal hold — and "who could reach this document
on date X" becomes an answerable query rather than an archaeology exercise across megolm
history. §9.6 makes that a requirement rather than a side effect.

## 8. Out of scope

CryptPad accounts/teams, MS-format fidelity guarantees, the CryptPad instance's own
hardening, a comment-only capability tier, and migration of existing rev.3 pads — the
whole tier lives on `feat/workspace-tier` and has never been merged to `main`, so there
is no deployed data to migrate.

## 9. Open questions

1. **`identity-link`'s admin credential — DECIDED, with obligations outstanding.**
   Approved 2026-08-30. Remaining, for the plan and the accreditation package: how the
   credential is scoped and rotated; that `identity-link` is network-reachable only from
   `workspace-gateway`; that every lookup is audited; and confirmation that Synapse offers
   no narrower grant than full admin for reading `external_ids` (if it does, use it). If
   MAS/MSC3861 later lands, `identity-link` should be retired rather than kept.
2. **Group cache TTL, and IdP outage behaviour.** Fresh-on-release-and-write means an IdP outage
   makes group-shared documents unopenable. Is that acceptable, or does a bounded grace
   window need AO approval? Failing open is not on the table.
3. **Nested / transitive groups.** Keycloak supports group hierarchies. Does a grant to a
   parent group imply its children?
4. **Does link sharing survive AO review at all?** Specced as deployment-gated and
   default-off; it may be forbidden outright.
5. **Capability tiers.** `view`/`edit` map cleanly onto CryptPad's view key vs session
   key. Is a comment tier wanted, and does CryptPad express one?
6. **Records queryability.** "Who could access this document on date X" requires ACL
   history, not just current rows. Is an append-only ACL audit log required for the
   records posture, and for how long?
7. **`resolveWorkspaceOrigin`** enforces app-origin isolation for the CryptPad origin.
   The gateway needs its own origin and its own validation.
8. **Save churn.** `onSave` fires per edit; debounce, retry and crash recovery need
   concrete numbers (raised in rev.3 §9, still open).

## 10. Live-validation gates

rev.3 §9's gates remain binding, minus those specific to E2EE Matrix-media storage, plus:

- Ticket mint → authorize → open → save → reopen against a real Synapse, a real
  Keycloak, and a version-pinned CryptPad.
- Each principal kind granted, then revoked, then confirmed denied on the next open —
  including adversarial revocation against a client holding a live session.
- A caller matching **no** row is refused at the gateway, not merely hidden in the UI.
- Homeserver, IdP and `identity-link` down each produce a retryable error, never a denial
  and never an open — and an outage of any of them must NOT deny a caller whose access
  came from a row that did not need it.
- A password-only / admin-created / bot / guest account whose localpart collides with a
  real IdP subject is refused every `idp-group` row. Asserted against a real Synapse, not
  only in unit tests.
- A share token is unguessable, independently revocable, and useless to an
  unauthenticated caller.
