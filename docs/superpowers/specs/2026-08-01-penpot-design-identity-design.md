# Penpot design-engine identity & trust model

**Status:** Design (steps 3–5 of the auth/identity work). Branch `feat/design-identity`, stacked on `feat/design-engine-ingress`. **Revision 9 — narrow data-plane mediation.** Revisions 1–4 explored a control-plane-only approach that patched Penpot natively; after three non-converging review rounds it was judged wrong and abandoned. Rev 5 introduced this gateway; Codex's first review of it called the pivot "genuinely simpler" and "a much better security boundary" and returned refinements. Rev 6 folded those; rev 7 recorded the P1-3 decision (the `update-file` cross-file-media leak closed by a **bounded backend fix at the media-copy**, not a gateway payload scan). **Rev 8** folded the human review of rev 7 (nine gateway-contract findings). **Rev 9** folds Codex round 5 plus four parallel code investigations: the canonical grant-fingerprint encoding and the fresh-grade API acl-bridge must gain (its two remaining P1s), a BLOCKER where a file-local profile fails `get-file`/`update-file` and its chosen fix, `broadcast` denied rather than root-pinned, upload binding corrected to the real freshness facts, the asynchronous reality of the asset shim, and the finding that the embed does not yet open the WebSocket at all. Codex's verdict on rev 8: "the gateway/admission/asset/WS architecture now holds." Git history holds revs 1–4.

**Goal:** A Matrix user edits a design board with no separate login, scoped to exactly that board and exactly the capability Matrix grants, enforced live — with authorization concentrated in **one gateway the design service owns**, not spread across a fork-wide Penpot patch.

---

## Implementation status (2026-08-02)

Rev 9's design is now **built**. What is verified, and how:

| Piece                                                                                                           | Where                                              | Verified by                                                                                               |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Gateway security modules (ticket, grant fingerprint, policy, scope, authorise, scope-context)                   | `design-gateway/src/`                              | 114 unit tests                                                                                            |
| **WebSocket mediation** — per-frame board scope, credential injection, fixed subprotocol, live-revocation close | `server.ts`, `ws-scope.ts`                         | 15 classifier tests + 6 real-socket integration tests (incl. revocation)                                  |
| Composition root — grading, deterministic board→file (UUIDv5), signing, provisioning clients                    | `main.ts`                                          | typecheck + build; wiring                                                                                 |
| **Signed scope context verified in Penpot** (media-copy board-scope enforcement)                                | fork `app.http.design-scope`, `binfile/common.clj` | **cross-language interop**: a token minted by the TS gateway verifies in Clojure; 8 tests / 17 assertions |
| Internal provisioning (provision/admit/media-owner)                                                             | fork `app.http.design-admin`                       | full backend wiring compiles                                                                              |
| Per-instance ticket transport shim (fetch + WebSocket)                                                          | fork `app.embed.transport`                         | clj-kondo clean; behavioural verification needs the live editor                                           |
| **Topology — nginx routes exclusively through the gateway**                                                     | `deploy/docker-compose.design.yml`, `nginx.conf`   | `docker compose config` proves `penpot-backend` is off the edge network; `nginx -t` passes                |
| Capture-driven compatibility (not a generic forwarder)                                                          | `capture.test.ts`                                  | 4 tests                                                                                                   |
| Deployment gate incl. live gateway-chokepoint                                                                   | `deploy/design-gate.sh`                            | script; runs the full topology                                                                            |

**Release-boundary criteria** (the gate the human set — closed until all four hold live through the final topology):

1. **nginx routes exclusively through the gateway** — DONE and structurally verified (backend off the edge network; `design-gate.sh` PROPERTY C probes it live).
2. **Penpot verifies the signed scope context** — DONE, cross-language interop proven.
3. **Asset transport is mediated** — gateway-side ownership check DONE; browser→gateway ticket delivery built (transport shim + `getTicket` wiring); **end-to-end asset rendering needs the live editor to confirm**.
4. **Both hard gates pass live through the final topology** — the _mechanisms_ (file-scope isolation, live revocation, on RPC and WS) are unit-proven; the **live end-to-end run requires building the three images and a homeserver** (`design-gate.sh` runs it when configured, SKIPs loudly otherwise).

**What remains before the boundary opens:** build the three images (`design-gate.sh --rebuild`), stand the tier up against a dev homeserver, and run the hard gates + a browser smoke of the editor (asset rendering, a mutation, a live revocation). Linked libraries (`get-file-libraries`) ship denied — an explicitly unsupported initial feature. The host app (board-kit) must pass `ticketFor` into the design engine to activate the shim.

---

## 1. Decision

**Narrow data-plane mediation.** The design service is a **gateway** that fronts Penpot's file data-plane — RPC, WebSocket, and assets. It authorizes every call in one place against a Matrix-derived grant, then forwards to a private Penpot, passing document payloads through unchanged. It never re-implements Penpot's ~154 methods or its document/reconciliation semantics — it **gates access** to them. Enforcement is a small **default-deny policy table** over the editor's _observed_ protocol, not fork-wide completeness.

