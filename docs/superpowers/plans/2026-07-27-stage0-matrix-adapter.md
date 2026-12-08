# Stage 0 — Matrix Adapter Implementation Plan (Chat)

> **For agentic workers:** Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the board system's host ports over Matrix, so Chat can host boards.

**Architecture:** The board system lives in `board-kit` and knows nothing about Matrix. This plan supplies the other side: an ACL bridge that derives capabilities from room membership and power levels, a narrow board surface on `MatrixDataLayer`, and implementations of `BoardCatalog` and `CommentStore`.

**Tech Stack:** TypeScript 5.7, Node ≥22 for the ACL bridge, Matrix room state and timeline events.

---

## This plan is one half of Stage 0

Stage 0 spans two repos. **Task numbers are shared across both documents and deliberately have gaps** — a reference like "the fake engine (Task 4)" resolves the same way from either side.

| Tasks      | Repo          | What                                                                                         |
| ---------- | ------------- | -------------------------------------------------------------------------------------------- |
| 1–5, 10–15 | **board-kit** | Contracts, fake engine, shell, comment UI — see `board-kit/docs/plans/stage0-board-shell.md` |
| 6–7        | Chat          | ACL bridge: token verification, capability mapping                                           |
| 8          | Chat          | Board state surface on `MatrixDataLayer`                                                     |
| 9          | Chat          | Matrix `BoardCatalog` implementation                                                         |
| 16         | Chat          | Matrix `CommentStore` implementation                                                         |

These tasks depend only on the **ports**, which already exist in `@board-kit/contracts/host`. They can start immediately and in parallel with the board-kit half.

## Global Constraints

- **Implement the ports; do not redefine them.** `BoardCatalog` and `CommentStore` are declared in `@board-kit/contracts/host`. Matrix concepts — power levels, state events, `m.thread` — stay on this side of that boundary.
- **`boardsEnabled`/`enableBoards` are not port methods.** They surface as `capabilities()` plus an opaque `setupAction`. The shell renders a label and calls `run()`; it must never learn what a power level is.
- **Board content is server-readable** (spec §4.4) — requires organisational sign-off before this work starts.
- **Authorisation derives from the user's own access token.** No component holds privileged credentials; the homeserver stays the authority.
- **Two permission models, deliberately different.** The catalogue lives in room state, which Matrix defaults to PL 50, so a room must opt in. Comments live in the timeline, where `events_default` is 0, so they need no opt-in at all.
- **`Set` never crosses a wire.** `CapabilitySet` is a `ReadonlySet` in the contract but an array in any JSON payload; decode at the boundary, exactly once.

## Acceptance

Chat satisfies `BoardCatalog` and `CommentStore` such that board-kit's shell runs unmodified against a real homeserver, with a non-member refused server-side.

---

### Task 6: ACL bridge — token verification and room access

**Files:**

- Create: `acl-bridge/package.json`, `acl-bridge/tsconfig.json`
- Create: `acl-bridge/src/verify-token.ts`, `acl-bridge/src/verify-token.test.ts`
- Create: `acl-bridge/src/room-access.ts`, `acl-bridge/src/room-access.test.ts`
- Modify: root `eslint.config.js` (add to `ignores`)

**Interfaces:**

- Consumes: nothing (standalone toolchain).
- Produces: `verifyToken(hs, token, fetchImpl?)`, `readBoardRoom(hs, token, resourceId, roomId, fetchImpl?)`, `readPowerLevel(hs, token, roomId, userId, fetchImpl?)`.

- [ ] **Step 1: Scaffold the package**

`acl-bridge/package.json`:

```json
{
  "name": "chat-acl-bridge",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "dist/index.js",
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "test": "vitest run"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "typescript": "^5.7.0",
    "vitest": "^3.0.0"
  },
  "engines": { "node": ">=22" }
}
```

`acl-bridge/tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "outDir": "dist",
    "types": ["vitest/globals", "node"]
  },
  "include": ["src"]
}
```

Add `"acl-bridge"` to the `ignores` array in the root `eslint.config.js`, alongside `archival-bot` — it gates itself.

- [ ] **Step 2: Write the failing token test**

`acl-bridge/src/verify-token.test.ts`:

```ts
import { verifyToken } from "./verify-token.ts";

it("returns the user id for a valid token", async () => {
  const fetchImpl = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ user_id: "@alice:example.org" }),
  });
  expect(await verifyToken("https://hs.example.org", "tok", fetchImpl)).toBe("@alice:example.org");
  expect(fetchImpl).toHaveBeenCalledWith(
    "https://hs.example.org/_matrix/client/v3/account/whoami",
    { headers: { Authorization: "Bearer tok" } },
  );
});

it("rejects an invalid token", async () => {
  const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 401 });
  await expect(verifyToken("https://hs.example.org", "bad", fetchImpl)).rejects.toThrow(
    /invalid token/i,
  );
});

it("rejects a malformed whoami response", async () => {
  const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
  await expect(verifyToken("https://hs.example.org", "tok", fetchImpl)).rejects.toThrow(/user_id/i);
});
```

- [ ] **Step 3: Run it to verify it fails**

```bash
cd acl-bridge && npx vitest run src/verify-token.test.ts
```

Expected: FAIL — module not found.

- [ ] **Step 4: Implement token verification**

`acl-bridge/src/verify-token.ts`:

```ts
export type FetchLike = (
  url: string,
  init?: { headers: Record<string, string> },
) => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>;

export const verifyToken = async (
  homeserver: string,
  token: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<string> => {
  const res = await fetchImpl(`${homeserver}/_matrix/client/v3/account/whoami`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error("Invalid token");
  const body = (await res.json()) as { user_id?: string };
  if (!body.user_id) throw new Error("Invalid token: no user_id in whoami response");
  return body.user_id;
};
```

