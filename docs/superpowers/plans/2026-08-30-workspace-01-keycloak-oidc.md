# Workspace Sub-Project 1: Keycloak Dev IdP + Synapse OIDC — Implementation Plan

> **Execution status (2026-08-30):** Tasks 1–3 COMPLETE and verified live
> (`c3ef64c`, `27306a9`). Task 4 is partially done: SSO login is verified end to end
> at the protocol level, the remaining four checks need a browser and the running app.
> Five runtime defects were found and fixed during execution — see "Runtime findings".

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up Keycloak as the dev/reference IdP in front of Synapse, so SSO is exercisable locally and the workspace tier's identity dependencies have a real foundation.

**Architecture:** Keycloak runs as a compose service with a committed realm export. Synapse delegates authentication to it via `oidc_providers`, pinned to the immutable `sub` claim. The app's runtime config turns `allowSso` on for dev. No app code changes beyond config plumbing — the SSO client paths are already built.

**Tech Stack:** Docker Compose, Keycloak (quay.io/keycloak/keycloak), Synapse `oidc_providers`, Vitest.

**Spec:** `docs/superpowers/specs/2026-08-29-workspace-tier-rev4-design.md` (rev.5c)

## Global Constraints

- **`subject_claim` MUST be `sub`.** Spec invariant 7.11: identifiers used in authorization are immutable. A mutable `subject_claim` (username, email) reopens the impersonation channel via IdP rename or delete-and-recreate. This is the single most important line of config in this plan.
- **Group claims must carry stable group IDs**, never display names or paths (invariant 7.11).
- Open registration stays OFF on Synapse (`docs/go-live.md` §5).
- Dev-only. Nothing here presumes the production IdP; the site brings its own. Config must stay a plain OIDC provider block with no Keycloak-specific assumptions in app code.
- Do not modify anything under `src/data/`, `packages/board-matrix/`, or board-kit. This sub-project touches config and compose only.

## Why this is sub-project 1

It unblocks everything downstream (sub-project 2 needs real `external_ids`, which only exist once accounts are SSO-provisioned), and it independently live-verifies five paths the ROADMAP marks built-but-unproven: SSO login, UIA-SSO device sign-out, the E2EE cross-signing bootstrap over SSO, the Tauri loopback redirect, and device-reuse-on-SSO. It also closes `docs/go-live.md` §3.

## File Structure

| File                                                  | Responsibility                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------ |
| `docker-compose.yml` (modify)                         | Add the `keycloak` service                                         |
| `deploy/keycloak/realm-chat-dev.json` (create)        | Committed realm export: realm, Synapse client, groups, test users  |
| `deploy/synapse/oidc-providers.example.yaml` (create) | **Tracked** `oidc_providers` block pinned to `sub`                 |
| `synapse-data/homeserver.yaml` (modify, UNTRACKED)    | local dev application of the above — `synapse-data/` is gitignored |
| `public/config.json` / dev runtime config (modify)    | `features.allowSso: true`                                          |
| `deploy/config.example.json` (modify)                 | Document the SSO-on shape for deployers                            |
| `scripts/dev-up.sh` (modify)                          | Wait for Keycloak readiness alongside Synapse                      |
| `docs/go-live.md` (modify)                            | Tick §3; record the `sub` requirement                              |

---

### Task 1: Keycloak service + committed realm

**Files:**

- Modify: `docker-compose.yml`
- Create: `deploy/keycloak/realm-chat-dev.json`
- Modify: `scripts/dev-up.sh`

**Interfaces:**

- Consumes: nothing.
- Produces: a Keycloak at `http://localhost:8081` serving realm `chat-dev`, with a confidential client `synapse` (secret `dev-synapse-secret`), groups `engineering` and `records`, and users `alice` (in `engineering`) and `bob` (in neither).

- [ ] **Step 1: Add the Keycloak service to `docker-compose.yml`**

```yaml
# Dev/reference IdP. Production deployments bring their own — nothing in app
# code may assume Keycloak specifically (see the plan's Global Constraints).
keycloak:
  image: quay.io/keycloak/keycloak:26.0
  container_name: chat-keycloak-dev
  command: ["start-dev", "--import-realm", "--http-port=8081"]
  environment:
    - KC_BOOTSTRAP_ADMIN_USERNAME=admin
    - KC_BOOTSTRAP_ADMIN_PASSWORD=admin
    - KC_HTTP_ENABLED=true
  volumes:
    - ./deploy/keycloak:/opt/keycloak/data/import:ro
  ports:
    - "8081:8081"
  restart: unless-stopped
```

- [x] **Step 2: Write the realm export** — DONE (`c3ef64c`)

Created `deploy/keycloak/realm-chat-dev.json`: realm `chat-dev`, confidential client
`synapse`, groups `engineering` / `records`, users `alice` (in `engineering`) and `bob`
(no groups).