This is jam-sync's proven pattern (ticket mint → terminate → grade against Matrix → private upstream → close on revoke) applied to Penpot. The difference from jam: jam owns its document store and gates its own frames; here the gateway forwards to Penpot's store, gating access without owning semantics.

**Four** backend fixes are kept because they are **independently necessary** regardless of this boundary — the transit auth-bypass fix (already committed, fork `688bc0a`), the unauthenticated `subscribe-file` fix, source-media authorization on `update-file`'s cross-file copy, and a file-local viewer team so admission actually works (all §9). They are defense in depth behind the gateway, not the primary boundary.

## 2. The boundary (formalized from review)

1. The browser receives a short-lived, board-scoped **Chat design ticket** — never a Penpot session or credential.
2. The gateway **terminates** the ticket, rechecks **capability / grant-freshness / expiry** against the live grant (§11.1), and **injects the mapped Penpot identity upstream** (the gateway holds the Penpot credential server-side).
3. Transport: HTTP carries the ticket in an **`Authorization`** header; WebSocket carries it as a **subprotocol** (jam's non-URL mechanism).
4. Penpot stays **private** — reachable only through the gateway. **This requires a change to step 2 (Codex-r4-1):** the current `deploy/nginx.conf` routes `/design-assets/api`, `/ws`, and `/assets` _directly_ to `penpot-backend`; those upstreams must be **repointed to the gateway**, and only the gateway may have network reachability to `penpot-backend` (a compose-network change: `penpot-backend` off the `edge` network, on a gateway-only network). Network isolation alone is not enough — nginx is itself a public path that currently goes around the gateway.
5. **Default deny everything.** Only calls the embedded editor actually issues are explicitly allowed.
6. Each allowed call has a **reviewed scope extractor or ownership resolver**; calls that would return cross-file data are **denied or filtered**.
7. WebSocket permits **only the scoped file's collaboration topics** and **closes on revocation or expiry**.
8. Asset access **resolves ownership before forwarding**, serves **private, `no-store`**; opaque media IDs are **not** authorization.
9. The gateway passes document **payloads through unchanged** and **never** implements reconciliation or Penpot document semantics.

## 3. The Chat design ticket

Modeled on jam's ticket. A signed, stateless bearer token carrying `{iss, aud, typ, userId, boardId, root: fileId, capabilities: #{…acl-bridge caps}, grantFingerprint, mappingVersion, exp}` (the last two per §11.1 — a fingerprint of the derived Matrix grant and the board→file mapping's own version, **not** an invented counter), HMAC-signed with a rotated key of adequate entropy; `iss`/`aud`/`typ` are checked on every use so a ticket can't be confused with another token (Codex-r4-P2-8). It is a **replayable bearer credential**: a stolen ticket impersonates the user until `exp`, so `exp` is short (a **hard maximum TTL**), the WS subprotocol value and `Authorization` header are **redacted from gateway/proxy logs**, and continuous re-grading (§4) bounds post-revocation use.