- [ ] **Step 5: Run it to verify it passes**

```bash
cd acl-bridge && npx vitest run src/verify-token.test.ts
```

Expected: PASS.

- [ ] **Step 6: Write the failing room-access test**

`acl-bridge/src/room-access.test.ts`:

```ts
import { readBoardRoom, readPowerLevel } from "./room-access.ts";

it("confirms board ownership when the state event is readable", async () => {
  const fetchImpl = vi
    .fn()
    .mockResolvedValue({ ok: true, json: () => Promise.resolve({ title: "Kickoff" }) });
  expect(
    await readBoardRoom("https://hs.example.org", "tok", "board-1", "!room:example.org", fetchImpl),
  ).toBe(true);
  expect(fetchImpl).toHaveBeenCalledWith(
    "https://hs.example.org/_matrix/client/v3/rooms/%21room%3Aexample.org/state/us.teambespin.chat.board/board-1",
    { headers: { Authorization: "Bearer tok" } },
  );
});

it("denies when the user cannot read room state", async () => {
  const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 403 });
  expect(
    await readBoardRoom("https://hs.example.org", "tok", "board-1", "!room:example.org", fetchImpl),
  ).toBe(false);
});

it("reads a user's power level, falling back to users_default", async () => {
  const fetchImpl = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ users_default: 0, users: { "@bob:example.org": 50 } }),
  });
  expect(
    await readPowerLevel(
      "https://hs.example.org",
      "tok",
      "!r:example.org",
      "@bob:example.org",
      fetchImpl,
    ),
  ).toBe(50);
  expect(
    await readPowerLevel(
      "https://hs.example.org",
      "tok",
      "!r:example.org",
      "@eve:example.org",
      fetchImpl,
    ),
  ).toBe(0);
});
```

- [ ] **Step 7: Run it to verify it fails**

```bash
cd acl-bridge && npx vitest run src/room-access.test.ts
```

Expected: FAIL — module not found.

- [ ] **Step 8: Implement room access**

`acl-bridge/src/room-access.ts`:

```ts
import type { FetchLike } from "./verify-token.ts";

const BOARD_STATE_TYPE = "us.teambespin.chat.board";

/**
 * Reading a room's state event succeeds only for users who can see that room's
 * state. One call proves membership AND resource existence — the homeserver
 * enforces it, so this service holds no privileged credentials.
 */
export const readBoardRoom = async (
  homeserver: string,
  token: string,
  resourceId: string,
  roomId: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<boolean> => {
  const url = `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${BOARD_STATE_TYPE}/${encodeURIComponent(resourceId)}`;
  return (await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } })).ok;
};

export const readPowerLevel = async (
  homeserver: string,
  token: string,
  roomId: string,
  userId: string,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<number> => {
  const url = `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error("Cannot read power levels");
  const body = (await res.json()) as { users_default?: number; users?: Record<string, number> };
  return body.users?.[userId] ?? body.users_default ?? 0;
};
```

- [ ] **Step 9: Run it to verify it passes**

```bash
cd acl-bridge && npx vitest run
```

Expected: PASS, all six cases.

- [ ] **Step 10: Commit**

```bash
git add acl-bridge eslint.config.js
git commit -m "feat(acl-bridge): Matrix token verification and room access checks"
```

---

### Task 7: ACL bridge — capability mapping and caching

**Files:**

- Create: `acl-bridge/src/capability.ts`, `acl-bridge/src/capability.test.ts`
- Create: `acl-bridge/src/cache.ts`, `acl-bridge/src/cache.test.ts`
- Create: `acl-bridge/src/index.ts`, `acl-bridge/src/index.test.ts`

**Interfaces:**

- Consumes: Task 6.
- Produces: `capabilitiesFor(powerLevel, config)`, `createTtlCache(ttlMs, now?)`, `createAclBridge(config)` exposing `canAccess(token, resourceId, roomId)` returning `{ allowed, capabilities, reason? }`.

- [ ] **Step 1: Write the failing capability-mapping test**

`acl-bridge/src/capability.test.ts`:

```ts
import { capabilitiesFor } from "./capability.ts";

const DEFAULTS = { managerPowerLevel: 50, editPowerLevel: 0 };

it("grants view, comment, edit, export and inspect to an ordinary member", () => {
  const caps = capabilitiesFor(0, DEFAULTS);
  expect([...caps].sort()).toEqual(["comment", "edit", "export", "inspect", "view"]);
});

it("grants the same set to a moderator (management is separate from capability)", () => {
  expect([...capabilitiesFor(50, DEFAULTS)].sort()).toEqual([
    "comment",
    "edit",
    "export",
    "inspect",
    "view",
  ]);
});

it("withholds edit below the edit threshold", () => {
  const caps = capabilitiesFor(0, { managerPowerLevel: 50, editPowerLevel: 25 });
  expect(caps.has("edit")).toBe(false);
  expect(caps.has("comment")).toBe(true);
  expect(caps.has("view")).toBe(true);
});
```

Management rights (rename, delete, restore) are deliberately not capabilities — they act on the board record, not the document, and are checked separately by the shell against power level.

- [ ] **Step 2: Run it to verify it fails**

```bash
cd acl-bridge && npx vitest run src/capability.test.ts
```

Expected: FAIL — module not found.

- [ ] **Step 3: Implement capability mapping**

`acl-bridge/src/capability.ts`:

```ts
export type Capability = "view" | "comment" | "edit" | "export" | "inspect";

