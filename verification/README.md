# Real-homeserver verification

Most tests in this repo run against fakes — the `InMemoryDataLayer` and a stubbed
`matrix-js-sdk` client behind the `MatrixDataLayer` contract — which keep the
suite fast and deterministic but can't exercise behaviors that only exist on a
real server (alias minting, the homeserver's `/search`, power-level
authorization, room-hierarchy paging, authenticated media, the audit hash chain).
This directory is the harness for closing that gap: a manual checklist plus an
opt-in **automated integration suite that has now been run green against a real
Synapse** (see below). Both are still useful — the manual checks cover what the
suite can't automate here: `.well-known` discovery only (the spec mandates
https against the account's domain, which a localhost Synapse can't serve;
authenticated media and the E2EE placeholder are now automated in the suite).

This is a **manual verification runbook + checklist** plus a throwaway Synapse to
run it against, alongside an **opt-in automated integration suite**
(`src/data/web/WebDataLayer.integration.test.ts`).

> ✅ The automated suite has now been **run green against a real Synapse**,
> covering login, the sync round-trip, the homeserver `/search`, spaces (room
> hierarchy, tree, add-room), reaction/edit/redaction, power levels, and — with a
> second account — invite accept/decline plus the audit-`denied` hash-chain path.
> No product bugs surfaced; two real-server quirks (burst rate-limiting of room
> creation, and `m.room.power_levels` arriving via sync just after createRoom) are
> handled in the harness. The manual compose/steps below are standard Synapse —
> still validate on first use and fix any drift (image flags change over time).

## 1. Stand up a throwaway Synapse

Requires Docker. From this directory:

```sh
# 1. Generate config (creates ./data/homeserver.yaml, signing keys, etc.)
docker compose run --rm synapse generate

# 2. Enable local registration + room-directory publication for the throwaway
#    server. Append to ./data/homeserver.yaml (local-only — never do this in
#    production). Synapse ≥1.126 DENIES directory publication by default, which
#    silently no-ops createRoom's visibility:"public" listing; the allow rule
#    restores it so the directory-reading integration test can run strict:
#      enable_registration: true
#      enable_registration_without_verification: true
#      room_list_publication_rules:
#        - action: allow

# 3. Start it
docker compose up -d

# 4. Create TWO test users (non-interactive: -p sets the password inline).
#    - admin: a server admin AND the account you drive the app with (room/space
#      creator → power level 100 in what it makes, so it can moderate + edit).
#    - tester: a plain user (--no-admin) — the second account for invites and the
#      under-powered actor for the "denied without power" checks below.
#    --no-admin is required: without -a OR --no-admin the tool prompts
#    "Make admin [no]:" and would hang/EOF under a non-TTY `compose exec`.
docker compose exec synapse \
  register_new_matrix_user -u admin -p testpass -a -c /data/homeserver.yaml http://localhost:8008
docker compose exec synapse \
  register_new_matrix_user -u tester -p testpass --no-admin -c /data/homeserver.yaml http://localhost:8008
```

The server is now at `http://localhost:8008` with `@admin:localhost` and
`@tester:localhost`. Tear it all down with `docker compose down` and
`rm -rf ./data`.

## 2. What to verify

Drive each check through the **app** (`npm run dev`, point login at
`http://localhost:8008`). Unless an item says otherwise, sign in as **`admin`**
(the privileged creator); items that say **"as `tester`"** use the second,
under-powered account, and the invite check uses both. The point is the
behaviors the fakes cannot reproduce — focus here, not on re-checking pure-logic
paths the unit tests already cover.

> **Denied / under-powered paths are not UI-reachable.** The client hides
> controls the signed-in user lacks power for — the settings editor
> (`canEditSettings`, `RoomInfoPanel.tsx`) and the moderation menu (`canModerate`,
> `rbac.ts`). So as `tester` you can only verify through the app that the control
> is **hidden** (the client gate). The server-side half splits in two:
>
> - **Homeserver returns `Forbidden`** — verifiable by calling the API directly
>   as `tester` (the planned env-gated integration suite, or a manual `curl`).
> - **Audit log records `denied`** — written by `WebDataLayer.auditedAction` into
>   a **heap-only** recorder (`audit-recorder.ts`). It exists only when the denied
>   call goes **through the Web data layer** — and since the app hides the control
>   for an under-powered user, that means the integration suite (which calls the
>   data layer directly as `tester`), not the UI and not curl.
>
> Such items are tagged **(server-side; non-UI)** below.

