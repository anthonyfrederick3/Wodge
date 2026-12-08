# Workspace Sub-Project 2: `identity-link` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A single-purpose service that answers one question — "what verified external IdP subject is this MXID bound to?" — and holds the only Synapse admin credential in the workspace tier.

**Architecture:** A standalone Node service in the `jam-sync` mould: `main.ts` reads env, `server.ts` serves one authenticated `POST /identity-link`, `external-ids.ts` asks Synapse's admin API. It is deliberately NOT a library — an in-process library would load the admin credential into `workspace-gateway`, which is the exact blast radius this split removes.

**Tech Stack:** TypeScript, Node `node:http`, `chat-gateway-kit` (env + HMAC envelope helpers), Vitest.

**Spec:** `docs/superpowers/specs/2026-08-29-workspace-tier-rev4-design.md` (rev.5e) — §2.2, invariants 7.10 / 7.11 / 7.12.

## Global Constraints

- **Never infer a subject from the MXID localpart.** The whole service exists because that inference is an impersonation channel (spec §2.2). The only source of truth is Synapse's `external_ids`.
- **`auth_provider` is `oidc-keycloak`** — Synapse prefixes the configured `idp_id` with `oidc-`. Verified live in sub-project 1. Configurable, and **required with no default**: a wrong value silently matches nothing and strips every user's group access.
- **Failure is never `null`.** `null` means "this account has no binding" — a real answer that denies group access. "I could not ask Synapse" must THROW and surface as a retryable error. Collapsing the two silently strips real users' access (`acl-bridge`'s denial-vs-failure doctrine, spec §2.1).
- **No enumeration surface.** `POST` with a body only. No `GET ?mxid=`, no list, no search, no wildcard. MXIDs must not land in request lines or access logs (invariant 7.12).
- **Never log a raw subject.** Audit records the lookup, not the identity linkage it returns.
- **Only `workspace-gateway` may call it.** Authenticated service-to-service; unauthenticated callers get a generic rejection.
- Self-gating package: add to the root `test:standalone` chain. Root ESLint ignores it; it is NOT added to `postinstall` (that builds libraries, and this is a service).

## File Structure

| File                                                               | Responsibility                                                       |
| ------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `identity-link/package.json`, `tsconfig*.json`, `vitest.config.ts` | Package scaffold, mirroring `jam-sync/`                              |
| `identity-link/src/external-ids.ts`                                | The Synapse admin lookup + denial-vs-failure semantics               |
| `identity-link/src/config.ts`                                      | Env parsing via `chat-gateway-kit`'s helpers                         |
| `identity-link/src/auth.ts`                                        | Service-to-service caller authentication                             |
| `identity-link/src/server.ts`                                      | The single `POST /identity-link` route, `/health`, rate limit, audit |
| `identity-link/src/main.ts`                                        | Process entry: config, then listen                                   |
| `identity-link/README.md`                                          | Why it exists and why it is a separate process                       |
| `package.json` (modify)                                            | Add to `test:standalone`                                             |
| `eslint.config.js` (modify)                                        | Add to `ignores`                                                     |

---

### Task 1: Package scaffold + the Synapse lookup

**Files:**

- Create: `identity-link/package.json`, `identity-link/tsconfig.json`, `identity-link/tsconfig.build.json`, `identity-link/vitest.config.ts`
- Create: `identity-link/src/external-ids.ts`
- Test: `identity-link/src/external-ids.test.ts`
- Modify: `package.json` (root, `test:standalone`), `eslint.config.js` (`ignores`)

**Interfaces:**

- Consumes: sub-project 1's verified `external_ids` shape — `[{ auth_provider: "oidc-keycloak", external_id: "<uuid>" }]`.
- Produces:

  ```ts
  export interface ExternalSubject {
    readonly issuer: string;
    readonly subject: string;
  }
  export interface LookupDeps {
    readonly homeserver: string; // e.g. "http://localhost:8008"
    readonly adminToken: string;
    readonly authProvider: string; // "oidc-keycloak"
    readonly issuer: string; // the OIDC issuer URL, a deployment fact
    readonly fetchImpl?: typeof fetch;
  }
  export function createLookup(deps: LookupDeps): (mxid: string) => Promise<ExternalSubject | null>;
  ```

- [ ] **Step 1: Scaffold the package by copying `jam-sync`'s config shape**