export interface CapabilityConfig {
  /** PL at or above which a member may manage the board record. */
  managerPowerLevel: number;
  /** PL at or above which a member may mutate the document. */
  editPowerLevel: number;
}

export const capabilitiesFor = (powerLevel: number, config: CapabilityConfig): Set<Capability> => {
  const caps = new Set<Capability>(["view", "comment", "export", "inspect"]);
  if (powerLevel >= config.editPowerLevel) caps.add("edit");
  return caps;
};

export const canManage = (powerLevel: number, config: CapabilityConfig): boolean =>
  powerLevel >= config.managerPowerLevel;
```

- [ ] **Step 4: Run it to verify it passes**

```bash
cd acl-bridge && npx vitest run src/capability.test.ts
```

Expected: PASS.

- [ ] **Step 5: Write the failing cache test**

`acl-bridge/src/cache.test.ts`:

```ts
import { createTtlCache } from "./cache.ts";

it("returns a cached value within the ttl", async () => {
  let calls = 0;
  const clock = { now: 0 };
  const cache = createTtlCache<string>(1000, () => clock.now);
  const load = () => {
    calls += 1;
    return Promise.resolve("v");
  };
  await cache.get("k", load);
  clock.now = 500;
  await cache.get("k", load);
  expect(calls).toBe(1);
});

it("reloads after the ttl expires", async () => {
  let calls = 0;
  const clock = { now: 0 };
  const cache = createTtlCache<string>(1000, () => clock.now);
  const load = () => {
    calls += 1;
    return Promise.resolve("v");
  };
  await cache.get("k", load);
  clock.now = 1500;
  await cache.get("k", load);
  expect(calls).toBe(2);
});

it("reloads after explicit invalidation", async () => {
  let calls = 0;
  const cache = createTtlCache<string>(10_000, () => 0);
  const load = () => {
    calls += 1;
    return Promise.resolve("v");
  };
  await cache.get("k", load);
  cache.invalidate("k");
  await cache.get("k", load);
  expect(calls).toBe(2);
});
```

The injected clock keeps these deterministic without fake timers.

- [ ] **Step 6: Run it to verify it fails, then implement**

```bash
cd acl-bridge && npx vitest run src/cache.test.ts
```

Expected: FAIL. Then `acl-bridge/src/cache.ts`:

```ts
export interface TtlCache<T> {
  get(key: string, load: () => Promise<T>): Promise<T>;
  invalidate(key: string): void;
}

export const createTtlCache = <T>(
  ttlMs: number,
  now: () => number = () => Date.now(),
): TtlCache<T> => {
  const entries = new Map<string, { value: T; expiresAt: number }>();
  return {
    get: async (key, load) => {
      const hit = entries.get(key);
      if (hit && hit.expiresAt > now()) return hit.value;
      const value = await load();
      entries.set(key, { value, expiresAt: now() + ttlMs });
      return value;
    },
    invalidate: (key) => {
      entries.delete(key);
    },
  };
};
```

- [ ] **Step 7: Write the failing bridge test**

`acl-bridge/src/index.test.ts`:

```ts
import { createAclBridge } from "./index.ts";

const build = (powerLevel: number, readable = true) =>
  createAclBridge({
    homeserver: "https://hs.example.org",
    ttlMs: 60_000,
    capabilities: { managerPowerLevel: 50, editPowerLevel: 0 },
    deps: {
      verifyToken: () => Promise.resolve("@alice:example.org"),
      readBoardRoom: () => Promise.resolve(readable),
      readPowerLevel: () => Promise.resolve(powerLevel),
    },
  });

it("grants a member the full capability set", async () => {
  const grant = await build(0).canAccess("tok", "board-1", "!room:example.org");
  expect(grant.allowed).toBe(true);
  expect(grant.capabilities.has("edit")).toBe(true);
});

it("denies a non-member", async () => {
  const grant = await build(0, false).canAccess("tok", "board-1", "!room:example.org");
  expect(grant.allowed).toBe(false);
  expect(grant.capabilities.size).toBe(0);
  expect(grant.reason).toMatch(/not a member/i);
});

it("denies an invalid token without consulting room state", async () => {
  const readBoardRoom = vi.fn();
  const bridge = createAclBridge({
    homeserver: "https://hs.example.org",
    ttlMs: 60_000,
    capabilities: { managerPowerLevel: 50, editPowerLevel: 0 },
    deps: {
      verifyToken: () => Promise.reject(new Error("Invalid token")),
      readBoardRoom,
      readPowerLevel: () => Promise.resolve(100),
    },
  });
  const grant = await bridge.canAccess("bad", "board-1", "!room:example.org");
  expect(grant.allowed).toBe(false);
  expect(readBoardRoom).not.toHaveBeenCalled();
});
```

- [ ] **Step 8: Run it to verify it fails, then implement**

```bash
cd acl-bridge && npx vitest run src/index.test.ts
```

Expected: FAIL. Then `acl-bridge/src/index.ts`:

```ts
import { createTtlCache } from "./cache.ts";
import {
  capabilitiesFor,
  canManage,
  type Capability,
  type CapabilityConfig,
} from "./capability.ts";
import { verifyToken as defaultVerifyToken } from "./verify-token.ts";
import {
  readBoardRoom as defaultReadBoardRoom,
  readPowerLevel as defaultReadPowerLevel,
} from "./room-access.ts";

export interface AccessGrant {
  allowed: boolean;
  capabilities: Set<Capability>;
  canManage: boolean;
  reason?: string;
}

