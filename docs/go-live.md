# Go-live handoff guide

The path from this repo + the throwaway dev server to a **live deployment**. It's
written for the team that receives the project and stands up the production
homeserver, then deploys the client against it.

It doesn't repeat the details already documented elsewhere — it sequences them and
calls out the decisions and the **dev → prod deltas** that are easy to miss. Deep
references:

| Topic                                       | Where                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| Client serving tier, `/config.json`, CSP    | [`deploy/README.md`](../deploy/README.md)                                     |
| Dev Synapse template + verification runbook | [`verification/README.md`](../verification/README.md)                         |
| Audit-trail architecture (server-side)      | [`docs/audit-trail-architecture.md`](./audit-trail-architecture.md)           |
| Crypto-store data-at-rest decision          | [`docs/crypto-store-at-rest-decision.md`](./crypto-store-at-rest-decision.md) |
| Roadmap + open follow-ups                   | [`docs/ROADMAP.md`](./ROADMAP.md)                                             |

## The two tiers you're deploying

1. **The client** — a static SPA (this repo). Production delivery is `deploy/`
   (Dockerfile + hardened nginx). It's homeserver-agnostic: it reads a
   deployment-provided `/config.json` at boot, so **one build ships to any
   environment**.
2. **The homeserver** — **not** in this repo, except a throwaway **dev** Synapse in
   `verification/` that the integration suite runs against. That compose file is a
   usable _template_, but it is deliberately insecure (see §0). You stand up the
   live one.

---

## 0. Dev → prod deltas — read this first

The dev Synapse in `verification/` is configured to be **easy to test against, not
safe**. These settings must **not** reach production:

| Dev-only setting (in `verification/`)                                          | Why it's there             | Production                                                                 |
| ------------------------------------------------------------------------------ | -------------------------- | -------------------------------------------------------------------------- |
| `enable_registration: true` + `enable_registration_without_verification: true` | Lets tests self-register   | **Open registration OFF.** SSO-only or admin-provisioned (§5).             |
| `room_list_publication_rules: [{action: allow}]`                               | Lets a directory test pass | Default/deny unless you deliberately want a public directory.              |
| `register_new_matrix_user … -p testpass` (inline passwords)                    | Non-interactive test users | Never; provision real accounts via your IdP / admin flow.                  |
| `http://localhost:8008`, no TLS                                                | Local only                 | TLS terminates at your ingress; `Strict-Transport-Security` assumes HTTPS. |
| SQLite (default)                                                               | Zero-setup                 | Postgres, with workers for scale (§1).                                     |

---

## 1. Stand up the live homeserver

Use the dev compose as a starting shape, but for production also:

- **Registration policy** — closed / SSO-only / admin-provisioned (ties to §5).
- **TLS** at the ingress, and serve **`/.well-known/matrix/client`** so the client's
  `discoverHomeserver` (domain-based discovery) resolves. Serve
  `/.well-known/matrix/server` too **if** you federate.
- **Federation posture (decision)** — isolated (IL-4 enclave, `federation_domain_whitelist: []`)
  vs. federated. This also shapes the client CSP (§2).
- **Database + scale** — Postgres, not SQLite; Synapse workers and **tuned rate
  limits** for your user count. (The integration suite hit Synapse's _default_
  room-creation burst limit under load — expect to raise `rc_*` limits.)
- **Retention** — message + media retention per your ATO.

## 2. Wire the client to your homeserver

Two independent places both name your homeserver — set **both**:

1. **`/config.json`** (where the app connects) — from
   [`deploy/config.example.json`](../deploy/config.example.json):
   `homeserver.pinned: true` + `defaultUrl: "https://your-hs"`, `branding.appName`,
   and `features.allowSso` (leave `false` until §3 is done). Place it in the served
   root; do **not** bake it into the image.
2. **CSP `connect-src`** (what the browser is allowed to reach) — replace
   `https://REPLACE-WITH-YOUR-HOMESERVER` in `deploy/nginx.conf` with your
   homeserver origin(s), plus identity/media origins if they're separate hosts.

**Smoke-test in a real browser after the CSP change** — too-strict CSP fails closed
(blank app), and only a browser exercises the runtime loads. See `deploy/README.md`.