### Auth (`loginPassword`, `discoverHomeserver`, `currentSession`, `logout`)

- [ ] `loginPassword` against the base URL `http://localhost:8008` returns a
      `SessionDTO` with the real `userId` / `deviceId`. Login takes the server
      URL directly — it does **not** go through discovery, so a bare local
      Synapse is enough here.
- [ ] `discoverHomeserver` is `.well-known`-only: it resolves
      `https://<domain>/.well-known/matrix/client` via the SDK's auto-discovery
      and throws `NotFound` when that isn't served (there is no base-URL
      fallback). A plain local Synapse on `http://localhost:8008` does not
      publish `.well-known`, so **this method can't be exercised by this setup** —
      verify it separately against a homeserver that serves a client
      `.well-known` (e.g. behind a reverse proxy on `https://<domain>`), or skip.
- [ ] **IL-4:** after a full page reload the app is signed out (nothing at rest)
      and re-auth is required. Confirm no access token in `localStorage` /
      IndexedDB / disk cache.

### Rooms & aliases (`createRoom`, `updateRoom`)

- [ ] Create a **public** room → it gets a real hidden alias
      (`#name-<suffix>:localhost`) and a directory listing where allowed; a
      name collision regenerates the suffix instead of failing.
- [ ] Flip an existing room **private → public** via settings → alias is minted
      if absent, preserved if present.
- [ ] As `tester` (a plain member of an `admin`-created room), the room
      **settings editor is hidden** — the client gate (`canEditSettings`) keeps
      it out of view.
- [ ] **(server-side; non-UI)** A denied `updateRoom` as `tester` rejects with
      `Forbidden` (homeserver authorization, not just the client guard) — via
      curl or the data layer. The matching audit `denied` entry only appears on
      the data-layer path (the integration suite), not curl. See the note above.

### Spaces (`createSpace`, `getSpaceRooms`, `addRoomToSpace`, `removeRoomFromSpace`, `getSpaceTree`)

- [ ] Create a space → an `m.space` room **plus** its default landing channel,
      linked via `m.space.child` (and the audit log shows both `room_created`
      entries + `space_room_added`).
- [ ] `getSpaceRooms` returns unjoined children with real name/topic/member
      counts and correct `isSpace`/`suggested`/`joined` flags.
- [ ] A space with **>50 children** pages fully (the `getRoomHierarchy`
      `next_batch` loop) — children past the first page still appear.

### Timeline & messages (`getTimeline`, `sendMessage`, reactions, edits, redactions)

- [ ] Backward pagination uses real `/messages` tokens; the window grows and
      stops cleanly at the start of history.
- [ ] Send a message → optimistic local echo reconciles to the server event
      (same `txnId`, no duplicate row) on ack.
- [ ] Reactions, edits, and redactions round-trip via real relations (aggregated
      counts, `(edited)` marker, "deleted" placeholder).
- [ ] **(external setup; non-UI)** Undecryptable `m.room.encrypted` events render
      the "🔒 can't decrypt" placeholder rather than disappearing. The app only
      creates **unencrypted** rooms (`NewRoomForm.tsx`) and has no crypto, so seed
      this from another client: in Element, create an **encrypted** room, invite
      `@admin`/`@tester`, and send a message — then open that room in the app and
      confirm the placeholder.

### Search (`searchPublicRooms`, `searchPublicSpaces`, `search`)

- [ ] Cross-room/global search returns **full-history** hits via the homeserver's
      `/search` (not just the loaded timeline window), with snippet highlighting
      and working jump-to-event.
- [ ] On a server that doesn't support `/search` (or returns an unsupported-
      endpoint error), it falls back to the loaded-timeline scan — and a real
      `404` **with** an errcode (e.g. `M_NOT_FOUND`) surfaces as an error rather
      than being masked as partial local results.
- [ ] Public room vs. space directory search return the right `room_type` split.