export interface AclBridgeConfig {
  homeserver: string;
  ttlMs: number;
  capabilities: CapabilityConfig;
  deps?: {
    verifyToken: (hs: string, token: string) => Promise<string>;
    readBoardRoom: (
      hs: string,
      token: string,
      resourceId: string,
      roomId: string,
    ) => Promise<boolean>;
    readPowerLevel: (hs: string, token: string, roomId: string, userId: string) => Promise<number>;
  };
}

const DENIED = (reason: string): AccessGrant => ({
  allowed: false,
  capabilities: new Set<Capability>(),
  canManage: false,
  reason,
});

export const createAclBridge = (config: AclBridgeConfig) => {
  const deps = config.deps ?? {
    verifyToken: defaultVerifyToken,
    readBoardRoom: defaultReadBoardRoom,
    readPowerLevel: defaultReadPowerLevel,
  };
  const cache = createTtlCache<AccessGrant>(config.ttlMs);

  return {
    /** resourceId is opaque — a board id today, any future resource tomorrow. */
    canAccess: (token: string, resourceId: string, roomId: string): Promise<AccessGrant> =>
      cache.get(`${token}:${resourceId}`, async () => {
        let userId: string;
        try {
          userId = await deps.verifyToken(config.homeserver, token);
        } catch {
          return DENIED("Invalid access token");
        }
        if (!(await deps.readBoardRoom(config.homeserver, token, resourceId, roomId))) {
          return DENIED("Not a member of the owning room");
        }
        const pl = await deps.readPowerLevel(config.homeserver, token, roomId, userId);
        return {
          allowed: true,
          capabilities: capabilitiesFor(pl, config.capabilities),
          canManage: canManage(pl, config.capabilities),
        };
      }),
    invalidate: (token: string, resourceId: string) => {
      cache.invalidate(`${token}:${resourceId}`);
    },
  };
};
```

- [ ] **Step 9: Run everything to verify it passes**

```bash
cd acl-bridge && npx vitest run && npm run typecheck
```

Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add acl-bridge
git commit -m "feat(acl-bridge): capability mapping, TTL cache and canAccess API"
```

---

### Task 8: Board state surface on `MatrixDataLayer`

`createBoardCatalog` needs to read and write `us.teambespin.chat.board` room state and to manage the power-level opt-in. **`MatrixDataLayer` exposes none of that**: it has no arbitrary state-event API, `PowerLevelsDTO` omits `state_default` entirely, and `setPowerLevel(roomId, userId, level)` sets a _user's_ level — it cannot grant an _event type_ to PL 0. The catalogue is unimplementable until this lands.

**Files:**

- Modify: `packages/contracts/src/data-layer.ts`, `packages/contracts/src/dtos/rooms.ts`
- Modify: `packages/contracts/src/conformance/` (extend the data-layer suite)
- Modify: `src/data/in-memory-data-layer.ts`, `src/data/web/`, `src/data/tauri/`

**Interfaces:**

- Consumes: `BoardKind` (Task 1).
- Produces: four methods on `MatrixDataLayer` — `listBoardEvents`, `putBoardEvent`, `boardsEnabled`, `enableBoards` — plus `BoardStateEventDTO`.

> **One interface change ≙ N implementation changes.** Per the existing architectural rule, adding a method here means updating the web, Tauri and in-memory layers or failing review. That cost is the reason this surface is deliberately narrow and board-shaped rather than a general `getStateEvent`/`setStateEvent` pair — arbitrary room-state access is a far broader capability than boards need, and every adapter would owe an implementation of it forever.

- [ ] **Step 1: Write the failing conformance cases**

Add to the data-layer conformance suite, so all three adapters are held to the same behaviour:

```ts
it("returns no board events for a room with none", async () => {
  const layer = await createLayer();
  expect(await layer.listBoardEvents("!empty:example.org")).toEqual([]);
});

it("round-trips a board state event", async () => {
  const layer = await createLayer();
  await layer.putBoardEvent("!room:example.org", "board-1", {
    kind: "jam",
    title: "Kickoff",
    lifecycle: "active",
    createdBy: "@a:example.org",
    createdAt: 0,
    updatedAt: 0,
  });
  const [event] = await layer.listBoardEvents("!room:example.org");
  expect(event).toMatchObject({ boardId: "board-1", content: { title: "Kickoff" } });
});

it("reports boards disabled in a known room that has not opted in", async () => {
  const layer = await createLayer();
  const room = await layer.createRoom({ name: "Fresh", visibility: "private", invite: [] });
  expect(await layer.boardsEnabled(room.id)).toBe(false);
});

it("rejects an unknown room rather than reporting it disabled", async () => {
  const layer = await createLayer();
  await expect(layer.boardsEnabled("!nonexistent:example.org")).rejects.toMatchObject({
    code: "NotFound",
  });
});

it("reports boards enabled after enableBoards", async () => {
  const layer = await createLayer();
  await layer.enableBoards("!room:example.org");
  expect(await layer.boardsEnabled("!room:example.org")).toBe(true);
});

it("emits a structural room.updated when a board event is written", async () => {
  const layer = await createLayer();
  const seen: { changed?: string }[] = [];
  const off = layer.subscribe("room.updated", (e) => seen.push(e));
  await layer.putBoardEvent("!room:example.org", "board-1", {
    kind: "jam",
    title: "Kickoff",
    lifecycle: "active",
    createdBy: "@a:example.org",
    createdAt: 0,
    updatedAt: 0,
  });
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]?.changed).toBeUndefined(); // structural, not "activity"
  off();
});

it("preserves unrelated power-level settings when enabling", async () => {
  const layer = await createLayer();
  const before = await layer.getPowerLevels("!room:example.org");
  await layer.enableBoards("!room:example.org");
  const after = await layer.getPowerLevels("!room:example.org");
  expect(after.users).toEqual(before.users);
  expect(after.redact).toBe(before.redact);
});
```