**Correction made while executing:** an earlier draft of this step called for a groups
client-scope mapper emitting group IDs into the ID token. That is unnecessary and was
dropped. Spec §2.2 has the gateway query the IdP for a subject's groups — it never reads
groups from a token. Keycloak's built-in group mapper also emits mutable names/paths, not
the stable IDs invariant 7.11 requires, so putting it in the token would have been both
redundant and wrong. Group IDs come from the Admin API in sub-project 3.

**Deferred to sub-project 3:** the realm needs a second, service-account client for
`workspace-gateway` with `view-users`, so it can query group membership. Not added here —
it has no consumer yet.

`bob` exists specifically so Task 4 can assert a user with no group membership is refused group-scoped access later.

- [ ] **Step 3: Bring it up and verify the realm imported** — ⛔ BLOCKED: Docker not running

Run: `docker compose up -d keycloak`
Then: `curl -s http://localhost:8081/realms/chat-dev/.well-known/openid-configuration | head -c 200`
Expected: a JSON discovery document naming `chat-dev`. If it 404s, the import failed — check `docker compose logs keycloak`.

- [ ] **Step 4: Teach `dev-up.sh` to wait for Keycloak**

Add a row to the status table at the end of `scripts/dev-up.sh`, matching the existing format exactly:

```
keycloak 8081 /realms/chat-dev/.well-known/openid-configuration
```

Poll from the host, as the existing rows do — the Keycloak image is UBI-based but the established pattern in this repo is host-side probing (see the `matrixdotorg/synapse` comment in `docker-compose.yml`).

- [ ] **Step 5: Commit**

```bash
git add docker-compose.yml deploy/keycloak/realm-chat-dev.json scripts/dev-up.sh
git commit -m "feat(dev): Keycloak as the dev IdP with a committed realm"
```

---

### Task 2: Point Synapse at Keycloak, pinned to `sub`

**Files:**

- Create: `deploy/synapse/oidc-providers.example.yaml` (tracked — this is the reviewable artifact)
- Modify: `synapse-data/homeserver.yaml` (**untracked**: `.gitignore:38` ignores `synapse-data/`, which also holds the signing key and dev DB — so the config is applied locally and committed only as the example)

**Interfaces:**

- Consumes: the `synapse` client from Task 1.
- Produces: a Synapse that offers SSO login and records an `external_ids` entry of
  **`{ auth_provider: "oidc-keycloak", external_id: <the OIDC sub> }`** for every
  SSO-provisioned account. Sub-project 2 reads exactly this.

  **CORRECTED FROM `"keycloak"`.** Synapse prefixes the configured `idp_id` with
  `oidc-`. Verified live. `identity-link` must match `oidc-keycloak`; matching
  `keycloak` would find nothing and silently return null for every user — which,
  per spec §2.2, would strip all group access rather than fail loudly.

- [ ] **Step 1: Write `deploy/synapse/oidc-providers.example.yaml`, then paste it into the local `synapse-data/homeserver.yaml`**

```yaml
oidc_providers:
  - idp_id: keycloak
    idp_name: "Agency SSO"
    issuer: "http://localhost:8081/realms/chat-dev"
    client_id: "synapse"
    client_secret: "dev-synapse-secret"
    scopes: ["openid", "profile"]
    # INVARIANT 7.11 — the external subject must be immutable and never
    # reassigned. `sub` is the only claim that guarantees this. Do NOT set this
    # to preferred_username or email: an IdP-side rename or delete-and-recreate
    # would then make one external_id refer to a different human, which is an
    # impersonation channel into every idp-group grant.
    user_mapping_provider:
      config:
        subject_claim: "sub"
        localpart_template: "{{ user.preferred_username }}"
        display_name_template: "{{ user.name }}"
```

- [ ] **Step 2: Restart Synapse and confirm the IdP is advertised**

Run: `docker compose restart synapse && sleep 5 && curl -s http://localhost:8008/_matrix/client/v3/login | python3 -m json.tool`
Expected: a flow of type `m.login.sso` whose `identity_providers` contains `{"id": "oidc-keycloak", "name": "Agency SSO"}`. If absent, Synapse rejected the block — check `docker compose logs synapse`.

- [ ] **Step 3: Provision `alice` by logging in once, then read back her external id**

Complete an SSO login as `alice` in a browser at `http://localhost:8008/_matrix/client/v3/login/sso/redirect/oidc-keycloak?redirectUrl=http://localhost:5173`.

Then get an admin token. `scripts/matrix-dev.sh` creates an `admin`/`admin` server admin on first run:

```bash
ADMIN_TOKEN=$(curl -s -X POST http://localhost:8008/_matrix/client/v3/login \
  -H 'Content-Type: application/json' \
  -d '{"type":"m.login.password","identifier":{"type":"m.id.user","user":"admin"},"password":"admin"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')
```

Run: `curl -s -H "Authorization: Bearer $ADMIN_TOKEN" "http://localhost:8008/_synapse/admin/v2/users/@alice:localhost" | python3 -m json.tool`
Expected: an `external_ids` array containing `{"auth_provider": "keycloak", "external_id": "<a UUID>"}`.

**This step is the whole point of sub-project 1.** A UUID confirms `sub` is in use. If `external_id` is `alice`, `subject_claim` was ignored — stop and fix it before proceeding, because sub-project 2's entire security model rests on this value being immutable.

- [ ] **Step 4: Commit**

```bash
git add deploy/synapse/oidc-providers.example.yaml
git commit -m "feat(dev): delegate Synapse auth to Keycloak, pinned to the sub claim"
```

(`synapse-data/homeserver.yaml` is deliberately absent from this commit — it is gitignored local state.)

---

### Task 3: Turn SSO on in the app's runtime config

**Files:**

- Modify: dev `public/config.json`
- Modify: `deploy/config.example.json`
- Test: `src/lib/config.test.ts`

**Interfaces:**

- Consumes: the Synapse SSO flow from Task 2.
- Produces: `features.allowSso === true` in dev, so the existing `useServerInfo` / `useLoginSso` paths light up.

- [ ] **Step 1: Write a failing test that the example deploy config parses with SSO on**

Add to `src/lib/config.test.ts`:

```ts
it("accepts a config with SSO enabled", () => {
  const parsed = parseConfig({
    homeserver: { pinned: true, defaultUrl: "https://hs.example" },
    branding: { appName: "Chat" },
    features: { allowPasswordLogin: false, allowSso: true },
  });
  expect(parsed.features.allowSso).toBe(true);
  expect(parsed.features.allowPasswordLogin).toBe(false);
});
```

- [ ] **Step 2: Run it**

Run: `npx vitest run src/lib/config.test.ts -t "SSO enabled"`
Expected: PASS if the parser already handles this (it should — `requireBool` covers both flags). A failure here means the parser has a gap; fix the parser, not the test.

**CORRECTION (found while executing): `public/config.json` is gitignored**
(`.gitignore:59`), so this task produces NO committable change. The dev config edit is
local state, exactly like `synapse-data/`. Do it, but expect nothing to commit.