### Moderation & audit (`kickMember`/`banMember`/`unbanMember`/`redactEvent`/`setPowerLevel`, `getAuditLog`)

- [ ] Each moderation action succeeds as `admin` (room creator, power 100) and
      records an audit `success`.
- [ ] As `tester` (a plain member), the **moderation menu is hidden**
      (`canModerate`) — verify it doesn't appear.
- [ ] **(server-side; non-UI)** A denied moderation call as `tester` (e.g.
      `kickMember`) rejects with `Forbidden` — the real homeserver is the
      authority (via curl or the data layer). The matching audit `denied` entry
      only appears on the data-layer path (the integration suite), not curl. See
      the note above.
- [ ] `join_room` / `leave_room` record on real joins/leaves; declining a dead
      invite (server-side 404) self-heals and records `leave_room` success.
- [ ] **(data-layer; non-UI)** Audit entries carry a valid `prevHash` chain
      across a session. The viewer (`AuditLogView`) doesn't render `prevHash`, so
      inspect the raw `getAuditLog()` output — via the integration suite, or by
      logging its return. Note the page is **newest-first** while the chain is
      written oldest→newest: **reverse it to chronological (oldest-first) order**
      first, then confirm each entry's `prevHash` is the `sha256:`-prefixed hash
      of the entry before it (genesis is `sha256:0`). Equivalently, in the
      as-returned newest-first array an entry's `prevHash` refers to the _next_
      (older) element.

### Media (`resolveMedia`, `setRoomAvatar`, `setProfileAvatar`)

- [ ] Avatars/media load via authenticated `mxc://` → `Blob` → object URL, and
      **never** appear in the browser disk cache (IL-4). Confirm no media URL is
      fetched as a plain `<img src=https://…>`.
- [ ] Uploading a room/profile avatar points the relevant state/profile at the
      new `mxc://` and the UI refreshes.

### Invites (`listInvites`, `joinRoom`, `leaveRoom`)

- [ ] As `admin`, create **two** rooms and invite `@tester:localhost` to both
      (a single invite can only take one path). Sign in as `tester` → both appear
      in `listInvites`; accept one (`joinRoom`) and decline the other
      (`leaveRoom`) → each clears from the list.

## Automated integration suite

`src/data/web/WebDataLayer.integration.test.ts` is the opt-in automated
counterpart — it drives the **real** `WebDataLayer` (real `matrix-js-sdk`, real
network, `node` test environment) against this Synapse. It's **skipped unless
configured**, so the normal `npm test` is unaffected. Configure it via a
gitignored `.env.local` in the repo root:

```sh
VITE_MATRIX_TEST_HS_URL=http://localhost:8008
VITE_MATRIX_TEST_USER=admin
VITE_MATRIX_TEST_PASSWORD=testpass
# Optional second account — unlocks the two-account flows (invites, denied-audit).
# When unset, those tests skip; the single-account ones still run.
VITE_MATRIX_TEST_USER2=tester
VITE_MATRIX_TEST_PASSWORD2=testpass
```

then run `npx vitest run WebDataLayer.integration`.

> ✅ **Run green against a real Synapse.** Single-account coverage: login →
> `currentSession`, create-room → send → read-back, the homeserver `/search`,
> spaces (room hierarchy + tree + add-room), a reaction/edit/redaction round-trip,
> and power levels. With the second account, the two-account flows: invite
> accept/decline and the audit-`denied` path — an under-powered member's Forbidden
> action is recorded as `denied`, and the returned log is checked to be a
> well-formed `prevHash` hash chain (every entry `sha256:`-prefixed; the oldest is
> the `sha256:0` genesis). No product bugs surfaced; two real-server quirks are handled
> in the harness (room-creation burst rate-limiting → retry + a shared room;
> `m.room.power_levels` arriving via sync just after createRoom → poll). Since automated
> (2026-07-01): **authenticated media** (upload → mxc → in-memory Blob, exact
> bytes) and the **E2EE placeholder** (a crypto-less member sees 🔒, never
> plaintext). Still manual: `discoverHomeserver` (`.well-known`) — the spec
> mandates https discovery against the account's domain, which localhost can't
> serve — see the manual checks above.