Two cases carry the weight. The `room.updated` case is what makes board lists refresh at all — an adapter that writes state silently would leave every open client stale. And `enableBoards` merges into `m.room.power_levels`, so clobbering the rest of that event would break moderation for the whole room.

- [ ] **Step 2: Run to verify it fails**

```bash
npx vitest run packages/contracts src/data
```

Expected: FAIL — the four methods do not exist.

- [ ] **Step 3: Extend the contract**

In `packages/contracts/src/data-layer.ts`, extend the existing `./dtos/rooms` type import with the two new DTOs — the file imports every DTO explicitly, so referencing them without adding them there fails with `TS2304`:

```ts
import type {
  /* …existing room DTOs… */
  BoardEventContentDTO,
  BoardStateEventDTO,
} from "./dtos/rooms";
```

Then, in the Admin section beside `getPowerLevels`:

```ts
  // ─── Boards ────────────────────────────────────────────────────────────
  /** Board catalogue entries for a room, from `us.teambespin.chat.board` state. */
  listBoardEvents(roomId: string): Promise<BoardStateEventDTO[]>;
  /** Create or replace one board's catalogue entry. Requires the room opt-in. */
  putBoardEvent(roomId: string, boardId: string, content: BoardEventContentDTO): Promise<void>;
  /**
   * Whether an ordinary member may create boards here. The adapter owns the
   * Matrix arithmetic — an event type absent from `events` requires
   * `state_default`, not zero — so callers never see raw power-level fields.
   * Rejects with `NotFound` for an unknown room, matching `getPowerLevels`:
   * "unknown" and "not opted in" are different answers and must not collapse.
   */
  boardsEnabled(roomId: string): Promise<boolean>;
  /** Grant `us.teambespin.chat.board` to the default user level. Requires PL to change power levels. */
  enableBoards(roomId: string): Promise<void>;
```

**`boardsEnabled` returns a boolean, not power levels.** `PowerLevelsDTO` is a normalised app-facing shape (`defaultUserLevel`, `events`, `ownLevel`) that deliberately omits `state_default`; pushing the comparison up to the board layer would either leak raw Matrix fields into the DTO or invite a wrong answer computed from the fields that _are_ exposed. The adapter already speaks Matrix — let it answer the question.

Add the DTOs to `packages/contracts/src/dtos/rooms.ts`:

```ts
export interface BoardEventContentDTO {
  readonly kind: "jam" | "design";
  readonly title: string;
  readonly lifecycle: "active" | "archived" | "deleted";
  readonly createdBy: string;
  readonly createdAt: number;
  /** Bumped on every rename/archive/thumbnail write. */
  readonly updatedAt: number;
  /** Set by the snapshot pipeline (Task 12); absent until a thumbnail exists. */
  readonly thumbnailUri?: string;
}

export interface BoardStateEventDTO {
  readonly boardId: string;
  readonly content: BoardEventContentDTO;
}
```

- [ ] **Step 4: Implement in all three adapters**

`in-memory` first — it is the fake every board-layer test runs against, so nothing downstream can start without it. Then `web` (matrix-js-sdk `getStateEvent`/`sendStateEvent` and a read-modify-write of `m.room.power_levels`) and `tauri` (new IPC commands plus matching Rust handlers).

For `enableBoards`, read the current power-levels event, shallow-merge `events: { ...existing, "us.teambespin.chat.board": defaultUserLevel }`, and write it back. Never construct the event from scratch.

**Both writers must emit `room.updated` without `changed`.** That is the existing signal for a structural room change, and it is what makes the board list refresh — the central router invalidates broadly on it. No new event type and no board-specific subscription are needed; a board write is a room-state write like any other.

- [ ] **Step 5: Run to verify it passes**

```bash
npm run typecheck && npx vitest run packages/contracts src/data
```

Expected: PASS — the seven new cases green against all three adapters.

- [ ] **Step 6: Commit**

```bash
git add packages/contracts src/data
git commit -m "feat(data-layer): board state surface with power-level opt-in"
```

---

### Task 9: Board catalogue in Matrix room state

**Files:**

- Create: `packages/board-matrix/package.json`, `packages/board-matrix/src/catalog.ts`, `packages/board-matrix/src/catalog.test.ts`, `packages/board-matrix/src/index.ts`
- Modify: `src/workspace-packages.test.ts` (add a row)
- Modify: `vite.config.ts`

**Interfaces:**

- Consumes: `BoardRecord`, `BoardSummary` (Task 1), the board surface on `MatrixDataLayer` (Task 8).
- Produces: `createMatrixBoardCatalog(dataLayer)` — an implementation of **`BoardCatalog`** from `@board-kit/contracts/host`.

> **The port already exists.** `BoardCatalog` declares `list`, `create`, `rename`, `archive`, `capabilities(scopeId)` and `setupAction(scopeId)`. This task supplies the Matrix implementation; it does not define the shape. `boardsEnabled`/`enableBoards` are **not** part of the port — they are Matrix concepts, surfaced to the shell as `capabilities()` plus an opaque `setupAction` whose `label` is "Enable boards" and whose `run()` rewrites `m.room.power_levels`. Nostr returns `null` there, and the shell never learns the difference.

> **Deliberately no `subscribe`.** An earlier draft promised one and specified nothing, which would have been invented ad hoc at implementation time. It is unnecessary: board state lives in room state, so a board change emits the existing `room.updated` event — whose contract already names "membership, power levels, settings" as structural changes that invalidate broadly. `useBoards` (Task 11) is an ordinary query that the central router invalidates. Adding a second subscription surface would duplicate the event router for one consumer.