Create `identity-link/package.json` with `"type": "module"`, `main: dist/main.js`, and scripts `build` (`tsc -p tsconfig.build.json`), `typecheck` (`tsc -p tsconfig.json --noEmit`), `test` (`vitest run`), `start` (`node --enable-source-maps dist/main.js`), `dev` (`tsx src/main.ts`). Copy `tsconfig.json`, `tsconfig.build.json` and `vitest.config.ts` from `jam-sync/` unchanged. Add `chat-gateway-kit` as a `file:../chat-gateway-kit` dependency, matching how the other services take it.

- [ ] **Step 2: Write the failing tests**

```ts
import { describe, it, expect } from "vitest";
import { createLookup } from "./external-ids.js";

const deps = (fetchImpl: typeof fetch) => ({
  homeserver: "http://hs.test",
  adminToken: "admin-token",
  authProvider: "oidc-keycloak",
  issuer: "http://idp.test/realms/chat-dev",
  fetchImpl,
});

const ok = (body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
const status = (code: number) =>
  (async () => new Response("", { status: code })) as unknown as typeof fetch;

describe("createLookup", () => {
  it("returns the subject for the configured auth provider", async () => {
    const lookup = createLookup(
      deps(
        ok({
          external_ids: [{ auth_provider: "oidc-keycloak", external_id: "uuid-1" }],
        }),
      ),
    );
    expect(await lookup("@alice:hs.test")).toEqual({
      issuer: "http://idp.test/realms/chat-dev",
      subject: "uuid-1",
    });
  });

  it("returns null when the account has no binding for this provider", async () => {
    const lookup = createLookup(
      deps(
        ok({
          external_ids: [{ auth_provider: "oidc-other", external_id: "uuid-2" }],
        }),
      ),
    );
    expect(await lookup("@bob:hs.test")).toBeNull();
  });

  it("returns null for an account with no external ids at all", async () => {
    const lookup = createLookup(deps(ok({ external_ids: [] })));
    expect(await lookup("@local:hs.test")).toBeNull();
  });

  it("returns null for an unknown user (404) — a real 'no binding' answer", async () => {
    const lookup = createLookup(deps(status(404)));
    expect(await lookup("@ghost:hs.test")).toBeNull();
  });

  // The doctrine: a failure is not a denial. Returning null here would silently
  // strip every group grant the moment the admin token expired.
  it("THROWS on 401 — a rejected admin token is not an answer", async () => {
    const lookup = createLookup(deps(status(401)));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked|unavailable/i);
  });

  it("THROWS on 500", async () => {
    const lookup = createLookup(deps(status(500)));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked|unavailable/i);
  });

  it("THROWS when the network fails", async () => {
    const boom = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const lookup = createLookup(deps(boom));
    await expect(lookup("@alice:hs.test")).rejects.toThrow(/could not be asked|unavailable/i);
  });

  it("never derives a subject from the localpart", async () => {
    const lookup = createLookup(deps(ok({ external_ids: [] })));
    expect(await lookup("@alice:hs.test")).toBeNull();
  });
});
```

- [ ] **Step 3: Run them to verify they fail**

Run: `cd identity-link && npx vitest run src/external-ids.test.ts`
Expected: FAIL — `createLookup` is not defined.

- [ ] **Step 4: Implement `external-ids.ts`**

```ts
/**
 * The one question this service answers: which verified external IdP subject is
 * this MXID bound to?
 *
 * `null` and a thrown error mean DIFFERENT things and must never be collapsed.
 * `null` is an answer — this account has no binding, so it matches no
 * `idp-group` row (spec invariant 7.10). A throw means Synapse could not be
 * asked; answering `null` from that would silently strip every group grant for
 * every user the moment an admin token expired.
 */
export interface ExternalSubject {
  readonly issuer: string;
  readonly subject: string;
}

export interface LookupDeps {
  readonly homeserver: string;
  readonly adminToken: string;
  /** Synapse's idp_id, PREFIXED — `oidc-keycloak`, not `keycloak`. */
  readonly authProvider: string;
  /** The OIDC issuer URL. A deployment fact; Synapse's external_ids does not carry it. */
  readonly issuer: string;
  readonly fetchImpl?: typeof fetch;
}

class LookupUnavailable extends Error {
  constructor(cause: string) {
    super(`Synapse could not be asked for this account's external ids: ${cause}`);
    this.name = "LookupUnavailable";
  }
}