> **Packaging the native (Tauri) desktop app?** It ships its **own** CSP, baked in at
> build time — `src-tauri/tauri.conf.json` → `app.security.csp` — which is independent of
> the nginx one above and carries the same `https://REPLACE-WITH-YOUR-HOMESERVER`
> placeholder (twice: `https://` for the homeserver, `wss://` for the jam board relay —
> the desktop socket is cross-origin where the web build's is same-origin, and the
> desktop learns the relay's address from `CHAT_JAM_SYNC_URL` in the shell's
> environment) plus dev-only `http://localhost:8008`, `ws://localhost:5173` and
> `ws://localhost:8787` entries. **Replace the placeholders with your origins and drop
> the localhost entries before packaging.** A normal Tauri
> build runs the same `WebDataLayer` in the webview (it only uses the Rust-native layer
> under the explicit `VITE_TAURI_DL` flag — see `src/data/select-data-layer.ts`), so this
> static `connect-src` gates the real connection: if it isn't updated, the webview blocks
> your homeserver even though `/config.json` points at it. (The native bundle is currently
> off — `bundle.active: false` — so this only applies once you turn on packaging.)

## 3. SSO / OIDC — unblocks SSO sign-in + device sign-out

The client already implements **SSO login** and the **UIA-SSO popup** for sensitive
ops (device sign-out). They light up only when Synapse is wired to your IdP
(OIDC / SAML / CAS — i.e. your CAC/DoD SSO):

1. Configure `oidc_providers` (or SAML/CAS) in `homeserver.yaml`.
2. Set `features.allowSso: true` in `config.json`.
3. Test: SSO login end-to-end, then a device sign-out (which triggers the UIA-SSO
   re-auth popup).

## 4. Audit trail → your SIEM (the authoritative record)

Per [`audit-trail-architecture.md`](./audit-trail-architecture.md), the
**authoritative** audit trail is **server-side** — the in-browser recorder is a
non-authoritative, in-session convenience view and must not be relied on for
compliance. To make the authoritative trail real:

- Ship Synapse's audit-relevant logs / events to your **SIEM**.
- Apply **WORM retention** (the design assumes ~7 yr) per your ATO.
- **Decision you own:** the SIEM destination + transport.

## 5. Admin provisioning

The in-app admin console creates/deactivates users via the **Synapse admin API**
using the **acting admin's own access token** (model A). So:

- Your admins need **server-admin** rights on the homeserver.
- With open registration off (§0), account creation is admin-driven. Leave
  `features.allowSignUp` unset so the sign-in page offers no sign-up.
- **Decision (later, at org scale):** a token-broker (model B) + bulk/SCIM
  provisioning, if per-admin-token doesn't fit your identity governance.

## 6. IL-4 / data-at-rest posture

- **Client:** nothing at rest — a full reload signs the user out and re-auths.
  Verify against the live server using the IL-4 checks in `verification/README.md`
  (no token in `localStorage`/IndexedDB/disk cache; media only via in-memory blobs).
- **One deliberate carve-out:** the encrypted on-device crypto store —
  see [`crypto-store-at-rest-decision.md`](./crypto-store-at-rest-decision.md).
  Confirm it's covered by your ATO.
- **Decision you own:** crypto-recovery / **escrow vs. pure-E2EE** (lost-security-key
  recovery). Tracked in `docs/ROADMAP.md`.

## 7. Workspace tier (CryptPad documents) — OFF until three things are true

**Leave this tier off unless you have deliberately decided to run it.** It is the only
tier that stands up a service holding document plaintext, so it is the only one with a
governance gate rather than just a config value.

### It does not turn itself on, but the example config WILL turn it on

`addons.workspace.origin` in `deploy/config.example.json` is a placeholder
(`https://workspace.REPLACE-WITH-YOUR-SERVER-NAME`) and that placeholder **parses as a
valid origin**, so an operator who copies the example and edits only the homeserver ends
up with the tier enabled against a host that does not exist. Set
`addons.workspace` to `null`, or delete the block, unless you are running the tier.

What accidental enablement actually costs: a broken UI surface — the Workspace hub
renders and its calls fail. It does NOT create a document store. That needs
`workspace-gateway` deployed with a database and credentials, which is deliberate work.
It is still wrong, and still worth getting right before an operator files a confusing bug.

### The three gates

1. **AO sign-off for gateway-held plaintext.** `workspace-gateway` can read every
   document it holds. `docs/data-at-rest-posture.md` permits this (encrypted +
   access-controlled at rest, not operator-blind) and
   `docs/crypto-recovery-and-archival-decision.md` already forgoes operator-blindness for
   room content — but neither _pre-approves_ it for documents. It is a separate decision
   and belongs to the AO, not to engineering. See
   `docs/superpowers/specs/2026-08-29-workspace-tier-rev4-design.md` §1 and §7.