- [ ] **Step 1: Write the failing test**

`packages/board-matrix/src/catalog.test.ts`:

```ts
import type { BoardEventContentDTO } from "@chat/contracts/dtos/rooms";
import { createBoardCatalog } from "./catalog.ts";

/**
 * A fake of the *board slice* of MatrixDataLayer (Task 8) — not a bespoke
 * state store. The catalogue consumes `MatrixDataLayer`, so its double must
 * present the same four methods, or these tests would pass against a shape the
 * real dependency does not have.
 */
const fakeDataLayer = (enabled = true) => {
  const boards = new Map<string, Map<string, BoardEventContentDTO>>();
  const enabledRooms = new Set<string>(
    enabled ? ["!room:example.org", "!a:example.org", "!b:example.org"] : [],
  );
  return {
    boards,
    listBoardEvents: (roomId: string) =>
      Promise.resolve(
        [...(boards.get(roomId) ?? new Map()).entries()].map(([boardId, content]) => ({
          boardId,
          content,
        })),
      ),
    putBoardEvent: (roomId: string, boardId: string, content: BoardEventContentDTO) => {
      const room = boards.get(roomId) ?? new Map<string, BoardEventContentDTO>();
      room.set(boardId, content);
      boards.set(roomId, room);
      return Promise.resolve();
    },
    boardsEnabled: (roomId: string) => Promise.resolve(enabledRooms.has(roomId)),
    enableBoards: (roomId: string) => {
      enabledRooms.add(roomId);
      return Promise.resolve();
    },
  };
};

it("returns no boards for a conversation with none", async () => {
  const catalog = createBoardCatalog(fakeDataLayer());
  expect(await catalog.list("!empty:example.org")).toEqual([]);
});

it("lists a created board", async () => {
  const catalog = createBoardCatalog(fakeDataLayer());
  const created = await catalog.create("!room:example.org", "jam", "Kickoff");
  const listed = await catalog.list("!room:example.org");
  expect(listed.map((b) => b.boardId)).toContain(created.boardId);
  expect(listed[0]).toMatchObject({ title: "Kickoff", kind: "jam", lifecycle: "active" });
});

it("scopes boards to their conversation", async () => {
  const catalog = createBoardCatalog(fakeDataLayer());
  await catalog.create("!a:example.org", "jam", "A");
  expect(await catalog.list("!b:example.org")).toEqual([]);
});

it("reflects a rename", async () => {
  const catalog = createBoardCatalog(fakeDataLayer());
  const b = await catalog.create("!room:example.org", "design", "Before");
  await catalog.rename(b.boardId, "After");
  expect((await catalog.list("!room:example.org"))[0]?.title).toBe("After");
});

it("excludes archived boards from the default listing", async () => {
  const catalog = createBoardCatalog(fakeDataLayer());
  const b = await catalog.create("!room:example.org", "jam", "Old");
  await catalog.archive(b.boardId);
  expect(await catalog.list("!room:example.org")).toEqual([]);
  expect(await catalog.list("!room:example.org", { includeArchived: true })).toHaveLength(1);
});

it("stores no engine payload pointer on the board record", async () => {
  const store = fakeDataLayer();
  const catalog = createBoardCatalog(store);
  const created = await catalog.create("!room:example.org", "jam", "Kickoff");
  const raw = store.boards.get("!room:example.org")?.get(created.boardId);
  for (const forbidden of [
    "documentRef",
    "document_ref",
    "fileId",
    "file_id",
    "sceneId",
    "scene_id",
  ]) {
    expect(raw).not.toHaveProperty(forbidden);
  }
});
```

`fakeDataLayer()` defaults to rooms that have already opted in, so the basic catalogue cases stay focused on list/create/rename/archive. The opt-in cases below pass `fakeDataLayer(false)` explicitly when they need the disabled-room path.

- [ ] **Step 2: Run it to verify it fails**

```bash
npx vitest run packages/board-matrix
```

Expected: FAIL — module not found.

- [ ] **Step 3: Create the package manifest**

The test above imports `./catalog.ts` relatively, so it would pass with no package at all — while every real consumer failed to resolve `@chat/board-matrix`. Create the manifest before the implementation so the package is genuinely wired.

`packages/board-matrix/package.json`:

```json
{
  "name": "@chat/board-matrix",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./src/index.ts"
  },
  "dependencies": {
    "@chat/contracts": "*"
  },
  "engines": { "node": ">=22" }
}
```

`packages/board-matrix/src/index.ts` exports `createBoardCatalog` only — `catalog.ts` internals stay private.

Then, per the global resolution rule: add `"@chat/board-matrix"` to `optimizeDeps.exclude` in `vite.config.ts` and run `npm install` to create the workspace symlink. No `tsconfig` entry.

- [ ] **Step 4: Implement the catalogue**

Write `catalog.ts` reading and writing board entries through the Task 8 data-layer surface, one per board with `state_key` = board id. `create` sets `createdAt` and `updatedAt` to the same stamp; `rename` and `archive` rewrite the full content with `updatedAt` bumped, preserving `thumbnailUri` — a partial write would drop the thumbnail, since a state event is replaced wholesale rather than merged. Archive sets `lifecycle: "archived"` rather than redacting, so history is preserved. Board ids are derived from the conversation id plus a counter seeded from the existing event count — **not** `Math.random()`, which would break test determinism.

- [ ] **Step 5: Run it to verify it passes, and that the package resolves**