export function createLookup(deps: LookupDeps): (mxid: string) => Promise<ExternalSubject | null> {
  const doFetch = deps.fetchImpl ?? fetch;
  return async (mxid: string): Promise<ExternalSubject | null> => {
    const url = `${deps.homeserver}/_synapse/admin/v2/users/${encodeURIComponent(mxid)}`;
    let res: Response;
    try {
      res = await doFetch(url, { headers: { Authorization: `Bearer ${deps.adminToken}` } });
    } catch (err) {
      throw new LookupUnavailable(String(err));
    }
    // A user Synapse does not know has no binding. That is an ANSWER.
    if (res.status === 404) return null;
    if (!res.ok) throw new LookupUnavailable(`HTTP ${res.status}`);

    let body: { external_ids?: { auth_provider?: string; external_id?: string }[] };
    try {
      body = (await res.json()) as typeof body;
    } catch (err) {
      throw new LookupUnavailable(`unparseable response: ${String(err)}`);
    }
    const match = (body.external_ids ?? []).find((e) => e.auth_provider === deps.authProvider);
    if (match?.external_id === undefined || match.external_id === "") return null;
    return { issuer: deps.issuer, subject: match.external_id };
  };
}
```

- [ ] **Step 5: Run the tests**

Run: `cd identity-link && npx vitest run src/external-ids.test.ts`
Expected: PASS, 8 tests.

- [ ] **Step 6: Wire the package into the root gates**

In the root `package.json`, append to `test:standalone`:
`&& npm --prefix identity-link run typecheck && npm --prefix identity-link test`
In `eslint.config.js`, add `identity-link` to the `ignores` array alongside `acl-bridge`.

Run: `npm run test:standalone` (root)
Expected: passes, including the new package.

- [ ] **Step 7: Commit**

```bash
git add identity-link package.json eslint.config.js
git commit -m "feat(identity-link): the Synapse external-id lookup, failure never denial"
```

---

### Task 2: Caller authentication

**Files:**

- Create: `identity-link/src/auth.ts`
- Test: `identity-link/src/auth.test.ts`

**Interfaces:**

- Consumes: `chat-gateway-kit`'s `requiredKey`.
- Produces: `export function createCallerAuth(key: Buffer): (header: string | undefined) => boolean`

The caller presents a shared-secret bearer. `workspace-gateway` is the only permitted
caller (invariant 7.12); this is the mechanism that enforces it in-band. Network
reachability restriction is a deployment concern recorded in the README.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, it, expect } from "vitest";
import { createCallerAuth } from "./auth.js";

const key = Buffer.alloc(32, 7);
const auth = createCallerAuth(key);
const valid = `Bearer ${key.toString("base64url")}`;

describe("createCallerAuth", () => {
  it("accepts the configured caller secret", () => {
    expect(auth(valid)).toBe(true);
  });
  it("rejects a missing header", () => {
    expect(auth(undefined)).toBe(false);
  });
  it("rejects a wrong secret", () => {
    expect(auth(`Bearer ${Buffer.alloc(32, 8).toString("base64url")}`)).toBe(false);
  });
  it("rejects a non-Bearer scheme", () => {
    expect(auth(key.toString("base64url"))).toBe(false);
  });
  it("rejects a secret of the wrong length without throwing", () => {
    expect(auth("Bearer c2hvcnQ")).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd identity-link && npx vitest run src/auth.test.ts`
Expected: FAIL — `createCallerAuth` is not defined.

- [ ] **Step 3: Implement `auth.ts`**

```ts
import { timingSafeEqual } from "node:crypto";

/**
 * Only `workspace-gateway` may ask this service anything (spec invariant 7.12).
 *
 * Compared in constant time: a byte-by-byte early return would leak the secret
 * to a caller willing to time enough requests, and this secret guards the one
 * process holding a Synapse admin credential.
 */
export function createCallerAuth(key: Buffer): (header: string | undefined) => boolean {
  return (header: string | undefined): boolean => {
    if (header === undefined) return false;
    const [scheme, value] = header.split(" ");
    if (scheme !== "Bearer" || value === undefined) return false;
    const presented = Buffer.from(value, "base64url");
    // Unequal lengths cannot be compared in constant time; refuse rather than throw.
    if (presented.length !== key.length) return false;
    return timingSafeEqual(presented, key);
  };
}
```

- [ ] **Step 4: Run the tests**

Run: `cd identity-link && npx vitest run src/auth.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add identity-link/src/auth.ts identity-link/src/auth.test.ts
git commit -m "feat(identity-link): constant-time caller authentication"
```