2. **`identity-link`'s Synapse admin credential is hardened.** This is the sharpest
   object in the deployment. Before it runs anywhere real:
   - scope the credential as narrowly as the homeserver allows, and confirm whether
     Synapse offers anything narrower than full admin for reading `external_ids`;
   - make `identity-link` network-reachable **only** from `workspace-gateway`;
   - set a rotation schedule;
   - confirm every lookup is audited (it logs `{mxid, outcome}` and never the subject).

3. **A real CryptPad round trip is proven.** Mount → `onNewKey` → `onSave` → close →
   reopen, in a browser, against your pinned CryptPad. Also confirm a revoked editor's
   next save is refused. Every layer beneath the editor is verified; the editor itself is
   the integration nobody has exercised end to end.

### Link sharing stays off

`CHAT_WORKSPACE_LINK_SHARING` defaults to `false` and should stay there unless the AO
approves it explicitly. "Anyone signed in with the link" is the classic CUI leak path,
and where any user can register it is not much stronger than the token alone unless you
also require a domain restriction. Links grant **view only** by design.

### Services this tier needs

| Service                | Holds                                 | Notes                                   |
| ---------------------- | ------------------------------------- | --------------------------------------- |
| `workspace-gateway`    | documents, session keys, the ACL      | Postgres; AES-256-GCM at rest           |
| `identity-link`        | **the only Synapse admin credential** | reachable only from the gateway         |
| CryptPad               | the editor                            | its own two origins + its own ATO track |
| Keycloak (or your IdP) | group membership                      | required only for `idp-group` sharing   |

The gateway is reverse-proxied at the same-origin `/workspace` prefix, like `/jam-sync`
and `/design-assets` — there is no gateway origin to configure. Anchor that route with a
TRAILING SLASH (`/workspace/`): a bare prefix also matches `/workspace-host.html`, the
app's own page that frames the editor, and forwarding it to the gateway 401s there and
breaks the editor while every API call still works.

### Known operational gap (follow-up, not a blocker)

Authorization is deliberately **never cached** — every open and every write re-grades.
That is right for releases and writes, but the LIST paths can multiply: candidate
documents × ACL reads × membership checks × identity-link × Keycloak. This has not been
load-tested at realistic tenant size. Add request-local memoization (which does not
weaken revocation — it only stops one request asking the same question repeatedly) and
metrics around `authorize()`, identity-link and membership calls before a large
deployment.

## 8. Decisions the receiving team owns

Collected from above, these are calls this project intentionally left open because
they're environment/ATO-specific:

- [ ] **SIEM destination** for the authoritative audit trail (§4).
- [ ] **Federation posture** — isolated enclave vs. federated (§1).
- [ ] **Escrow vs. pure-E2EE** + lost-key recovery flow (§6).
- [ ] **Provisioning model** — per-admin token (A, shipped) vs. token-broker (B) (§5).
- [ ] **Container registry** + image publishing — `release.yml` builds the tarball +
      SBOM but does **not** push a container image yet (needs a registry + auth
      decision); see the "Releases" note in `deploy/README.md`.

## Pre-go-live checklist

- [ ] Live Synapse up; **dev-only settings removed** (open registration, directory
      allow, inline test users) — §0.
- [ ] TLS at ingress; `/.well-known/matrix/client` served (and `/server` if federating).
- [ ] `config.json` placed — homeserver **pinned**, branding set, `allowSso` correct.
- [ ] CSP `connect-src` pinned to the homeserver; **browser smoke-test** passed.
- [ ] SSO/OIDC configured + tested (if `allowSso: true`).
- [ ] **Workspace tier**: `addons.workspace` is `null` UNLESS §7a's three gates are met —
      AO sign-off for gateway-held plaintext, `identity-link`'s admin credential scoped +
      network-restricted + rotating, and a real CryptPad round trip proven.
- [ ] **Workspace link sharing** left off unless the AO approved it explicitly.
- [ ] Audit → SIEM pipeline live, with retention.
- [ ] Admin accounts provisioned (server-admin); registration closed.
- [ ] IL-4 reload-signs-out verified against the **live** server.
- [ ] Manual verification runbook (`verification/README.md`) run against the live
      server — the behaviors fakes can't cover (aliases, `/search`, power levels,
      authenticated media, the audit hash chain).