```bash
npx vitest run packages/board-matrix
```

Expected: PASS, all six cases.

Then prove the specifier from app code, not only via the relative package test. **Add a row to the existing `src/workspace-packages.test.ts`** (created in Task 1) rather than a second fixture file:

```ts
import { createBoardCatalog } from "@chat/board-matrix";
import { effectiveTools } from "@chat/contracts";

it.each([
  ["@chat/contracts", effectiveTools],
  ["@chat/board-matrix", createBoardCatalog],
])("resolves %s from app-side code", (_name, exported) => {
  expect(typeof exported).toBe("function");
});
```

Now confirm the package specifier works from outside:

```bash
npm run typecheck
npx vitest run src/workspace-packages.test.ts
```

A `TS2307` on `@chat/board-matrix` means the manifest or the `npm install` was skipped.

- [ ] **Step 6: Write the failing power-level test**

**Matrix's `state_default` is 50, so a PL 0 member cannot send a custom state event.** Without the room opting in, "start a jam" fails for exactly the users it exists for (spec §5.1). Add to `catalog.test.ts`:

```ts
it("reports boards as unavailable when the room has not opted in", async () => {
  const catalog = createBoardCatalog(fakeDataLayer(false));
  expect(await catalog.boardsEnabled("!room:example.org")).toBe(false);
});

it("reports boards as available once the state event is granted to PL 0", async () => {
  const catalog = createBoardCatalog(fakeDataLayer());
  expect(await catalog.boardsEnabled("!room:example.org")).toBe(true);
});

it("refuses to create a board in a room that has not opted in", async () => {
  const catalog = createBoardCatalog(fakeDataLayer(false));
  await expect(catalog.create("!room:example.org", "jam", "Kickoff")).rejects.toThrow(
    /boards are not enabled/i,
  );
});

it("grants the board state event to PL 0 when enabling", async () => {
  const store = fakeDataLayer(false);
  const catalog = createBoardCatalog(store);
  await catalog.enableBoards("!room:example.org");
  expect(await catalog.boardsEnabled("!room:example.org")).toBe(true);
});
```

Power-level _merging_ is not retested here — Task 8's conformance suite already holds all three adapters to it. These cases verify only that the catalogue consults `boardsEnabled` before creating and calls `enableBoards` when asked.

`fakeDataLayer()` defaults to an opted-in room so the basic catalogue cases stay focused on list/create/rename/archive; disabled-room cases pass `fakeDataLayer(false)` explicitly.

- [ ] **Step 7: Run it to verify it fails**

```bash
npx vitest run packages/board-matrix
```

Expected: FAIL — `boardsEnabled` and `enableBoards` do not exist.

- [ ] **Step 8: Implement the opt-in**

Add to `catalog.ts`:

Both are **pure delegation** — the catalogue performs no power-level arithmetic and never sees a raw Matrix field:

```ts
boardsEnabled: (conversationId: string) => dataLayer.boardsEnabled(conversationId),
enableBoards: (conversationId: string) => dataLayer.enableBoards(conversationId),
```

The Matrix semantics — including the `?? state_default` rule that makes an absent event type require `state_default` rather than zero — live in the adapters and are pinned by Task 8's conformance suite. Duplicating that comparison here would give two implementations to keep in agreement, and the catalogue cannot even see `state_default`: `PowerLevelsDTO` is a normalised app-facing shape that omits it.

- `create(...)` — throws `"Boards are not enabled in this room"` when `boardsEnabled` is false, rather than attempting a write that the homeserver will reject with an opaque error.

- [ ] **Step 9: Run it to verify it passes**

```bash
npx vitest run packages/board-matrix
```

Expected: PASS, all ten cases — six catalogue plus four opt-in.

- [ ] **Step 10: Commit**

```bash
git add -A
git commit -m "feat(board-matrix): board catalogue in room state with PL opt-in"
```

---

---

### Task 16: Matrix `CommentStore` implementation

The Matrix half of comments. The shell's UI (board-kit Task 14) consumes `CommentStore` from `@board-kit/contracts/host`; this supplies the implementation over Matrix timeline events.

**Files:**

- Create: `packages/boards/src/comments.ts`, `packages/boards/src/comments.test.ts`
- Create: `packages/boards/src/CommentThread.tsx`, `packages/boards/src/CommentThread.test.tsx`
- Create: `packages/boards/src/useComments.ts`

**Interfaces:**

- Consumes: `MatrixDataLayer` (timeline send/read), `findNode` (Task 2), `comment-anchor` events (Tasks 3, 9).
- Produces: `createMatrixCommentStore(dataLayer)` with `list(boardId)`, `post(boardId, nodeId, body, point?)`, `reply(commentId, body)`, `resolve(commentId)`, `subscribe(boardId, handler)`; `<CommentThread boardId nodeId />`; `useComments(boardId)`.

- [ ] **Step 1: Write the failing test**

Comments are **timeline events**, not state events — type `us.teambespin.chat.board_comment`, threaded with `m.thread` (spec §5.3). `events_default` is 0, so unlike the board catalogue this needs no power-level opt-in.