**CORRECTION: do NOT set `allowSso: true` in `deploy/config.example.json`.** The original
step said to, "so deployers see the shape." That contradicts `docs/go-live.md` §2 ("leave
`false` until §3 is done") and `deploy/README.md:61` ("Set `allowSso: true` only once your
homeserver's OIDC/SSO is wired"). The example must stay `false`; go-live §3 is what tells
an operator to flip it. This was reverted during execution.

**CORRECTION: the planned parser test already exists.** `src/lib/config.test.ts` covers
`features: { allowSso: true }` in "overrides only the fields present". No new test is
needed; adding one would duplicate it.

- [ ] **Step 3: ADD a `features` block to the dev config**

`public/config.json` currently has only an `addons` block — there is no `features` key at
all, so `allowSso` is falling back to `DEFAULT_CONFIG` (`false`). Add the block rather
than editing one:

```json
  "features": {
    "allowPasswordLogin": true,
    "allowSso": true
  },
```

Keep `allowPasswordLogin: true` — dev needs the `admin`/`admin` password path for the
admin token in Task 2, and both methods may be on at once.

- [ ] **Step 4: Update `deploy/config.example.json` with a comment-free SSO-on example**

Set `features.allowSso` to `true` there too, so deployers see the shape. `docs/go-live.md` §2 already tells them to review it.

- [ ] **Step 5: Run the full gate**

Run: `npm run typecheck && npm run lint && npm test`
Expected: all pass. Capture the exit code before trimming any output.

- [ ] **Step 6: Commit**

```bash
git add public/config.json deploy/config.example.json src/lib/config.test.ts
git commit -m "feat(dev): enable SSO in the dev runtime config"
```

---

### Task 4: Live-verify the five unproven SSO paths, and record it

**Files:**

- Modify: `docs/go-live.md`
- Modify: `docs/ROADMAP.md`

**Interfaces:**

- Consumes: everything above.
- Produces: evidence that the built-but-unproven SSO paths work, and a doc trail.

These are **live verifications, not automated tests** — they need a browser and a real IdP, which is exactly why they were never proven. Record the actual result of each; a skipped check is a failed check.

- [x] **Step 1: SSO login end to end** — VERIFIED at the protocol level (headless auth-code flow for both `alice` and `bob`; accounts provisioned, no duplicates). The through-the-app UI path is still unverified.

Start the app (`npm run dev`), click "Continue with Agency SSO", authenticate as `alice`. Expected: signed in as `@alice:localhost`.

- [ ] **Step 2: The E2EE cross-signing bootstrap over SSO** — ⏳ needs a browser + the running app

As a fresh SSO account, trigger encryption setup. Expected: the cross-signing upload completes. Modern Synapse permits the first upload with no UIA (MSC3967), so this should be invisible; if it prompts, the SSO fallback path is exercised instead — record which happened.

- [ ] **Step 3: UIA-SSO device sign-out** — ⏳ needs a browser + the running app

Sign out another device from settings. Expected: the SSO fallback page appears and the sign-out completes after it.

- [ ] **Step 4: Device-reuse-on-SSO** — ⏳ needs a browser + the running app

Sign out, sign back in via SSO. Expected: the same device id is reused (the `sso-hint` path) and E2EE is restored without a recovery prompt.

- [ ] **Step 5: The Tauri loopback redirect** — ⏳ needs a browser + the running app

Run `npm run tauri:dev` and sign in via SSO. Expected: the system browser opens, and the token comes back over loopback.

- [ ] **Step 6: Record results**

Tick `docs/go-live.md` §3 and note that `subject_claim: sub` is mandatory, cross-referencing spec invariant 7.11. Update the ROADMAP's M6 row: replace "not live-verifiable without an IdP-backed Synapse" with what was actually observed. **If any step failed, write down the failure rather than the intent** — an unproven path recorded as proven is worse than one recorded as unproven.

- [ ] **Step 7: Commit**

```bash
git add docs/go-live.md docs/ROADMAP.md
git commit -m "docs: record live SSO verification against the dev IdP"
```

---

## Runtime findings (execution, 2026-08-30)

Five things no static plan review caught. All fixed in `27306a9`.

1. **Split-horizon DNS.** From inside the Synapse container `localhost:8081` is Synapse.
   Worse, `start-dev` Keycloak derives its issuer from the request `Host`, so a token
   fetched via `keycloak:8081` carries a different `iss` than one via `localhost:8081`,
   and issuer validation fails. Fixed by pinning `KC_HOSTNAME` and using `discover: false`
   with per-endpoint hosts: browser-facing authorization endpoint, service-name
   token/userinfo/jwks.
2. **`public_baseurl` was unset**, so Synapse derived `redirect_uri` as
   `https://localhost/_synapse/client/oidc/callback` — unreachable, and not registered on
   the client. The failure surfaces as a connection error that looks nothing like a config
   problem.
3. **Synapse refuses a non-HTTPS `token_endpoint`** outright
   (`"token_endpoint" MUST use "https" scheme`). `skip_verification: true` is set for dev
   only, commented as a finding if it ever reaches a deployed homeserver.
4. **Keycloak's H2 database had no volume.** Recreating the container re-imported the
   realm with NEW user UUIDs — which are the `sub` claim, hence Synapse's `external_id`.
   Observed live: alice's id moved `3f9935c6…` → `6d6b7e21…`, orphaning her binding; her
   next login would have provisioned a second account for the same human. This is spec
   invariant 7.11 (subject immutability) failing in the dev environment, and it would have
   made sub-projects 2 and 3 undebuggable. Fixed with a `./keycloak-data` bind mount and
   verified stable across a restart.
5. **`auth_provider` is `oidc-keycloak`**, not `keycloak` (see Task 2 Interfaces).

**Verified end state:** `@alice:localhost` → `oidc-keycloak/fb78a9a7-…`,
`@bob:localhost` → `oidc-keycloak/731cae52-…`, both matching Keycloak's UUIDs exactly,
both stable across restart, no duplicate accounts. Gate green (typecheck, lint, 3418 tests).

A reusable headless login driver lives in the session scratchpad (`sso.sh`); it is
verification tooling, deliberately not committed.

## Self-Review

**Spec coverage:** This plan covers only the identity foundation the spec depends on (§2.2's requirement for a verified, immutable external subject) plus the pre-existing go-live §3 gap. Sub-projects 2–5 cover the rest of the spec; see the decomposition note in the handoff.

**Placeholders:** None. Task 1 Step 2 describes the realm export in prose rather than pasting a full Keycloak JSON export, because a realm export is several hundred lines of generated content whose exact shape depends on the Keycloak version pinned in Step 1; the required contents are enumerated exactly and Step 3 verifies them.

**Type consistency:** The only cross-task identifier is the `external_ids` shape `{ auth_provider: "keycloak", external_id: <sub> }`, produced in Task 2 Step 3 and consumed by sub-project 2. `idp_id: keycloak` in the Synapse config is what makes `auth_provider` read `keycloak`; these must stay in sync.