**Mint (Codex-r4-P1-6):** `POST /design/ticket` — the client supplies **only `boardId`** and its Matrix bearer (presented once, as in jam's mint). The gateway resolves `board → root` and derives `capabilities` + the grant **fingerprint** and **mapping version** (§11.1) from the `acl-bridge` grant, **binds them server-side, then signs**. The client cannot request a `root` or capability it wasn't granted. Re-grading verifies the board/root binding still holds.

Presented on **every** HTTP request (`Authorization: Bearer <ticket>`) and on the WS handshake (`Sec-WebSocket-Protocol`). Not a Penpot credential; useless against Penpot directly (Penpot is private and speaks its own auth).

## 4. The gateway request pipeline (HTTP)

Every proxied HTTP request runs, in order — a **deny at any step is a deny**:

1. **Terminate ticket:** verify signature + `exp`; reject expired/forged (fail closed).
2. **Re-grade (freshness — Codex-r4-P1-2, mechanism per §11.1):** re-derive the grant and compare its **fingerprint** and the **mapping version** to the ticket's. **Mutating and subscribe requests bypass the cache** (forced re-derivation); reads may use `acl-bridge`'s TTL cache. **Gate 2 is therefore precisely** (§12): _the next request or frame the gateway processes after it derives the revoked grant fails._ This is a clean gateway decision point, not an atomic Matrix+Penpot transaction; an already-in-flight upstream mutation may still commit (§12 states the boundary). fail-closed-on-denial / retryable-on-outage throughout.
3. **Policy lookup (default deny):** the request's `(method)` must be in the **policy table** (§5); otherwise 403. This is the security core, not a generic forward.
4. **Scope + capability:** run the entry's **scope extractor** to get the target file id and any **source/owned resource** ids; every one must resolve (ownership resolver) to a file within the ticket's `root` scope. The method's **required capability** must be ⊆ the ticket's capabilities. Cross-file inputs (media clone sources, upload sessions) are resolved and checked here, not just the target.
5. **Inject identity:** attach the gateway's server-side Penpot credential for the mapped profile (§6); strip any client-supplied Penpot auth. The browser's ticket never reaches Penpot.
6. **Forward** to private Penpot; **stream the response body through unchanged**.
7. **Response filter:** if the entry is marked cross-file-returning (e.g. library metadata), filter the response to in-scope ids, or the entry is instead **denied** at step 3. Output-side, per the entry's declared filter.

**"Pass payloads unchanged" has one proven exception, closed in the backend (Codex-r4-P1-3, decided).** `update-file`'s change payload can embed a **cross-file media reference**, and Penpot, processing the changes, _loads that media object from file B and copies it into file A with no source authorization_ (`files_update.clj` → `binfile/common.clj` media-copy). The gateway does **not** scan the payload — that would pull Penpot's evolving `changes` format into the security boundary and recreate the completeness problem the pivot removed. Instead this is a **bounded backend fix at the media-copy, where Penpot holds canonical source ownership** (a third "independently necessary" fix, §9, not the abandoned fork-wide program). The copy must enforce **both**:

1. the acting profile has **native read permission on the source file**, and
2. the **source file equals the gateway-authenticated board scope** — even when the profile legitimately has access to both A and B.

Condition 2 needs the board scope inside Penpot, and it must be **trusted**: the gateway carries scope via a **signed / internal-only upstream context** (part of the injected identity, §6), **never a plain client-forwardable header**. The check reads scope from that context; a request without it (not from the gateway) fails closed on the cross-file copy. Otherwise no document payload is parsed or rewritten — only routing metadata (method, ids) and the response envelope for filtering.

## 5. The policy table & scope extractors

A reviewed, in-code table is the boundary. Each entry:

```
{ method            ; the RPC command / route
  requiredCapability ; ⊆ ticket capabilities to pass
  scopeExtractor     ; request → {targetFileId, sourceResourceIds…}
  ownershipResolver  ; resourceId → owningFileId (for media/upload/etc.)
  responseFilter     ; none | filter-to-scope | (else the method is denied) }
```

Everything not in the table is denied. Entries are grouped: **file reads** (get-file, get-file-fragment, thumbnails…), **the single document mutator** (update-file), **file-owned auxiliaries** (snapshots, media within the file), **narrow context reads** the editor needs (the file's team/profile bits, scoped), and **assets** (§8). Enumeration/search/team-listing methods are **absent** → denied. Media clone / upload-assembly declare their **source** ids in the extractor so cross-file pulls are caught.

### The capability rules (decided, not deferred — review finding 5)

These are the boundary, so they are fixed here rather than left to the plan:

| Class                                                                         | Required capability | Notes                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File reads (`get-file`, fragments, thumbnails, page, libraries-in-scope)      | **`view`**          | The floor for any allowed call.                                                                                                                                                                                             |
| Persisted document mutation (`update-file`)                                   | **`edit`**          | Plus the §9 backend source-media check.                                                                                                                                                                                     |
| Persisted media / upload operations (upload, chunk, assemble, clone-in-scope) | **`edit`**          | They write file-owned bytes; a `view` ticket cannot invoke them.                                                                                                                                                            |
| Snapshot writes                                                               | **`edit`**          | Same reasoning.                                                                                                                                                                                                             |
| **Native Penpot comments**                                                    | **denied outright** | **board-kit owns comments** (shell-owned `CommentStore`, anchors over the engine port). Penpot's comment surface is a _second_, unscoped comment system with its own cross-file reach; it is not needed and is not exposed. |
| Management / lifecycle methods (create/delete file, share links, team admin)  | **denied outright** | These never pass through the _editor_ gateway; board lifecycle is the design service's own control-plane concern (step 6).                                                                                                  |

Every entry names its capability explicitly; a call whose class is not listed is denied by default.

## 6. Penpot identity injection

The gateway maps the Matrix user to **one** Penpot profile (deterministic provisioning, §11) and holds a **server-side Penpot credential** for it — a normal Penpot session/token minted through the existing shared-key management path, kept in the gateway, never sent to the browser. On forward it injects that credential. Penpot sees an ordinary authenticated request from the profile; all _scoping_ already happened at the gateway. Because Penpot is private and the transit auth-bypass is fixed, a forged identity cannot enter Penpot from anywhere but the gateway's injected, real one.

### 6.1 The admission ACL (review finding 1)

Penpot still applies its **native** ACL union to the injected profile, so the profile must actually be admitted to the file or every call 404s. Rev 7 said "no ACL projection," which left this undefined. Resolved:

- On first ticket mint for a board, the design service **idempotently ensures a single `file_profile_rel` row** for `(profile, root-file)` granting **maximal file-local access**. This is an **admission** relation, not a capability projection — it says "this profile may reach this file at all," and **never encodes the Matrix capability**.
- **All capability narrowing stays at the gateway.** `view` vs `edit` is decided per request from the ticket (§5); Penpot's row is deliberately not downgraded on demotion, because it is not the authority and a second copy would have to be kept coherent (exactly the reconciliation/CAS problem the pivot removed). Revocation is enforced by the gateway denying the call — the admission row is irrelevant to a request that never reaches Penpot.
- **The minimal row shape**, exactly Penpot's own `:editor` flags — `is_owner=false, is_admin=false, can_edit=true` (read is implied by row existence; there is no `can_read` column). Owner/admin would force edit regardless of the column and surface destructive UI. Upserted `ON CONFLICT (file_id, profile_id)`; both FKs cascade, so profile/file deletion cleans up automatically.
- **No inherited access.** Provisioned profiles are placed so they hold **no team- or project-level** grant — the service-owned team/project confers nothing. A test asserts the profile's access to the file comes _only_ from the admission row (drop it → the file becomes unreachable even through the gateway), proving inherited access is unnecessary and absent.
- **`can_edit` alone also permits `rename-file`, `set-file-shared`, `delete-file` and `create-share-link`** — there is no column value separating them from normal editing, so the **gateway denies them by method name** (§5). A share link in particular would be a credential outliving the session and escaping the gateway entirely.

**BLOCKER found in the code, and its fix (§9's fourth backend fix).** The admission model does not work as-is: `get-file`, `update-file`, `delete-file`, `get-file-data-for-thumbnail` and the snapshot commands call `teams/get-team` **unconditionally after** the file-permission check, and that resolves through `team_profile_rel` — so a genuinely file-local profile receives **`:team-does-not-exist`** and the two most important methods fail. (Upstream never hits this because file rows are only ever minted for existing team members; there is no test coverage of the file-local case.) Two options were weighed:

- **(a) add a viewer-shaped `team_profile_rel` row** — makes it work, but immediately unlocks `get-teams`, `get-team-members` (every member's email), `get-projects`, `get-project-files`, `get-team-shared-files`, `search-files`. A large deliberate widening whose blast radius lands on any gateway gap. **Rejected.**
- **(b) synthesize a file-local viewer team** — patch the `teams/get-team` fallback to return a features-only team row when the caller already holds file-level read permission. The fork has the exact precedent (`get-org-owner-viewer-team` already synthesizes a viewer-shaped row for a non-member). **Chosen**: it keeps admission genuinely file-local and adds no enumeration surface.
- **Lifecycle cleanup:** admission rows are removed when a board is archived/deleted or a user leaves the room — a control-plane sweep in the design service (detail with step 6's lifecycle work).

### 6.2 Header allowlists, both directions (review finding 3)

Streaming responses "unchanged" must never leak the gateway's upstream credential to the browser. The contract is **explicit allowlists, not blocklists**:

- **Request (client → upstream):** strip **all** client-supplied cookies, `Authorization`, and any internal-context header (§6.3) before forwarding; then attach the gateway's own. Nothing the browser sends can influence Penpot's authentication.
- **Response (upstream → client):** forward only an allowlisted set of headers (content type/length/encoding, cache directives the gateway sets). **Strip `Set-Cookie`, any auth/credential header, redirect `Location`, and every internal-scope header.** A credential that appears upstream must not reach the browser.
- Tested with a **deliberately credential-bearing upstream response** (§12) — an upstream reply carrying `Set-Cookie`/auth must arrive at the client stripped.

### 6.3 The internal scope context — signed (review finding 4)

Rev 7 said "signed / internal-only"; **it is signed.** Network placement is not authentication. The context is a short-lived signed token the gateway attaches for the one backend check that needs board scope (§4, §9), binding: **audience** (this Penpot deployment), **profile**, **root**, **target file**, **method**, **expiry**, and a **request identifier** (single-use, so it cannot be replayed onto another call). Penpot **verifies the signature and every binding** before honouring it, and the gateway **strips any client-supplied version** of the header (§6.2). A request without a valid context fails the cross-file-copy check closed. This is the _only_ scope Penpot is told; every other authorization decision stays at the gateway.

## 7. WebSocket mediation

The gateway proxies the Penpot notifications socket. On the client handshake it reads the **subprotocol ticket**, verifies it, and opens an **upstream** Penpot WS with the injected identity. Then:

Frames are default-denied **in both directions**, each against a **per-frame capability** — not just an inbound file-id check (review finding 6).

**Scope note (from the protocol inventory):** the embed build **does not currently open the WebSocket at all** — `app.embed` never emits `ws/initialize`, and the send path is nil-safe, so today the embedded editor sends and receives no frames. WS mediation is therefore **not on the critical path for the first cut**; it is specified here because presence/collab is the reason to wire it, and the gateway must be ready before that happens. The first milestone ships with the socket unwired and the gateway denying the upgrade outright.

- **Inbound (client → upstream): allowlisted type, pinned file, required capability.** The client's complete send set is exactly four frames: `subscribe-file`, `subscribe-team`, `unsubscribe-file`, `pointer-update` — each carrying a **client-supplied** `file-id`/`team-id`. The gateway allows only `subscribe-file`(root), `unsubscribe-file`(root) and `keepalive` at **`view`**, and `pointer-update`(root) at **`edit`** (presence implies an active editor). `subscribe-team` is **denied outright** — the single-file editor needs no team fan-out. **`broadcast` is denied, not root-pinned (Codex-r5-P2-4):** Penpot's handler publishes it to the _profile_ topic, not a file topic, so a client-supplied `file-id` doesn't determine its destination and "pinned to root" would be meaningless. It stays denied unless a capture ever demonstrates a safe, needed shape. Any frame naming a non-root id, and every unlisted type, is dropped.
- **Outbound (upstream → client): default-deny too.** Only frames for the ticket's `root` are relayed. Upstream **profile / team / system** topics, and any frame naming a non-root file, are **never forwarded to the browser** — dropped at the gateway, not merely unsubscribed. Collaboration data frames for the scoped file forward verbatim (no payload parsing).
- **Live revocation/expiry.** A timer (and each control frame) re-grades capability/revision/expiry; on loss or expiry it **closes** the socket. Read stays open on `edit → view` (collaboration continues, edit-bearing inbound frames start failing); `view → none` closes.
- **Tested adversarially, not by capture alone (finding 6):** the tests **inject forbidden inbound frames** (a non-root subscribe, `subscribe-team`, an edit broadcast on a `view` ticket) **and forbidden outbound frames** (a synthetic upstream frame for another file / a team topic) and assert each is dropped. Capture only records what a well-behaved editor happens to send.

This is the one place that must _understand Penpot's WS control vocabulary_ — a small, reviewed set, captured by the compatibility test (§10). It does **not** implement the collaboration protocol; it filters and forwards.

## 8. Asset mediation

The gateway fronts `/design-assets/assets/*` with **route- and bucket-specific resolvers, not one generic `id → file`** (Codex-r4-P2-10). Penpot exposes several buckets: `/by-file-media-id/:id`, raw `/by-id/:storage-id`, thumbnails, file-data fragments, and **non-file** buckets (fonts, profile, organization assets). Each route gets its own reviewed ownership relation; a **raw storage-object id can be deduplicated/multiply-owned**, so it is authorized **only** if its ownership to an in-scope file is proven, else **default deny**. Non-file buckets the editor legitimately needs (e.g. team fonts within scope) get explicit, narrow entries; everything else denied. Responses are served **`Cache-Control: no-store`, private**, so `view → none`/expiry re-denies the next fetch (no browser-cached read outlives revocation). fs-storage remains mandated (no S3 signed redirects).

### 8.1 How a browser actually authenticates an asset (review finding 2)

The ticket rides an `Authorization` header — but native `<img>`, font, stylesheet, and canvas image loads **cannot set headers**, so the editor's asset loads would either fail or (unacceptably) fall back to a shared cookie or a ticket-bearing URL. Neither fallback is permitted: a cookie is ambient authority across tabs, and a URL-borne ticket leaks through logs, referrers, and history.

**A main-thread JS shim cannot do this — corrected after code investigation.** An interceptor installed by the _host_ page reaches only `window.fetch`. Penpot's asset loads escape it three ways:

1. **Browser-native subresource loads.** `<img src>` (avatars, colorpicker previews), SVG `<image href>` (image fills, strokes, frame thumbnails), and **CSS `url()`** — including the runtime-injected custom-font `@font-face` whose `src: url(…)` points at `/assets/by-id/`, plus four inline `background-image` sites. These are resolved by the browser's fetch stack; no JS patch intercepts them.
2. **Other JS realms.** The web worker (which runs a full WASM thumbnail pipeline and fetches `/assets/...` itself) and the rasterizer **iframe** have their own globals; a top-document patch does nothing for them.
3. **Non-fetch loaders.** Dynamic `import()` and `WebAssembly.instantiateStreaming` don't route through `window.fetch` (frontend-static only, so lower risk).

**What the investigation cleared:** the WASM renderer never opens a socket — the Rust side has no HTTP at all; image and font bytes are pushed in from ClojureScript. The highest-risk case does not exist.

**Resolution — fork-side boot code, not a host shim.** We own the fork, and Penpot **already implements this exact mechanism twice**, dormant in the editor because its `embed/context` defaults to `false`: `use-data-uris` (fetch → data/blob URI, threaded into `href`) and the rasterizer's rewriter (which already rewrites `<image href>`, inline styles, and `<style>` bodies _including CSS `url()`_). So the embed build:

- **installs the ticket-aware transport in `app.util.http`** — the one chokepoint every ClojureScript-side fetch already passes through — and redirects the one bare `js/fetch` in the WASM image path through it;
- **enables the existing embed/data-uri path for the workspace** and extends it to the paths that don't use it yet (frame thumbnails, avatars, the inline `background-image` sites);
- **rewrites the font URL builders** (`fonts.cljs` `asset-id->uri` and the WASM font path) so the injected `@font-face` names a **`blob:` URL**, never a backend URL;
- **installs the same transport inside the worker and rasterizer entry points** (each realm gets its own install; there is no cross-realm patching).

**Async is the real constraint (Codex-r5-P2-3).** Penpot builds these URLs _synchronously_ (`resolve-media`, `resolve-file-media`, and the font builders) and hands the string straight to a render attribute; an authenticated fetch is asynchronous. So the change is not a string swap — the consumers must either **prefetch** (resolve to blob URLs before the render that needs them, which is what `use-data-uris` already does for its paths) or become async-aware. Unresolved paths **fail closed** (the direct load is denied), so the failure mode is a missing image, never a leak.

Consequences, all deliberate: authority stays in the **per-instance ticket**, never ambient — two boards in two tabs hold different tickets and cannot load each other's assets; CSP already allows `img-src`/`worker-src blob:`; the gateway's `no-store` applies to the underlying fetch so a re-fetch after revocation re-denies. **`blob:` URLs are origin-scoped, not document-scoped** (Codex-r5-P3-6) — another same-origin context that learns one can use it while live. That exposes no new file (the bytes were already delivered to an authorized editor), so it is hygiene, not a boundary: revoke on unmount, don't treat document scoping as a security claim.

**Honest cost:** this is a fork change across ~15 call sites in 3 realms — larger than "a shim," and it is _fork boot code_, not a patch to Penpot's authorization. It adds no security logic to the fork (the gateway still decides); it only changes _how bytes are fetched_. Any asset path found later that still names a backend URL is a **capture-test failure** (§10) — loud, never a silent cookie fallback.

### 8.2 Upload sessions: bound and bounded (review finding 7)

Penpot upload sessions carry no file ownership — `create-upload-session` takes only `{total-chunks}`, with **no file-id and no team-id**, and the file is first named three steps later at `assemble-file-media-object`. The session id is also a **cross-feature capability token** (the same id is handed to `create-font-variant` and `import-binfile`). Since the gateway injects the same profile across a user's boards, native ownership cannot tell an A upload from a B upload. The gateway therefore brokers uploads in **its own state**, binding each to **`{user/profile, root, grantFingerprint, mappingVersion, expiry, max size, max chunks}`** — using the same freshness facts as the ticket pipeline (§11.1), _not_ the "capability revision" rev 8 removed (Codex-r5-P2-5), so an upload created under `edit` cannot survive a demotion through stale broker state. Append and assemble re-check those facts. It permits chunk-append/assembly only for a session **it** brokered, matching **all** bindings, and:

- **Another participant in the same board cannot append to or assemble someone else's upload** (the binding includes the user, not just the board).
- Records are **forgotten on completion, expiry, revocation, and gateway restart** (restart drops in-flight uploads rather than orphaning authority — the client retries).
- Size/chunk limits bound resource use; a session exceeding them is dropped.

(A bounded backend schema change binding uploads to a file remains an alternative, judged in the plan.)

## 9. Backend fixes kept (independently necessary)

- **Transit auth-bypass** (done, `688bc0a`): Penpot must reject a forged `:app.rpc/*` identity even internally — the gateway injects a _real_ identity, and this ensures nothing else can inject a fake one. Defense in depth.
- **Unauthenticated `subscribe-file`** (§ confidential disclosure): Penpot's own socket should not serve unauthorized subscribes even on the internal network. The gateway already gates subscriptions, but this closes the underlying defect as defense in depth. Kept minimal — not the fork-wide scoping patch, which is abandoned.
- **Source-media authorization on `update-file`'s cross-file copy** (Codex-r4-P1-3, decided): the media-copy in `binfile/common.clj` must require (1) native read on the source file and (2) source file == the board scope from the injected trusted context (§4). Bounded to the media-copy locus; the scope arrives via the signed injected context (§6.3), never a client header. Tested directly (a same-profile A/B fixture) **and** through the gateway (§12).
- **File-local viewer team in `teams/get-team`** (§6.1 blocker): synthesize a features-only team row when the caller holds file-level read permission, so a file-local admission profile can actually call `get-file`/`update-file`. Mirrors the existing `get-org-owner-viewer-team` precedent. Without it the whole admission model fails closed — this is a _functional_ prerequisite, not a hardening.

**Also found while investigating, and handled by construction rather than patched** (each is a pre-existing Penpot weakness that the gateway's default-deny makes unreachable — they are _why_ the policy table is the boundary):

| Weakness                                                                                                                                         | Why it can't be reached                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `get-view-only-bundle` returns the **team roster with cleartext emails**, share-link ids, and full linked-library data on a file-read permission | not allowlisted → denied                                                                                               |
| `export-binfile` honours a **client-supplied `include-libraries`** and dumps every transitive library with no per-library check                  | not allowlisted → denied                                                                                               |
| `get-file-info` has `::rpc/auth false` — an existence oracle for any file UUID                                                                   | not allowlisted → denied                                                                                               |
| `get-team-users` accepts a **`file-id`** and returns team users                                                                                  | not allowlisted → denied                                                                                               |
| `get-library-file-references` lists sibling files consuming a library                                                                            | not allowlisted → denied                                                                                               |
| `clone-file-media-object` doesn't verify the **source** media's owning file                                                                      | source-side scope check (§4)                                                                                           |
| **`/assets/by-file-media-id/:id` is served with no authentication at all** (only `/assets/by-id/` checks)                                        | gateway fronts the asset route and resolves ownership (§8) — and this is a **confidential upstream finding** (§9 note) |

The last one is material: it means Penpot's file-media route is _public by id_ on any deployment. Recorded with the other confidential findings, not documented publicly.

Explicitly **not** kept from revs 2–4: file-scoped Penpot sessions, session-prop patching, resolver-context threading, per-mutator capability patches, session-row linearization, the fork-wide completeness test. All of that enforcement now lives in the gateway.

## 10. Capture-driven compatibility test (the anti-generic-forwarder guard)

Mediation is only "one chokepoint" if it is **not** a generic forwarder. Two complementary tests:

- **Capture (coverage):** driving the editor through the `design-gate` harness records every upstream method/topic/asset the gateway sees; the test asserts the policy table covers **exactly** that set and **fails when a capture shows an unreviewed path** — the instant Penpot starts requiring one, a loud failure rather than a silent hole or a broken editor.
- **Per-entry adversarial (correctness — Codex-r4-P2-7):** capture proves the _happy path_; it does not prove an entry's extractor/filter is _sound for all shapes_. So each entry also has adversarial tests: alternate/optional parameter shapes (e.g. `get-comment-threads` by `team-id` vs `file-id`), nested/source-side ids (the `update-file` cross-file media of §4, media-clone sources), and every cross-file response marked for filtering — each must be denied or filtered. Capture guards _breadth_; these guard _depth_ per entry.

## 11. Provisioning & revocation

- **Provisioning (step 3):** deterministic Matrix-user → one Penpot profile, on first ticket mint, via the existing Nitrate shared-key provisioning; the gateway records `matrix-user-id → penpot-profile-id` and holds that profile's Penpot credential. Idempotent.
- **Authorization (step 5):** Matrix is the sole authority via `acl-bridge`; the gateway re-grades before minting and continuously per request/frame (§4.2, §7). The ticket's `capabilities` are the acl-bridge set; each policy entry's required capability gates the call.
- **Revocation:** entirely at the gateway and live — the next HTTP request or WS control frame after a grant loss is denied / the socket closed. No Penpot-side revocation machinery, no reconciliation, no CAS: there is no second copy of authority to keep coherent.

### 11.1 Grant freshness: what is actually compared (review finding 8)

`UserAccessGrant` has **no revision field** today, so rev 7's `authorityRevision` was a borrowed concept without a source. Corrected — **there is no invented revision counter**. Two distinct facts, compared directly against freshly derived values.

**The canonical fingerprint encoding (Codex-r5-P1-2 — this is a correctness requirement, not a detail).** `capabilities` is a JS `Set`, and **`JSON.stringify(new Set(["view","edit"]))` and `JSON.stringify(new Set(["view"]))` both produce `{}`** — a naive serialization is blind to the exact edit→view downgrade Gate 2 must catch. The encoding is therefore fixed here:

```ts
const grantFingerprint = (
  subject: { userId: string; roomId: string; resourceId: string },
  g: UserAccessGrant,
): string =>
  JSON.stringify([
    "v1", // domain separation + schema version
    subject.userId, // NOT carried in the grant — bind explicitly
    subject.roomId, // NOT carried in the grant
    subject.resourceId, // NOT carried in the grant
    g.allowed,
    [...g.capabilities].sort(), // ARRAY, sorted — never the Set
    g.canManage,
    g.lifecycle,
  ]);
```

Array (no key-order dependence), sorted capabilities (the set is mutable and handed out by copy, so insertion order is not load-bearing), `reason` excluded (prose, never authoritative), and `userId`/`roomId`/`resourceId` bound explicitly because **two different users at the same power level in the same room produce byte-identical grants**. Equality is string equality on this encoding.

**Fingerprint `canAccessAsUser` only — never `canAccess`.** `AccessGrant` carries no `lifecycle`, and the token path's room read returns true on any `res.ok` without inspecting content, so **a board going active → archived → deleted yields a byte-identical `canAccess` grant**. That is a stale-but-equal hole; the user path (which reads lifecycle) is not. Also: `archived`/`deleted` still return `allowed: true` — mutations must require `allowed && lifecycle === "active"`, never `allowed` alone.

**The fresh-grade API must be ADDED to acl-bridge (Codex-r5-P1-1).** `canAccessAsUser` always goes through the cache; the public API has no bypass, so "bypass the cache" is not implementable today and a post-revocation mutation could pass Gate 2 on a cached edit grant. The bridge gains a **`fresh` option** — `canAccessAsUser(userId, resourceId, roomId, { fresh: true })` — which invalidates the entry (clearing the value **and any in-flight load**, via the existing generation counter) before loading. ~3 lines at the existing call site, backward compatible. The invalidate-then-call idiom is _not_ sufficient on its own: a concurrent reader can start a load between the two calls that the caller then joins.

- **The Matrix grant** is compared as a **fingerprint of the derived facts** — the capability set plus lifecycle, as `acl-bridge` returns them. Re-grading recomputes the grant and compares; any difference (capability dropped, lifecycle changed) is a change. Nothing needs `acl-bridge` to grow a counter, and nothing can be stale-but-equal-numbered.
- **The board→file mapping** is a **separate** fact owned by the design service; its own version is compared independently. A mapping change and a Matrix change are different events and never share a counter (rev 4 showed why conflating them lets one eclipse the other).

**The remote-revocation mechanism, chosen:** re-grade against `acl-bridge`'s cache with its existing TTL for **reads**, and **bypass the cache** (a forced re-derivation) for **mutating and subscribe** decisions — so a mutation is always graded against a freshly derived grant, and Gate 2's boundary (§12) is exactly "the next request/frame after the gateway derives the revoked grant." `acl-bridge.invalidateUser(...)` — which exists and is currently unused by jam — is called by the design service's own revoke path as a **latency optimization**, not the correctness mechanism. This replaces rev 7's "uncached or synchronously invalidated," which named an intention rather than a design.

## 12. Testing & verification

Extends `deploy/design-gate.sh` against the running tier:

- **Gate 1 (isolation):** a ticket scoped to file A — every editor RPC, asset fetch, and WS `subscribe-file` against **B** is denied at the gateway; enumeration/team methods denied; cross-file-returning methods filtered; media-clone/upload from B denied. Mutation-verify each policy check.
- **Gate 2 (live revocation) — with an explicit linearization boundary (Codex-r4-P1-2/P2-9):** _defined as_ "the next request/frame the gateway processes **after it has observed** the revocation fails." Test: revoke → the gateway's grant view is invalidated (uncached mutation re-grade, or a synchronous push from the revoke path) → the next mutation is denied and the WS closes, no reload/reconnect; `edit → view` blocks every mutator while reads continue; `view → none` closes. An in-flight upstream mutation already forwarded before the gateway observed revocation may still commit — that window is stated, not hidden.
- **Capture compatibility (§10):** the recorded editor session's calls all map to reviewed table entries; an injected unknown method fails the test.
- **No-bypass:** Penpot is unreachable except through the gateway (extends the step-2 isolation assertions); a request with no/for­ged ticket is denied; a stray Penpot cookie cannot authenticate (bearer/ticket only).
- **Credential containment (finding 3):** a **deliberately credential-bearing upstream response** (carrying `Set-Cookie` and an auth header) arrives at the browser with both **stripped**; a client-supplied cookie/`Authorization`/internal-context header never reaches Penpot.
- **Admission ACL (finding 1):** dropping the `(profile, root)` admission row makes the file unreachable _through the gateway_ — proving access comes only from that row and no inherited team/project grant exists.
- **Signed context (finding 4):** a forged/expired/replayed context, or one bound to a different profile/root/target/method, is rejected inside Penpot; a client-supplied context header is stripped by the gateway.
- **Asset transport (finding 2):** two boards in two tabs load only their own assets; no asset request carries a cookie or a ticket in the URL; a `blob:` URL is revoked on unmount.
- **Upload binding (finding 7):** a second participant in the same board cannot append to or assemble another user's upload; an expired/over-limit upload is dropped; a gateway restart forgets in-flight uploads.
- **WS both directions (finding 6):** injected forbidden inbound frames (non-root subscribe, `subscribe-team`, edit broadcast on a `view` ticket) and forbidden outbound frames (synthetic upstream frame for another file / team topic) are each dropped.
- **Payload fidelity:** a document round-trips through the gateway byte-unchanged (it gates, it does not rewrite).
- **Cross-file media copy (P1-3):** a same-profile fixture with access to both A and B — an `update-file` on A embedding a B media reference is rejected at the backend copy, tested **directly** (asserting the both-conditions check) **and through the gateway** (asserting the injected scope context drives it); a request without the trusted context fails the copy closed.

## 13. Open questions / out of scope

- **Latency:** mediation adds a hop; measure against the editor's interactivity budget (the gateway is same-cluster, so small, but real for the WS). The asset shim (§8.1) adds a fetch+blob step per asset — measure on a media-heavy file.
- **The gateway's per-profile Penpot credential lifecycle** (mint, refresh, store) — server-side only; detail in the plan.
- **Step 6** (the full design-service contract: create/connect/index/rasterize/archive/lifecycle) builds on this gateway.
- Horizontal scaling (shared ticket-key / grant cache) inherits jam's single-instance constraint for the first cut.