```ts
import { createMatrixCommentStore } from "./comments.ts";

const fakeTimeline = () => {
  const sent: { type: string; content: Record<string, unknown> }[] = [];
  return {
    sent,
    sendEvent: (_room: string, type: string, content: Record<string, unknown>) => {
      sent.push({ type, content });
      return Promise.resolve(`$evt${String(sent.length)}`);
    },
    readEvents: () =>
      Promise.resolve(sent.map((e, i) => ({ eventId: `$evt${String(i + 1)}`, ...e }))),
  };
};

it("posts a comment as a timeline event carrying its board and node anchor", async () => {
  const timeline = fakeTimeline();
  const store = createMatrixCommentStore(timeline, "!room:example.org");
  await store.post("b1", "n1", "does this need a back button?");
  const [event] = timeline.sent;
  expect(event.type).toBe("us.teambespin.chat.board_comment");
  expect(event.content).toMatchObject({
    board_id: "b1",
    node_id: "n1",
    body: "does this need a back button?",
  });
});

it("carries an optional point offset for pin-precise anchoring", async () => {
  const timeline = fakeTimeline();
  const store = createMatrixCommentStore(timeline, "!room:example.org");
  await store.post("b1", "n1", "here specifically", { x: 12, y: 34 });
  expect(timeline.sent[0]?.content).toMatchObject({ point: { x: 12, y: 34 } });
});

it("threads a reply to its parent using m.thread", async () => {
  const timeline = fakeTimeline();
  const store = createMatrixCommentStore(timeline, "!room:example.org");
  const parent = await store.post("b1", "n1", "question");
  await store.reply(parent, "answer");
  expect(timeline.sent[1]?.content["m.relates_to"]).toMatchObject({
    rel_type: "m.thread",
    event_id: parent,
  });
});

it("lists only comments for the requested board", async () => {
  const timeline = fakeTimeline();
  const store = createMatrixCommentStore(timeline, "!room:example.org");
  await store.post("b1", "n1", "on board one");
  await store.post("b2", "n1", "on board two");
  const listed = await store.list("b1");
  expect(listed.map((c) => c.body)).toEqual(["on board one"]);
});

it("groups comments by their anchor node", async () => {
  const timeline = fakeTimeline();
  const store = createMatrixCommentStore(timeline, "!room:example.org");
  await store.post("b1", "n1", "first");
  await store.post("b1", "n2", "second");
  await store.post("b1", "n1", "third");
  const byNode = await store.listByNode("b1");
  expect(byNode.get("n1")?.map((c) => c.body)).toEqual(["first", "third"]);
  expect(byNode.get("n2")?.map((c) => c.body)).toEqual(["second"]);
});

it("marks a comment resolved without deleting it", async () => {
  const timeline = fakeTimeline();
  const store = createMatrixCommentStore(timeline, "!room:example.org");
  const id = await store.post("b1", "n1", "nit");
  await store.resolve(id);
  const [comment] = await store.list("b1");
  expect(comment.resolved).toBe(true);
  expect(comment.body).toBe("nit");
});

it("retains a comment whose anchor node no longer exists", async () => {
  const timeline = fakeTimeline();
  const store = createMatrixCommentStore(timeline, "!room:example.org");
  await store.post("b1", "deleted-node", "orphaned");
  const listed = await store.list("b1");
  expect(listed).toHaveLength(1);
  expect(listed[0]?.orphaned).toBe(false); // orphan status is resolved against a live index, not stored
});
```

The last case encodes a real decision: a comment outlives the shape it was attached to. Deleting a sticky must not silently destroy the discussion about it — the comment persists and the UI renders it as unanchored.

- [ ] **Step 2: Run it to verify it fails**

```bash
npx vitest run packages/boards/src/comments.test.ts
```

Expected: FAIL — module not found.

- [ ] **Step 3: Implement the store**

`comments.ts` sends and reads `us.teambespin.chat.board_comment` timeline events, filters by `board_id`, groups by `node_id`, threads replies with `m.thread`, and marks resolution with a follow-up event rather than a redaction. Orphan status is computed at render time by checking `findNode(index, nodeId)` — never stored, because the index changes independently of the comment.

- [ ] **Step 4: Run it to verify it passes**

```bash
npx vitest run packages/boards/src/comments.test.ts
```

Expected: PASS, all seven cases.

---

## Self-Review

**Port coverage.** `BoardCatalog.list/create/rename/archive` → Task 9. `BoardCatalog.capabilities` → Tasks 7, 9. `BoardCatalog.setupAction` → Task 9 (the power-level opt-in, surfaced opaquely). `CommentStore` → Task 16.

**Two permission models, deliberately different.** The board _catalogue_ lives in room state, which Matrix defaults to PL 50, so a room must opt in by granting `us.teambespin.chat.board` to PL 0 (Tasks 8–9). _Comments_ live in the timeline, where `events_default` is 0, so they need no opt-in at all (Task 16). Splitting them this way keeps the high-volume, every-member action free of configuration, and confines the opt-in requirement to board creation.

**Accepted trust boundary.** Granting the board state event to PL 0 lets any member overwrite any board _record_ in that room — Matrix has no per-`state_key` authorisation. Spec §5.1 accepts this: participants already share the conversation, changes are attributable through room state history, and board _content_ integrity is enforced separately by the sync service against the `edit` capability. The blast radius is bounded to descriptive metadata precisely because the board record carries no payload pointer.

**Management rights are not capabilities.** Rename, archive, delete and restore act on the board record rather than the document, so they are checked against power level separately rather than folded into the capability set — which would have conflated "may change this drawing" with "may destroy this board."

**Known gap.** Comment notifications are not wired. Comments are timeline events, so they ride Matrix's push rules for free at the protocol level, but no push rule is configured to surface them distinctly from messages — a board comment will notify as a generic room event. That is a follow-up, and it should be a decision rather than a surprise.

**Nostr note.** Buzz's equivalent of this plan maps the same ports onto addressable kinds (`30000+`, replaceable by `d` tag) for the catalogue and `KIND_NIP29_GROUP_ROLES` for capabilities. `setupAction` returns `null` there — Nostr has no creation gate to open.