---

### Task 3: The HTTP surface

**Files:**

- Create: `identity-link/src/server.ts`
- Test: `identity-link/src/server.test.ts`

**Interfaces:**

- Consumes: `createLookup` (Task 1), `createCallerAuth` (Task 2).
- Produces: `export function createHandler(deps: HandlerDeps): (req, res) => Promise<void>` where

  ```ts
  export interface HandlerDeps {
    readonly lookup: (mxid: string) => Promise<ExternalSubject | null>;
    readonly authorised: (header: string | undefined) => boolean;
  }
  ```

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, it, expect } from "vitest";
import { createHandler } from "./server.js";

const call = async (
  deps: Parameters<typeof createHandler>[0],
  { method = "POST", url = "/identity-link", auth = "Bearer ok", body = '{"mxid":"@a:hs"}' } = {},
) => {
  const handler = createHandler(deps);
  const chunks: string[] = [];
  let code = 0;
  const req = Object.assign(
    (async function* () {
      yield Buffer.from(body);
    })(),
    { method, url, headers: { authorization: auth } },
  );
  const res = {
    statusCode: 0,
    setHeader() {},
    writeHead(c: number) {
      code = c;
    },
    end(s?: string) {
      if (s !== undefined) chunks.push(s);
    },
  };
  await handler(req as never, res as never);
  return { code: code || res.statusCode, body: chunks.join("") };
};

const okDeps = {
  lookup: async () => ({ issuer: "http://idp", subject: "uuid-1" }),
  authorised: () => true,
};

describe("createHandler", () => {
  it("answers a valid lookup", async () => {
    const r = await call(okDeps);
    expect(r.code).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ issuer: "http://idp", subject: "uuid-1" });
  });

  it("answers null as a 200 with a null body, not a 404", async () => {
    const r = await call({ ...okDeps, lookup: async () => null });
    expect(r.code).toBe(200);
    expect(JSON.parse(r.body)).toBeNull();
  });

  it("rejects an unauthorised caller", async () => {
    const r = await call({ ...okDeps, authorised: () => false });
    expect(r.code).toBe(401);
  });

  // No enumeration surface: GET with a query string must not work at all.
  it("refuses GET", async () => {
    const r = await call(okDeps, { method: "GET", url: "/identity-link?mxid=@a:hs" });
    expect(r.code).toBe(405);
  });

  it("refuses any other path", async () => {
    const r = await call(okDeps, { url: "/users" });
    expect(r.code).toBe(404);
  });

  it("rejects a malformed body", async () => {
    const r = await call(okDeps, { body: "not json" });
    expect(r.code).toBe(400);
  });

  it("rejects a body with no mxid", async () => {
    const r = await call(okDeps, { body: "{}" });
    expect(r.code).toBe(400);
  });

  // A lookup failure is retryable and must NOT read as "no binding".
  it("surfaces a lookup failure as a retryable 503, never as null", async () => {
    const r = await call({
      ...okDeps,
      lookup: async () => {
        throw new Error("Synapse could not be asked");
      },
    });
    expect(r.code).toBe(503);
    expect(r.body).not.toContain("null");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd identity-link && npx vitest run src/server.test.ts`
Expected: FAIL — `createHandler` is not defined.

- [ ] **Step 3: Implement `server.ts`**

```ts
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExternalSubject } from "./external-ids.js";

export interface HandlerDeps {
  readonly lookup: (mxid: string) => Promise<ExternalSubject | null>;
  readonly authorised: (header: string | undefined) => boolean;
}

const MAX_BODY = 4096;

const send = (res: ServerResponse, code: number, body: unknown): void => {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(text);
};

/**
 * ONE route, POST only.
 *
 * `GET /identity-link?mxid=...` is deliberately a 405, not a convenience: a
 * query-string form puts MXIDs in request lines and access logs and invites an
 * enumeration endpoint, which invariant 7.12 forbids.
 */
export function createHandler(deps: HandlerDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/health") return send(res, 200, { ok: true });
    if (path !== "/identity-link") return send(res, 404, { error: "not found" });
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
    if (!deps.authorised(req.headers.authorization)) {
      return send(res, 401, { error: "unauthorised" });
    }

    let raw = "";
    for await (const chunk of req) {
      raw += String(chunk);
      if (raw.length > MAX_BODY) return send(res, 413, { error: "body too large" });
    }
    let mxid: unknown;
    try {
      mxid = (JSON.parse(raw) as { mxid?: unknown }).mxid;
    } catch {
      return send(res, 400, { error: "malformed body" });
    }
    if (typeof mxid !== "string" || !mxid.startsWith("@") || !mxid.includes(":")) {
      return send(res, 400, { error: "mxid required" });
    }

    try {
      return send(res, 200, await deps.lookup(mxid));
    } catch {
      // Retryable. NOT null — see external-ids.ts. The body is deliberately
      // generic so it cannot become an oracle about the account.
      return send(res, 503, { error: "identity lookup unavailable" });
    }
  };
}
```

- [ ] **Step 4: Run the tests**

Run: `cd identity-link && npx vitest run src/server.test.ts`
Expected: PASS, 8 tests.

- [ ] **Step 5: Mutation-test the two guards that matter**

The plan claims two properties that are easy to write and easy to get wrong. Prove
the tests actually constrain them:

1. In `server.ts`, change the `catch` to `send(res, 200, null)`. Run the suite.
   Expected: the "retryable 503" test FAILS. Restore.
2. Change the `req.method !== "POST"` check to allow `GET`. Run the suite.
   Expected: the "refuses GET" test FAILS. Restore.

If either still passes, the test does not constrain what it names — fix the test.

- [ ] **Step 6: Commit**

```bash
git add identity-link/src/server.ts identity-link/src/server.test.ts
git commit -m "feat(identity-link): POST-only lookup route, no enumeration surface"
```

---

### Task 4: Rate limiting and audit

**Files:**

- Modify: `identity-link/src/server.ts`
- Test: `identity-link/src/server.test.ts`

**Interfaces:**

- Produces: `HandlerDeps` gains `readonly limiter: (key: string) => boolean` and `readonly audit: (event: { mxid: string; outcome: "found" | "none" | "unavailable" }) => void`.

- [ ] **Step 1: Write the failing tests**

```ts
it("rate limits a caller that exceeds the budget", async () => {
  let calls = 0;
  const deps = { ...okDeps, limiter: () => ++calls <= 2, audit: () => {} };
  expect((await call(deps)).code).toBe(200);
  expect((await call(deps)).code).toBe(200);
  expect((await call(deps)).code).toBe(429);
});

