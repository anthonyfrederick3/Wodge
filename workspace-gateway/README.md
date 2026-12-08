# chat-workspace-gateway

Document custody and authorization for the workspace tier. Owns document bytes and
CryptPad session keys, and evaluates an ACL before releasing either.

## Not a proxy

rev.1 of the design proposed reverse-proxying CryptPad and was rejected: CryptPad needs
two origins, cannot run under a sub-path, and needs WebSocket. This gateway does not
proxy CryptPad at all — the editor still loads from CryptPad's own origin. It is a
custody + authorization API, so none of those objections apply. Its precedent is
`jam-sync`, not `forge-gateway`.

## The ACL

A document is a **user-owned object**; access is a gateway-held ACL of
`(principal, capability)` rows over five principal kinds. Matrix cannot express link,
whole-server, group, or owner-not-in-the-room sharing, so the ACL cannot live there.
Only the `room`/`space` kind defers to Matrix.

| Kind             | Value                 | Resolved by                    |
| ---------------- | --------------------- | ------------------------------ |
| `user`           | MXID                  | the ticket's verified user     |
| `room` / `space` | room id               | `readMembership` — `join` only |
| `domain`         | server name           | the MXID's domain              |
| `idp-group`      | **stable group UUID** | identity-link → Keycloak       |
| `link`           | share-token **hash**  | a token presented in a header  |

## Three rules that are not negotiable

**1. Membership means `join`, never readability.** A user who has LEFT a room can still
read its state as-of-leave, so "can read the state" proves neither current membership
nor current access. `membership.ts` uses `readMembership` directly rather than
`canAccessAsUser`, which is TTL-cached — freshness is a property of the call, not a flag
someone can forget.

**2. Failure is never denial.** An unreachable homeserver, identity-link or Keycloak has
not said "no". It surfaces as a generic retryable **503**, never a 403. Answering
"denied" from a component that never answered strips real access silently, and callers
can retry a throw but cannot retry a denial.

**3. Groups are resolved only when they could change the answer.** If a non-group row
already grants what is being asked for, an IdP outage is irrelevant and must not fail
the request. Querying anyway would turn an optional dependency into a global
availability dependency.

## Fresh on release AND on write

Every open and every save re-authorises. There is no authorization cache in this
service, deliberately. Freshness on release alone would let a client that already holds
an edit session keep saving after its grant was revoked — key rotation can cut off live
collaboration, but only the gateway can stop a persisted write.

## Endpoints

| Route                                       | Notes                                                                   |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `POST /workspace/_gateway/session`          | Matrix bearer → whoami → discard → ticket                               |
| `GET /workspace/docs`                       | Visible documents. `?room=<id>` needs the caller JOINED to it           |
| `POST /workspace/docs`                      | Create                                                                  |
| `GET /workspace/docs/:id`                   | Content + key. Graded fresh, and TWICE — see below                      |
| `PUT /workspace/docs/:id`                   | Save. Re-authorises `edit` on every write                               |
| `PATCH /workspace/docs/:id`                 | Rename / archive. Owner only                                            |
| `POST /workspace/docs/:id/session-key`      | Register CryptPad's generated key, compare-and-swapped. Requires `edit` |
| `GET\|POST\|DELETE /workspace/docs/:id/acl` | Owner only                                                              |

**Opening grades twice, deliberately.** `authorize` stops as soon as the requested
level is satisfied, so grading an open at `view` under-reports a caller whose group
row grants `edit` — a read-only editor for someone entitled to write. But grading
only at `edit` would make the IdP decide whether a plain `domain:view` row can open
at all, so an outage would withhold access that never needed it. So: establish
access at `view`, then ATTEMPT the upgrade, keeping `view` when it cannot be
determined. A DEFINITE denial from the second pass wins — it is fresher, and
discarding it would release a key to someone whose access was just revoked.

**`?room=` requires membership.** Authorising only the document let a caller who
could see it another way learn it was shared into a room they are not in — an
association oracle over room metadata, even though no document leaked.

**Grant and revoke parse separately** (`parseGrantPrincipal` / `parseRevokePrincipal`).
They disagree about exactly one thing: a grant MINTS a link token, a revoke names an
existing row by its stored hash. A shared flag left them one edit apart, and revoking
used to re-mint, delete a row that never existed, and report success while the live
link kept working.

## Other invariants

- **Owner-only ACL writes.** An `edit` grant does not let a grantee re-share.
- **Unevaluatable principals are refused at grant time**: a malformed MXID, room id or
  domain, and an `idp-group` named rather than identified. Group NAMES and PATHS are
  mutable; invariant 7.11 requires immutable identifiers, so only a stable UUID is
  accepted.
- **A link grants `view` only.** An edit link would have to carry its token on every
  save and key registration, widening where the secret travels for the riskiest
  audience there is.
- **The share token is not the docId** and only its hash is stored, so a database read
  hands out no working links. It travels in the `x-workspace-share-token` header, never a
  path or query string, and responses carry `Referrer-Policy: no-referrer`.
- **Link sharing defaults OFF** — spec §9.4 makes it a deployment decision an AO may
  forbid outright.
- Documents and session keys are **encrypted at rest** (AES-256-GCM). This is the
  "encrypted" half of `docs/data-at-rest-posture.md`; the ACL is the "access-controlled"
  half. The gateway operator CAN read documents — the deliberate trade of spec §1, which
  needs its own AO sign-off.

## Environment

See `src/config.ts`. Everything is required-with-no-default except
`CHAT_WORKSPACE_LINK_SHARING` (defaults **off**) and `CHAT_WORKSPACE_PORT` (8792).

## Gating

```sh
npm run typecheck && npm test
```

Root `npm run test:standalone` runs both; root ESLint ignores this directory.
