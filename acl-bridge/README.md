# chat-acl-bridge

Derives board capabilities from a user's **own** Matrix access token.

## Why it holds no credentials

Every check here is a request the caller could have made themselves. The service
never holds a privileged token, so **the homeserver stays the authority** and a
compromise of this process grants an attacker nothing they did not already have.

`readBoardRoom` leans on that directly: reading a room's state event succeeds
only for users who can see that room's state, so one call proves membership
_and_ resource existence without this service deciding anything.

## Gating

This package gates itself and is excluded from the root toolchain:

- root `eslint.config.js` lists `acl-bridge` in `ignores`
- root Vitest collects only `src/**` and `packages/**`

Run its own gates from this directory:

```sh
npm run typecheck
npm test
npm run build     # tsconfig.build.json — excludes *.test.ts from dist/
```

## The capability mapping is duplicated on purpose

`src/capability.ts` mirrors
`packages/contracts/src/boards/capability.ts`, which is the **authority**. The
two are separate deployables with separate toolchains, so the code cannot be
shared literally — but they must return the same set for the same power level.
If they diverge, the UI offers a user affordances this bridge then refuses for
the same board.

Change one, change the other.

## Denial vs failure

Both entry points distinguish **"the homeserver said no"** from **"the
homeserver did not answer"**, and never collapse the second into the first:

| Call             | Denies (`false` / `Invalid token`) | Throws (unavailable)         |
| ---------------- | ---------------------------------- | ---------------------------- |
| `readBoardRoom`  | 403, 404                           | 401, 429, 5xx, anything else |
| `verifyToken`    | 401                                | 429, 5xx, anything else      |
| `readPowerLevel` | —                                  | any non-OK                   |

A rate-limited or restarting homeserver has not answered the question. Treating
that as a denial is a permission decision made from a response nobody read, and
callers can retry a throw but cannot retry a `false`. For `verifyToken` the
consequence is concrete: a caller that reads every failure as an invalid token
signs the user out because the homeserver briefly restarted.

## Cache scoping

`canAccess(token, resourceId, roomId)` keys on **all three**. The plan specified
`` `${token}:${resourceId}` ``, which is a privilege-escalation bug: the same
board id asked about in a second room would return the first room's grant, so a
non-member inherits whatever rights they held elsewhere. It is also
delimiter-unsafe — a token or id containing `:` shifts the key.

Grants are copied out of the cache. The cache holds one object and hands it to
every later caller, so a consumer calling `capabilities.delete(...)` would
otherwise revoke that right for everyone until the entry expired.

## What denies, and what throws

Only a homeserver that **actually rejected the credentials** produces
`allowed: false`. Everything else throws and is never cached:

| Failure                    | `canAccess`                                 |
| -------------------------- | ------------------------------------------- |
| 401 from `whoami`          | denies (`Invalid access token`)             |
| room state 403/404         | denies (`Not a member of the owning room`)  |
| 429 / 5xx anywhere         | **throws** `AclError("unavailable")`        |
| `whoami` missing `user_id` | **throws** `AclError("malformed-response")` |
| any other error            | **throws** unchanged                        |

A homeserver that answered with garbage, or was briefly down, has not rejected
anyone's token. Caching that as a denial tells the user their credentials are
bad for a full TTL, for a fault that was never theirs — and a `TypeError` from a
bug in this process must never masquerade as an authentication failure.

## Invalidation during an in-flight load

`invalidate` bumps a per-key generation, and a load commits its result only if
its generation is still current. Deleting the in-flight entry is not enough: the
old promise keeps running and writes its value when it resolves, so a
revocation issued while an `allowed` read was outstanding would be undone the
instant that read completed — restoring the grant for a full TTL.

## Forcing a fresh derivation

Both grading calls take an optional `{ fresh: true }`, which drops the cached
grade **and any load in flight for it** before deriving again. A caller
authorising a mutation uses it; a caller answering a read does not, or the cache
stops being one.

It is not the same as calling `invalidateUser` and then asking. Between those
two calls a concurrent reader can install a load that the caller then joins —
fresh as of _its_ start, but a start the caller did not choose, and possibly
earlier than the revocation it is checking for. `fresh` invalidates and loads
with nothing awaited in between, so the caller gets its own derivation.

## Deviations from the Stage 0 plan

- **`NodeNext` module resolution, and imports carry `.js`.** The plan specified
  `moduleResolution: "bundler"` with `.ts` import extensions, which cannot
  typecheck while emitting (`allowImportingTsExtensions` requires `noEmit`) and
  would emit extensionless imports that Node ESM refuses at runtime. This
  matches `archival-bot`, the sibling Node service.
- **`canAccess` throws on an unavailable homeserver** instead of returning a
  denial, and the cache key includes `roomId` (see above). The plan's
  `catch { return DENIED(...) }` would have cached a 5xx as "not a member".
- **Failures carry an `AclError` code** rather than a message. The denial/outage
  distinction has to survive crossing module boundaries; matching on
  `error.message` would make the first reworded string start caching outages as
  denials.
- **Room ids are not `%21`-encoded.** The plan's expected URL assumed
  `encodeURIComponent` escapes `!`. It does not — `!` is an RFC 3986 sub-delim,
  legal unencoded in a path segment, and matrix-js-sdk sends it the same way.
