# chat-identity-link

Answers exactly one question:

```
POST /identity-link   { "mxid": "@alice:agency.gov" }
  ->  { "issuer": "...", "subject": "..." }   |   null
```

## Why it is a separate process

`workspace-gateway` needs a user's IdP groups to evaluate an `idp-group` ACL row.
Getting there requires the user's **verified external subject**, and the only
authoritative source is Synapse's `external_ids` — which needs a **server admin**
credential.

`workspace-gateway` must not hold that credential. `acl-bridge`'s doctrine is that a
service holding no privileged token grants an attacker nothing on compromise, and the
gateway already holds document custody; adding Synapse admin to it would mean one
compromise yields the whole homeserver.

So the credential lives here, in a process that can do nothing else.

**This must never become a library.** `acl-bridge` and `board-identity` are in-process
libraries, and copying their shape would load the admin token into the gateway's own
process — the exact blast radius this split exists to remove. The deployment shape is
`jam-sync`'s: a standalone service with its own env and its own gate.

## `null` is an answer; a throw is not

| Result              | Meaning                     | Caller does                                 |
| ------------------- | --------------------------- | ------------------------------------------- |
| `{issuer, subject}` | bound to this IdP subject   | resolve groups                              |
| `null`              | this account has NO binding | matches no `idp-group` row (invariant 7.10) |
| `503`               | Synapse could not be asked  | **retry** — never treat as `null`           |

Collapsing the last two is the failure mode this service is written to avoid. A `null`
returned because an admin token expired would silently strip every group grant for every
user in the deployment, and callers cannot retry a `null`. `404` from Synapse is the one
non-OK status that IS an answer: an account the homeserver does not know has no binding.

## The localpart is never consulted

Deriving a subject from the MXID localpart is an impersonation channel. Synapse keeps
`subject_claim` and `localpart_template` separately; a localpart may be user-chosen,
normalised, collision-suffixed, or reused after deactivation, and `allow_existing_users`
binds OIDC logins to pre-existing accounts. A password account whose localpart collides
with a real IdP subject would inherit that subject's groups. See spec §2.2.

## No enumeration surface

`POST` only, with a body. `GET /identity-link?mxid=...` is a `405`, not a convenience:
a query-string form puts MXIDs in request lines and access logs and makes the natural
implementation an enumeration endpoint. There is no list, search or wildcard. Requests
are authenticated with a constant-time compared shared secret and rate limited per MXID.

The audit line records the MXID asked about and the outcome — **never the subject**. The
`{issuer, subject}` linkage is itself sensitive: it correlates Matrix accounts to IdP
records, and logging it would put in a file the correlation this door exists to guard.

## Deployment obligations (spec §9.1)

- The Synapse admin credential is scoped as narrowly as the homeserver allows, and rotated.
- This service is network-reachable **only** from `workspace-gateway`.
- Every lookup is audited.
- If Synapse ever offers a narrower grant than full admin for reading `external_ids`, use it.
- If MAS / MSC3861 lands, the access token becomes introspectable for its subject and this
  service should be **retired**, not kept.

## Environment

All required; the process exits rather than starting with a guess.

| Variable                           | Notes                                                        |
| ---------------------------------- | ------------------------------------------------------------ |
| `CHAT_IDENTITY_LINK_HOMESERVER`    | e.g. `http://localhost:8008`                                 |
| `CHAT_IDENTITY_LINK_ADMIN_TOKEN`   | Synapse server-admin access token                            |
| `CHAT_IDENTITY_LINK_AUTH_PROVIDER` | **`oidc-keycloak`** — Synapse prefixes `idp_id` with `oidc-` |
| `CHAT_IDENTITY_LINK_ISSUER`        | the OIDC issuer URL; `external_ids` does not carry it        |
| `CHAT_IDENTITY_LINK_CALLER_KEY`    | base64, ≥32 bytes                                            |
| `CHAT_IDENTITY_LINK_PORT`          | default `8791`                                               |

## Gating

```sh
npm run typecheck && npm test
```

Root `npm run test:standalone` runs both; root ESLint ignores this directory.