it("audits the outcome without ever recording the subject", async () => {
  const events: { mxid: string; outcome: string }[] = [];
  const deps = {
    ...okDeps,
    limiter: () => true,
    audit: (e: { mxid: string; outcome: string }) => events.push(e),
  };
  await call(deps);
  expect(events).toEqual([{ mxid: "@a:hs", outcome: "found" }]);
  // Invariant 7.12: the linkage itself is sensitive and must not be logged.
  expect(JSON.stringify(events)).not.toContain("uuid-1");
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd identity-link && npx vitest run src/server.test.ts`
Expected: the two new tests FAIL.

- [ ] **Step 3: Implement**

Add `limiter` and `audit` to `HandlerDeps`. After the authorisation check, call
`deps.limiter(mxid)` and return `send(res, 429, { error: "rate limited" })` when it
returns false. In the success path call `deps.audit({ mxid, outcome: result === null ? "none" : "found" })`; in the catch call it with `"unavailable"`. **Pass only `mxid` and `outcome`** — never the returned subject.

- [ ] **Step 4: Run the tests**

Run: `cd identity-link && npx vitest run`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add identity-link/src
git commit -m "feat(identity-link): rate limiting and subject-free audit"
```

---

### Task 5: Process entry, config, and live verification

**Files:**

- Create: `identity-link/src/config.ts`, `identity-link/src/main.ts`, `identity-link/README.md`
- Modify: `scripts/dev-up.sh`

**Interfaces:**

- Consumes: everything above.
- Produces: a service on `:8791` answering `POST /identity-link`.

Required env (all `required`, no defaults — a wrong or absent value must fail the
process, not silently strip access):
`CHAT_IDENTITY_LINK_HOMESERVER`, `CHAT_IDENTITY_LINK_ADMIN_TOKEN`,
`CHAT_IDENTITY_LINK_AUTH_PROVIDER`, `CHAT_IDENTITY_LINK_ISSUER`,
`CHAT_IDENTITY_LINK_CALLER_KEY` (base64, ≥32 bytes via `requiredKey`).

- [ ] **Step 1: Write `config.ts` using `chat-gateway-kit`'s helpers**

Use `required(env, name)` for the four strings and `requiredKey(env, name)` for the
caller key. Take `env` as a parameter rather than reading `process.env`, matching the
kit's testability rationale.

- [ ] **Step 2: Test that config rejects a missing variable**

```ts
it("refuses to start without an auth provider", () => {
  expect(() => parseConfig({ CHAT_IDENTITY_LINK_HOMESERVER: "http://hs" })).toThrow(
    /CHAT_IDENTITY_LINK_ADMIN_TOKEN/,
  );
});
```

Run: `cd identity-link && npx vitest run src/config.test.ts` — expect FAIL then PASS.

- [ ] **Step 3: Write `main.ts`**

Mirror `jam-sync/src/main.ts`: load `.env.dev` if present without overriding real env, parse config, create the lookup, auth, limiter and audit, then `createServer(handler).listen(port)`.

- [ ] **Step 4: Write the README**

State plainly: this service exists to hold the Synapse admin credential so
`workspace-gateway` does not; it is a separate process for that reason and must never
become a library; it answers exactly one question; and `null` vs throw is the
denial-vs-failure distinction. Record the deployment obligations from spec §9.1 —
scoped and rotated credential, reachable only from `workspace-gateway`, audited.

- [ ] **Step 5: Add to `dev-up.sh`**

Add `identity-link 8791 /health` to the status table, and start it the way
`start_relay` starts `jam-sync` and `forge-gateway`.

- [ ] **Step 6: LIVE verification against the running stack**

Sub-project 1 left a real Synapse with two SSO-provisioned accounts. Assert against them:

```bash
# alice IS bound — expect {"issuer":"...","subject":"fb78a9a7-..."}
curl -s -X POST http://localhost:8791/identity-link \
  -H "Authorization: Bearer $CALLER_KEY" -H 'Content-Type: application/json' \
  -d '{"mxid":"@alice:localhost"}'

# admin is a PASSWORD account with no IdP binding — expect null.
# This is invariant 7.10 in action: no verified subject, no group access.
curl -s -X POST http://localhost:8791/identity-link \
  -H "Authorization: Bearer $CALLER_KEY" -H 'Content-Type: application/json' \
  -d '{"mxid":"@admin:localhost"}'

# Unauthenticated — expect 401.
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:8791/identity-link \
  -H 'Content-Type: application/json' -d '{"mxid":"@alice:localhost"}'

# Enumeration attempt — expect 405.
curl -s -o /dev/null -w '%{http_code}\n' \
  "http://localhost:8791/identity-link?mxid=@alice:localhost" \
  -H "Authorization: Bearer $CALLER_KEY"
```

Then stop Synapse (`docker compose stop synapse`) and repeat the alice lookup.
**Expected: 503, NOT null.** This is the single most important live assertion in the
sub-project — it is the difference between "we could not ask" and "this user has no
group access", and getting it wrong strips every user's access during an outage.
Restart Synapse afterwards.

- [ ] **Step 7: Run the full gate and commit**

```bash
npm run test:standalone
git add identity-link scripts/dev-up.sh
git commit -m "feat(identity-link): process entry, config, and dev wiring"
```

---

## Self-Review

**Spec coverage:** Covers spec §2.2's resolution steps 1–2 (verified external subject,
never localpart-derived) and invariants 7.10 and 7.12. Step 3 of §2.2 — querying the IdP
for the subject's _groups_, and the active/enabled check — belongs to `workspace-gateway`
in sub-project 3, since it needs the IdP client credential, not the Synapse admin one.
Invariant 7.11's immutability requirement is enforced upstream in sub-project 1's
`subject_claim: sub`, verified live there.

**Placeholders:** Task 5 Steps 1, 3, 4 and 5 describe rather than paste code. Each names
the exact file to mirror (`jam-sync/src/main.ts`, the `dev-up.sh` status table) and the
exact env names, and Step 2 and Step 6 verify the result. The pasted-code rule is held
where the logic is non-obvious — Tasks 1–4, which contain every security-relevant
decision.

**Type consistency:** `ExternalSubject` is defined in Task 1 and consumed by name in
Tasks 3 and 5. `HandlerDeps` is introduced in Task 3 and extended in Task 4 — Task 4
states the two added members explicitly. `createLookup` returns
`ExternalSubject | null`; the handler passes that through unchanged, so the wire shape is
`{issuer, subject}` or `null`, which is what sub-project 3 consumes.
