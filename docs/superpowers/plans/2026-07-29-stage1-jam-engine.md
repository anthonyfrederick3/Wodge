# Stage 1 — Jam Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Validate the board layer against the easier, chat-native editor.

**Architecture:** An Excalidraw-based engine implementing `BoardEngine`, verified by the same conformance suite the fake engine passes. The engine owns document sync end-to-end — a `jam-sync` relay reconciling elements by `version`/`versionNonce`, with Postgres persistence and authorisation delegated to the ACL bridge. The board layer sees only `BoardEvent`s; it never merges documents and never learns what an Excalidraw element is.

**Tech Stack:** `@excalidraw/excalidraw` (MIT), Node ≥22 + TypeScript + `ws` + `pg`, Vitest 3, React 19, Playwright.

**Spec:** `specs/2026-07-27-chat-board-system-design.md` §4.3, §4.6, §5, §6
**Supersedes:** `plans/2026-07-27-stage1-jam-engine.md`, which was written against the pre-split package layout and before the Stage 0 review settled capability, identity, reconnect and lifecycle semantics.
**Depends on:** Stage 0 in full (accepted 2026-07-29).

---

## What changed since the previous plan

Stage 0 moved the host-agnostic board layer into a **separate repository** and hardened several contracts. The previous plan's imports, package names and several of its assumptions no longer describe the codebase. The corrections are load-bearing, not cosmetic:

| Previous plan                                                     | Reality                                                                     |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `@chat/boards`                                                    | `@board-kit/boards` — different repository                                  |
| `runBoardEngineConformance` from `@chat/contracts/conformance`    | `@board-kit/contracts/conformance`                                          |
| `BoardEngine`, `BoardEvent`, `Participant` from `@chat/contracts` | `@board-kit/contracts`                                                      |
| Engine-leak grep over `@chat/boards` + `@chat/contracts`          | Two repository-local **tests** (Stage 0 Task 15)                            |
| `jam_boards.room_id` resolves a board's owning room               | The room is **derivable from the board id**; the column is for cleanup only |
| `canWrite` fixed at connect                                       | Capabilities are an **intersection**, re-graded on a live socket            |
| Reconnect "converges by construction"                             | Reconnect is a task, with pending edits and roster replacement              |

`Chat/packages/` contains `board-matrix` and `contracts`. `board-kit/packages/` contains `boards` and `contracts`.

---

## Ratified decisions

These were settled before implementation, on 2026-07-29. They are requirements, not suggestions; a task that contradicts one is wrong.

### D1 — Package ownership

`engine-jam` lives in **Chat**, and consumes `@board-kit/contracts` plus its conformance suite. It does not depend on `@board-kit/boards`: engines are consumed by the shell, never the reverse.

### D2 — Capability authority is an intersection

Two graders read the same facts by different paths at different times: the shell via `BoardCatalog.capabilitiesForBoard`, the relay via the ACL bridge. They disagree transiently, so **neither is authoritative alone and neither may widen**.

- A write is sent only if the shell's grant allows it **and** the relay's does.
- The relay refuses writes regardless of what the client believes.
- `EngineSession.setCapabilities` carries shell→engine revocation; conformance already requires it to take effect on a live session.
- A `grant` frame carries relay→engine revocation, and a new `BoardEvent` variant carries it engine→shell.
- Every `update` carries an id, and the relay answers `ack` or `reject`. A write refused — for capability, for staleness, for an archived board — is answered, never dropped in silence. Without that the engine cannot retire a pending edit, and a user whose work was refused watches it sit on the canvas looking saved.
- **Update ids are globally unique and replays are idempotent.** Acknowledgements close one uncertainty and open another: an ack lost after the write landed means the client reconnects and sends the same edit again. The relay recognises the id, acks it, and neither applies nor rebroadcasts it. Without that, "retire on ack" trades lost edits for duplicated ones.

**During an ACL bridge outage: keep displaying the grant, but refuse writes once authorisation is stale.** Not the reverse. A revoked user who keeps writing through N failed revalidations is the failure that matters; a viewer briefly shown tools that reject is not. The bridge deliberately separates `unavailable` from denial so a blip is not cached as one — this rule is the live-socket equivalent.

**Polling gives bounded revocation, not immediate revocation.** That is a property of the design and must be stated in the code, not discovered. `bridge.invalidate` already exists, so a push path can replace polling later without redesign.

### D3 — Board identity is a pure Chat package

The room is **derived** from the board id: `scopeOf(boardId)`. A forged id is self-checking — `canAccess` calls `readBoardRoom`, which reads that board's state event in that room, so a client can only name a room it belongs to and a board that exists there.

`boardIdFor` / `scopeOf` live in **`board-identity/`** — a standalone package at the repository root that builds to JavaScript with declarations, exactly as `acl-bridge` does. `@chat/contracts/boards/identity` re-exports it, so browser code imports it unchanged; `jam-sync` depends on it as `file:../board-identity`.

A pure module is not automatically a consumable one. `jam-sync` builds with `rootDir: "src"` under NodeNext, so importing TypeScript from outside that root by relative path either fails to compile or emits JavaScript pointing outside `dist`. Purity is what makes the package cheap to depend on; a build is what makes it possible. Not `chat-acl-bridge`: `board-matrix` must not depend on a server package to parse an id.

**The grammar is exact, in both directions.** `unique` is non-empty and separator-free, and `scopeOf` rejects anything that does not round-trip — because this value selects the ACL scope. With `lastIndexOf` and an unvalidated suffix, `boardIdFor("!r:s", "a|b")` parses back as scope `!r:s|a`: a different room, chosen silently. No real room id contains the separator today, so no real room is reachable that way — but "the wrong answer is unreachable by luck" is not the property this needs.

`jam_boards.room_id` is populated server-side from `scopeOf` and used **only** for cleanup queries. It is never read to authorise; a second copy of a derivable fact can disagree with the id it came from.

### D4 — Reconnect is explicit

Snapshot-on-connect converges the scene and nothing else. Pending local edits are replayed subject to the **new** grant, or discarded and reported. Roster is **replaced**, never merged. Capability changes travel the D2 path.

**The engine owns connection status; it is internal and tested there.** `BoardEvent` gains no connection variant: the port is shared with an engine that has no transport at all, and a fake with nothing to disconnect from cannot meaningfully report a connection state. A _rejected edit_ is a different thing — that is capability, and it travels D2's `capabilities` event.

### D5 — Reconciliation rules are single-sourced

Client and relay keep separate implementations — `jam-sync` is outside the workspace and a shared package would drag L0 contracts into a Node service. The **rules** are one checked-in vector file both read.

Loading must be **loud**: a missing or unreadable file throws rather than yielding zero cases, and each suite asserts the count it ran. Stage 0 shipped a drift check that silently compared two empty sets; this is that lesson written down.

### D8 — Sync credentials are tickets, not account tokens

**Chosen over carrying the Matrix access token.** A short-lived, single-board,
signed, single-use ticket, minted with the user's token and discarding it
immediately; revalidation grades the target user through the service account.

The extra design buys three things a token cannot: no long-lived account credential
in a WebSocket URL, in client connection state, or in relay memory for the life of
an open board — and reconnect and revocation get explicit boundaries instead of a
credential that works forever. Task 3 owns it; Task 9 consumes it.

### D7 — One active relay instance

**`jam-sync` runs single-active in Stage 1.** Room membership, broadcasts, rosters
and the applied-id window are all in process memory, so two instances serving one
board would give their clients separate worlds: edits invisible across the split,
rosters each missing half the room, and a replay deduplicated on one instance and
applied on the other.

Making it plural is not a configuration change. It needs shared pub/sub for
broadcast, a durable or shared applied-id record, and roster reconciliation across
instances — three mechanisms this stage does not need to validate the board layer,
which is what Stage 1 is for.

**Deployment follows the decision:** one replica, and a **recreate** rollout rather
than a rolling one. A rolling deploy overlaps two instances by design, which is
exactly the split this decision excludes. Clients reconnect — that path is specified
(Task 11) rather than assumed.

Compare-and-swap on persistence stays regardless, and not as evidence of plurality:
two handlers race **within** one instance, and a deploy can briefly overlap however
carefully it is staged. It is cheap insurance against both, and the thing that makes
the durable scene safe when the in-memory one is not.

### D6 — Lifecycle

| Event              | Behaviour                                                                                                                                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Archive**        | Retain the scene. Refuse writes, allow reads. Archive is reversible.                                                                                                                                                                          |
| **Room departure** | Delete nothing — the board belongs to the room. The leaver's socket closes at the next revalidation.                                                                                                                                          |
| **Delete**         | Purge the scene and its rows. The trigger is a **service-scoped sweep** (Task 17), never a user request or a user's denial.                                                                                                                   |
| **Denial**         | **Never a purge trigger.** The bridge makes 403 and 404 indistinguishable by design, so a removed user's denial would otherwise delete a board that still exists for everyone else. Purging requires a trusted service-level signal or sweep. |

**The deletion trigger is `jam-sync`'s own service identity, not the client's** — and that identity must be _provisioned_ to answer the question, not merely to ask it. A token alone does not distinguish "the board is gone" from "you cannot see it": to a service that is not in the room, both are a refusal. Being removed from a room would otherwise mark every board in it deleted.

So the service is joined to the rooms whose boards it stores, **as an ordinary bot account invited when boards are enabled** — not as an application service. An AS registration means editing the homeserver's configuration and restarting it, which in an accredited deployment is a change-control event rather than a deploy; a bot account needs nothing of the homeserver that any user does not already need. It is also visible in the member list, which is the honest position: the service that holds a room's board content should be something the room can see, and can remove.

Removing it is a supported outcome, not a failure to guard against — it makes the sweep inconclusive, which stamps nothing.

**Provisioning is best-effort at both ends, consistently.** A failed invite does not block enabling boards, and an unreadable room does not stop the relay serving every other one: it starts degraded, lists the rooms it cannot read, retries them, and concludes nothing about their boards. The two halves have to agree — a non-blocking invite whose consequence is a refusal to start later is not non-blocking, it is a delayed outage with a wider blast radius than the failure it was avoiding. What a missing invite costs is one room's deletion sweep, until the invite lands.

**Only an authoritative answer from a room it can read may stamp `deleted_at`**. Forbidden, unavailable, not-joined and every transport failure are _no conclusion_: they leave the row untouched and are reported as a health signal, because a sweep that silently concludes nothing forever looks exactly like one with nothing to do.

A board that is gone or `deleted` gets `deleted_at` stamped; the retention sweep purges it later. Chat pushes nothing, because a browser cannot hold a credential trusted to destroy other people's work.

**Per-element Matrix redaction is UNSUPPORTED in Stage 1, and says so.** A redaction removes a Matrix event; nothing in that model removes a sticky note from a Postgres scene. Stage 1 ships explicit board deletion with a configurable retention policy for deleted data.

**Jam does not claim IL-4 readiness until security approves that policy and its audit behaviour.** This is recorded in the README and the roadmap, not left implicit.

---

## Global Constraints

- **The engine owns document sync.** Reconciliation lives in the engine and the relay, never in `@board-kit/boards`.
- **Resolution comes from `exports` maps, never `tsconfig` `paths`.** Each package declares its own `exports`; the workspace symlink plus `moduleResolution: "bundler"` is what makes `@chat/*` resolve for TypeScript, Vite and Rollup alike. A new package needs its manifest, `npm install`, and an `optimizeDeps.exclude` entry — no `tsconfig` change, since `include: ["src", "packages"]` already covers `packages/`.
- **Cursors never reach the board layer.** Roster presence is reported upward; cursor positions stay inside the engine (spec §5.4).
- **`Set` never crosses the websocket.** `Participant.capabilities` is a `ReadonlySet` in the contract but `readonly Capability[]` on the wire, because `JSON.stringify(new Set(...))` is `{}` — capabilities would empty silently with no error. Decoding happens at exactly one boundary.
- **The board layer must remain engine-agnostic.** Nothing in `@board-kit/boards`, `@board-kit/contracts` or `@chat/packages/board-matrix` may reference Excalidraw. Two repository-local tests enforce this (Stage 0 Task 15); both read code only and both fail if their self-exemption stops matching.
- **Capabilities are enforced server-side.** `jam-sync` rejects writes from a connection without `edit`, regardless of what the client requested.
- **Surface profile constrains tools, not permissions.** Mobile minimal edit is a profile decision; the server does not know the device.
- **Excalidraw reconciliation rule:** higher `version` wins; equal `version` breaks toward the **lower** `versionNonce`.
- **`jam-sync` sits outside the workspace**, self-gating with its own toolchain (the `acl-bridge` pattern), and is added to the root ESLint `ignores`.
- **Verification is by mutation.** Every behavioural change is proven by breaking the mechanism and observing a named test fail, then restoring from a `cp` backup — never `git checkout`, which destroys uncommitted work.
- **Chat's typecheck is `npm run typecheck`.** The root `tsconfig.json` is a solution file with `files: []`; `tsc -p tsconfig.json` checks nothing and exits 0.
- **CI/pipeline changes are batched** for a session where the run can be watched.

## Acceptance

Chat can create, edit, view, comment on, search and snapshot jam boards across web, desktop and mobile, with controlled mobile editing, server-enforced capabilities that revoke on a live socket within a bounded interval, and an explicit deletion path with a stated retention policy.

---

## File Structure

```
board-identity/           # built package: no dependencies, consumed by both
  src/index.ts            # boardIdFor / scopeOf, with an exact grammar
  src/index.test.ts

packages/contracts/src/boards/
  identity.ts             # re-export, so browser callers import unchanged

packages/engine-jam/src/
  index.ts                # createJamEngine(): BoardEngine
  mount.tsx               # Excalidraw mount/unmount, capability→tool wiring
  scene-adapter.ts        # Excalidraw scene ⇄ engine boundary
  index-extract.ts        # Excalidraw elements → BoardNode[]
  reconcile.ts            # version/versionNonce merge (client side)
  session.ts              # ws client: grants, reconnect, pending edits
  connection-status.ts    # engine-internal transport state + its surface
  presence.ts             # roster upward, cursors internal
  anchors.ts              # comment anchors on scene elements
  io.ts                   # .excalidraw import/export
  test-doubles.ts
  conformance.test.ts

vectors/
  reconcile.json          # the shared rules, read by both implementations

jam-sync/
  src/
    server.ts             # thin bootstrap: env, wiring, listen — no logic
    connection.ts         # authorised connection handler
    rooms.ts  reconcile.ts  store.ts  authorise.ts  lifecycle.ts
  migrations/001-jam-boards.sql
  migrations/002-retention.sql
```

`vectors/` sits at the Chat repository root so both the workspace package and the out-of-workspace service reach it by a relative path neither owns. A relative read is fine here where a relative import was not: this is JSON loaded at test time, not TypeScript that has to compile into someone's `dist`.

---

## Prerequisites

Two contract changes land **before** any engine or relay code. Both are small, both
are consumed by later tasks, and both would otherwise be made inside an
implementation task and reviewed as an implementation detail.

---

### Task 1: Board identity as a built package

**Files:**

- Create: `board-identity/package.json`, `board-identity/tsconfig.json`, `board-identity/src/index.ts`, `board-identity/src/index.test.ts`
- Create: `packages/contracts/src/boards/identity.ts` (re-export)
- Modify: `packages/contracts/package.json`, `packages/board-matrix/src/catalog.ts`, root `eslint.config.js`, `package-lock.json`

**Interfaces:**

- Consumes: nothing. This package has no dependencies by design.
- Produces: `boardIdFor(scopeId, unique): string`, `scopeOf(boardId): string | null`.

- [ ] **Step 1: Scaffold a built package**

Mirror `acl-bridge/` for module resolution — NodeNext, `rootDir: "src"`,
`"build": "tsc -p tsconfig.json"`, no dependencies — but **not** its
`"declaration": false`. This package is consumed for its types as well as its
behaviour: `"types": "dist/index.d.ts"` with declarations off resolves to
JavaScript with no types at all, and `@chat/contracts` re-exporting it fails
strict typechecking. Set `"declaration": true` and exclude `*.test.ts` from the
emitted output. **`acl-bridge` needs the same change**, and this task makes it: `jam-sync`
imports `createAclBridge` from it under strict mode, so a package whose `main`
is `dist/index.js` with no declarations and no `types` entry resolves to an
implicit `any` and fails as TS7016. It has got away with `"declaration": false`
only because nothing has consumed it across a package boundary yet — Task 8 is
what makes that untrue.

Add `"board-identity"` to the root ESLint `ignores`.

**Its artifacts must exist before anything typechecks, on a machine that has
never built it.** `dist/` is git-ignored, `npm install` does not run a `file:`
dependency's ordinary `build`, and `@chat/contracts` re-exports from it — so a
clean checkout or a CI run resolves `main` and `types` to files that are not
there, and the failure surfaces as a typecheck error in a package that looks
unrelated. `acl-bridge` gets away without this because only `jam-sync` consumes
it, and `jam-sync` is built separately; this one is on the workspace's own
typecheck path.

Give the package `"prepare": "npm run build"`, and add a root
`"postinstall": "npm --prefix board-identity run build"` so the artifacts exist
after any install however the dependency was resolved. Verify by building from
clean rather than by reasoning about npm's lifecycle:

```bash
rm -rf board-identity/dist node_modules && npm install && npm run typecheck
```

It is a package rather than a module inside `@chat/contracts` because `jam-sync`
builds with `rootDir: "src"` and cannot import TypeScript from outside that root:
the compile fails, or the emitted JavaScript points outside `dist`.

- [ ] **Step 2: Write the failing test**

```ts
import { boardIdFor, scopeOf } from "./index.js";

describe("board identity", () => {
  it("round-trips a scope through an id", () => {
    expect(scopeOf(boardIdFor("!room:agency.gov", "abc"))).toBe("!room:agency.gov");
  });

  it("refuses to build an id whose unique part would break the grammar", () => {
    // This value selects the ACL scope. A separator inside `unique` makes the
    // id parse back to a DIFFERENT scope — `!r:s|a|b` reads as `!r:s|a` — so a
    // board would be graded against a room it does not belong to. Refused
    // where it is created, not diagnosed where it is used.
    expect(() => boardIdFor("!r:agency.gov", "a|b")).toThrow();
    expect(() => boardIdFor("!r:agency.gov", "")).toThrow();
    expect(() => boardIdFor("", "abc")).toThrow();
    // And in the SCOPE, because `scopeOf` refuses a scope containing one: a
    // constructor that builds what the parser rejects makes unopenable boards.
    expect(() => boardIdFor("!weird|name:agency.gov", "abc")).toThrow();
  });

  it("refuses an id that does not round-trip", () => {
    expect(scopeOf("no-separator")).toBeNull();
    // Empty scope: authorises against no room at all.
    expect(scopeOf("|abc")).toBeNull();
    // Empty unique: names a scope but no board within it.
    expect(scopeOf("!r:agency.gov|")).toBeNull();
    // Ambiguous: two separators cannot come from `boardIdFor`, and guessing
    // which one is the boundary is guessing which room governs the board.
    expect(scopeOf("!r:agency.gov|a|b")).toBeNull();
    expect(scopeOf("")).toBeNull();
  });

  it("accepts every id the constructor can produce", () => {
    // The two halves must agree exactly. A parser stricter than the builder
    // rejects live boards; a parser looser than it accepts ids the builder
    // would never make, which is where the wrong-scope case came from.
    for (const unique of ["abc", "a-b_c", "0", "AZ09"]) {
      const id = boardIdFor("!room:agency.gov", unique);
      expect(scopeOf(id)).toBe("!room:agency.gov");
    }
  });
});
```

- [ ] **Step 3: Run it to verify it fails**

```bash
cd board-identity && npx vitest run
```

Expected: FAIL — the package has no implementation.

- [ ] **Step 4: Implement, then migrate the callers**

`boardIdFor` throws on an empty `scopeId`, an empty `unique`, or **either part**
containing the separator. Rejecting it in `unique` alone would let the
constructor build an id the parser refuses — the exact disagreement this grammar
exists to remove, and one that produces a board nobody can open. `scopeOf` splits at `lastIndexOf`, then returns `null`
unless the scope is non-empty, the suffix is non-empty, and the scope contains no
separator — which together mean exactly one separator, so parse and construct
agree.

`packages/contracts/src/boards/identity.ts` re-exports, so browser callers change
one import path and nothing else. Delete the originals from `catalog.ts`.

**The re-export does not resolve on its own.** `board-identity` is outside the
workspace, so `@chat/contracts` must declare it and the tree must be linked, in
this order — the package's `main` points at `dist/`, so a re-export added before
the build resolves to nothing:

```bash
cd board-identity && npm install && npm run build && cd ..
```

That build is what the `postinstall` above automates. It is written out here
because this first install happens before the root manifest declares it.

```json
// packages/contracts/package.json
"dependencies": { "board-identity": "file:../../board-identity" }
```

```bash
npm install          # links the file: dependency and updates package-lock.json
npm run typecheck    # fails until all three of the above have happened
```

The lockfile change is part of the commit. A `file:` dependency that is declared
but not installed typechecks on the machine that created it and nowhere else.

**Compatibility:** no existing board id can contain a separator in either half,
because `unique` is generated and Matrix room ids do not use `|`. Confirm against
a real deployment's board list before merging rather than assuming it.

- [ ] **Step 5: Verify and commit**

```bash
cd board-identity && npm run build && npx vitest run && cd ..
npm run typecheck && npm run lint
npx vitest run packages/contracts packages/board-matrix
git add board-identity acl-bridge packages eslint.config.js package.json package-lock.json
git commit -m "refactor(identity): board identity as a built package with an exact grammar"
```

Verify the link is real rather than incidental: `node -e "require.resolve('board-identity')"`
from `packages/contracts`, and confirm `package-lock.json` carries the entry.

- [ ] **Step 6: Mutation-verify**

Drop the `unique` separator check from `boardIdFor`; confirm the constructor case
fails. Let `scopeOf` accept an empty suffix; confirm the round-trip case fails.
Switch `lastIndexOf` to `indexOf`; confirm the agreement case fails. Restore from
`cp` backups.

---

### Task 2: A capability change is a `BoardEvent`

**Repository: board-kit.**

**Files:**

- Modify: `packages/contracts/src/board-engine.ts`
- Modify: `packages/contracts/src/conformance/board-engine-suite.ts`
- Modify: `packages/boards/src/fake-engine.ts`
- Modify: `packages/boards/src/BoardHost.tsx`
- Modify: `packages/boards/src/BoardHost.test.tsx`

**Interfaces:**

- Consumes: `BoardEvent`, `CapabilitySet`.
- Produces: `{ type: "capabilities"; capabilities: CapabilitySet }` in the `BoardEvent` union.

- [ ] **Step 1: Add the variant with its rationale**

```ts
  /**
   * What the ENGINE's own authority now grants.
   *
   * An engine whose document lives behind a service grades capabilities twice:
   * the shell grades from the host's permission model, the service grades from
   * its own. They read the same facts by different paths at different times, so
   * they disagree transiently — and a service that revokes write access has no
   * other way to say so. Without this the shell keeps rendering edit tools over
   * a session every write is being refused by.
   *
   * NOT authoritative on its own. The shell intersects it with its own grant;
   * neither side may widen the other.
   *
   * An engine with no external authority never emits it, which is why this is
   * not part of `EngineSession`: a fake with nothing to ask has nothing to say.
   */
  | { readonly type: "capabilities"; readonly capabilities: CapabilitySet }
```

- [ ] **Step 2: Write the failing host test**

`packages/boards/src/BoardHost.test.tsx`:

`BoardHost` renders no button called "Edit" — an `edit` capability produces the
tools `effectiveTools` maps it to, which for a jam board on web are Sticky, Text,
Draw and Shape. Asserting on a control that does not exist would fail these tests
before they reached the behaviour, and their absence assertions would pass
vacuously forever.

```ts
it("stops offering edit tools when the engine reports a narrower grant", async () => {
  const engine = createFakeEngine();
  render(
    <BoardHost board={board} engine={engine} capabilities={caps("view", "edit")} profile="web" />,
  );
  await screen.findByTestId("fake-engine-surface");
  expect(screen.getByRole("button", { name: /^sticky$/i })).toBeInTheDocument();

  // The engine's service has revoked write access on the live session.
  act(() => {
    fakeEngineDrivers.get("b1")?.reportCapabilities?.(caps("view"));
  });

  // The shell's own grant still says edit. The intersection does not.
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: /^sticky$/i })).toBeNull();
  });
});

it("does not let an engine widen what the host granted", async () => {
  render(
    <BoardHost board={board} engine={createFakeEngine()} capabilities={caps("view")} profile="web" />,
  );
  await screen.findByTestId("fake-engine-surface");
  act(() => {
    fakeEngineDrivers.get("b1")?.reportCapabilities?.(caps("view", "edit"));
  });

  // An engine that could widen would let a compromised service hand a viewer
  // edit tools the homeserver will refuse — and the refusal would arrive as a
  // failed write after the user had already drawn.
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: /^sticky$/i })).toBeNull();
  });
});
```

```ts
it("offers edit again when the engine restores the grant it withdrew", async () => {
  render(
    <BoardHost board={board} engine={createFakeEngine()} capabilities={caps("view", "edit")} profile="web" />,
  );
  const surface = await screen.findByTestId("fake-engine-surface");
  const driver = fakeEngineDrivers.get("b1");

  act(() => driver?.reportCapabilities?.(caps("view")));
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: /^sticky$/i })).toBeNull();
  });

  // The relay re-graded and gave it back — a demotion reversed, or a stale
  // grant recovering. The host's own grant never moved.
  act(() => driver?.reportCapabilities?.(caps("view", "edit")));

  // A host that intersects CUMULATIVELY narrows once and never recovers, and
  // the only way back is a remount the user has no reason to perform.
  //
  // WITHOUT REMOUNTING is the whole assertion: a remount would restore the
  // tools by rebuilding from props, proving nothing about whether the engine's
  // grant is replaced or accumulated. The engine surface must be the same one.
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /^sticky$/i })).toBeInTheDocument();
  });
  // Same mount throughout: the engine was never torn down and rebuilt.
  expect(screen.getByTestId("fake-engine-surface")).toBe(surface);
});
```

- [ ] **Step 3: Run it to verify it fails, then implement**

```bash
npx vitest run packages/boards/src/BoardHost.test.tsx
```

Expected: FAIL. Implement: `ConformanceDriver` gains an optional
`reportCapabilities(next)`, the fake emits the event when driven, and `BoardHost`
**replaces** its record of the engine's grant on each report and renders the
intersection of that with its own `capabilities` prop. Replacing, not
intersecting into what it held: an accumulating intersection narrows once and
never widens again. The engine's grant starts as "unconstrained", so an engine
that never reports one changes nothing.

- [ ] **Step 4: Extend conformance**

The suite must state that an engine reporting capabilities reports its own
authority, and that a shell honours the intersection. Engines with no external
authority skip it — the driver method is optional, and the case is skipped when
absent rather than failing, exactly as the connector branch already is.

- [ ] **Step 5: Verify and commit**

```bash
npm run typecheck && npm run lint && npm test
git add packages/contracts packages/boards
git commit -m "feat(contracts): a capability change is a board event"
```

- [ ] **Step 6: Mutation-verify**

Make `BoardHost` render the engine's grant instead of the intersection; confirm
_"does not let an engine widen"_ fails. Make it ignore the event entirely;
confirm _"stops offering edit tools"_ fails. Make it intersect into what it
already held rather than replacing; confirm _"offers edit again"_ fails. Restore
from `cp` backups.

---

### Task 3: Board sync tickets

**Files:**

- Create: `jam-sync/src/ticket.ts`, `src/ticket.test.ts`
- Modify: `acl-bridge/src/index.ts`, `src/index.test.ts` — `canAccessAsUser`
- Modify: `packages/contracts/src/data-layer.ts` — `boardSyncTicket(boardId)`
- Modify: `src/data/web/WebDataLayer.ts`, `src/data/tauri/TauriDataLayer.ts`, `src/data/in-memory-data-layer.ts`, `src/data/__contract__/boards-contract.ts`
- Modify: `src-tauri/src/commands/boards.rs`, `src-tauri/src/lib.rs`

**Interfaces:**

- Consumes: `createAclBridge` (Stage 0 Task 7), `scopeOf` (Task 1).
- Produces: `mintTicket` / `redeemTicket` in `jam-sync`; `canAccessAsUser` on the
  bridge; `boardSyncTicket(boardId): Promise<string>` on the data-layer port.

**Its own task, not part of the relay.** Three packages and both platforms change,
and the relay consumes the result rather than defining it. Left inside Task 9 the
credential design would be settled while writing a socket handler.

- [ ] **Step 1: Grade a user without holding their credential**

`canAccessAsUser(userId, boardId, roomId)` on the ACL bridge, graded with the
**service's own** token: membership, power level, the board's state event and its
lifecycle. Possible only because D6 joins the service to every board-enabled room —
membership and power levels are room state any member can read.

This is what lets a ticket be short-lived. Revalidation runs for the life of a
socket, which outlives any credential safe to put in a header, so the thing doing
the re-grading cannot be the user's token.

```ts
it("grades another user from the service's own credential", async () => {
  expect(await bridge.canAccessAsUser("@bob:agency.gov", BOARD, ROOM)).toMatchObject({
    allowed: true,
    capabilities: new Set(["view"]),
  });
});

it("denies a user who is not a member of the owning room", async () => {});

it("reports the board's lifecycle so archived and deleted differ", async () => {});

it("refuses when the SERVICE cannot read the room", async () => {
  // Not a denial about the user — the service has no answer. Distinguished for
  // the same reason the sweep distinguishes it (D6): concluding from it would
  // deny everyone in a room the service was merely removed from.
  await expect(bridge.canAccessAsUser("@bob:agency.gov", BOARD, ROOM)).rejects.toThrow(
    /cannot read/i,
  );
});
```

- [ ] **Step 2: Mint through the relay, because only it can sign**

A client cannot produce a ticket `jam-sync` will verify: the signing secret is
service configuration and must stay there. So minting is an **endpoint**, and
`boardSyncTicket` calls it.

`POST /ticket` on `jam-sync`, authenticated with the caller's Matrix access token
over `Authorization: Bearer` — a header, for the same reason the socket does not
take a query parameter. Body `{ boardId }`. It verifies the token through the
bridge, authorises the board exactly as a connection would, signs a ticket naming
the verified user, and discards the token.

```ts
it("mints for a caller who may open the board", async () => {
  const res = await post("/ticket", { boardId: BOARD }, { bearer: "user-token" });
  expect(res.status).toBe(200);
});

it("refuses without a bearer token", async () => {
  expect((await post("/ticket", { boardId: BOARD })).status).toBe(401);
});

it("refuses a board the caller cannot open", async () => {
  // The mint is the first authorisation point. Failing here is how a user
  // learns they cannot open a board, rather than through a closed socket.
  expect((await post("/ticket", { boardId: OTHER }, { bearer: "user-token" })).status).toBe(403);
});

it("does not accept the token in the query string", async () => {
  // The whole point. Accepting both would leave the logged form available to
  // any caller who found it easier.
  expect((await post(`/ticket?token=user-token`, { boardId: BOARD })).status).toBe(401);
});
```

- [ ] **Step 3: Mint and redeem**

```ts
it("mints a ticket for a board the caller may open", async () => {
  const ticket = await mint({ token: "user-token", boardId: BOARD });
  expect(redeem(ticket)).toMatchObject({ userId: "@alice:agency.gov", boardId: BOARD });
});

it("discards the user's token immediately", async () => {
  await mint({ token: "user-token", boardId: BOARD });
  // Identity is all the token establishes. Retaining it for the socket's life
  // puts every open board's account credential in relay memory, which is the
  // exposure this whole design removes.
  expect(retainedTokens()).toEqual([]);
});

it("refuses a ticket whose signature does not verify", async () => {
  // Unsigned, a ticket is a claim rather than a credential.
  expect(() => redeem(tamper(await mint(valid)))).toThrow();
});

it("refuses an expired ticket even when correctly signed", async () => {});

it("refuses a second use of the same ticket", async () => {
  // SINGLE-USE. A leaked ticket inside its window otherwise opens as many
  // sockets as its holder likes; spent, it opens none.
  const ticket = await mint(valid);
  redeem(ticket);
  expect(() => redeem(ticket)).toThrow(/spent/i);
});

it("does not un-spend a ticket when the relay restarts", async () => {
  // Recreate rollouts are an explicit operating mode (D7), so in-process
  // spent-tracking resets inside a ticket's own validity window — and a
  // captured ticket becomes reusable exactly when the service bounces.
  //
  // The signing key is generated at startup: a restart invalidates every
  // outstanding ticket at once. Cheap, because tickets are short-lived and
  // every connection attempt mints a fresh one anyway.
  const ticket = await mint(valid);
  const afterRestart = createTickets();
  expect(() => afterRestart.redeem(ticket)).toThrow();
});

it("refuses a ticket minted for another board", async () => {
  // Single-board, so a leak cannot be replayed across every board its holder
  // can see.
});

it("encodes into an alphabet a subprotocol header accepts", async () => {
  // `Sec-WebSocket-Protocol` is a token list: no padding, no slashes, no
  // plus signs. Base64 would be rejected by conforming proxies before the
  // handshake completed, and the failure would look like a network fault.
  expect(await mint(valid)).toMatch(/^[A-Za-z0-9._~-]+$/);
});
```

- [ ] **Step 4: Mint on both platforms, without leaking the native token**

`boardSyncTicket(boardId)` joins the data-layer port. Three implementations:

- **Web** mints inside `WebDataLayer`, which holds the access token already.
- **Tauri** mints through a **Rust command**, `mint_board_sync_ticket`, using the
  natively-held token. The token is never returned to TypeScript — the desktop
  build keeps it in Rust precisely so the web bundle cannot reach it, and passing
  it out to mint a ticket would undo that for the sake of code sharing.
- **In-memory** returns a deterministic fake, so contract tests assert on a
  value rather than on a shape.

```ts
it("returns a ticket for a board in a room the user is in", async () => {});

it("rejects for a board the user cannot open", async () => {
  // The mint is the first authorisation point; failing here is how a user who
  // cannot open a board finds out, rather than through a closed socket.
});
```

```rust
#[tokio::test]
async fn a_ticket_is_minted_without_returning_the_token() {
    // The desktop build holds the access token in Rust so the web bundle cannot
    // reach it. Exposing it to mint a ticket would spend that property to save
    // duplicating twenty lines.
    let ticket = mint_board_sync_ticket(state, BOARD.into()).await.unwrap();
    assert!(!ticket.contains(TOKEN));
}
```

- [ ] **Step 5: Verify and commit**

```bash
(cd acl-bridge && npx vitest run) && (cd jam-sync && npx vitest run)
npm run typecheck && npm run lint && npx vitest run src/data packages/contracts
(cd src-tauri && cargo clippy --all-targets && cargo test --lib)
git add jam-sync acl-bridge packages src src-tauri
git commit -m "feat(jam): short-lived single-board sync tickets"
```

- [ ] **Step 6: Mutation-verify**

Skip the signature check on redemption; confirm the tamper case fails. Allow a
second redemption; confirm the single-use case fails. Retain the minting token;
confirm the discard case fails. Encode with base64; confirm the alphabet case
fails. Return the token from the Rust command; confirm the Rust case fails.

---

## Engine

### Task 4: Jam engine package and Excalidraw mount

**Files:**

- Create: `packages/engine-jam/package.json`, `src/index.ts`, `src/mount.tsx`, `src/test-doubles.ts`, `src/conformance.test.ts`
- Modify: `vite.config.ts`, `eslint.config.js`

**Interfaces:**

- Consumes: `BoardEngine`, `MountOptions`, `EngineSession` from `@board-kit/contracts`; `runBoardEngineConformance`, `BoardEngineHarness` from `@board-kit/contracts/conformance`.
- Produces: `createJamEngine(deps: JamEngineDeps): BoardEngine` with `kind: "jam"`.

- [ ] **Step 1: Create the package**

```json
{
  "name": "@chat/engine-jam",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@board-kit/contracts": "*",
    "@chat/contracts": "*",
    "@excalidraw/excalidraw": "^0.18.0"
  },
  "peerDependencies": { "react": "^19.0.0" }
}
```

Pin the real version rather than trusting the range: `npm view @excalidraw/excalidraw version`.
Add `"@chat/engine-jam"` to `optimizeDeps.exclude`. No `tsconfig` entry.

It depends on `@board-kit/contracts`, **not** `@board-kit/boards`.

- [ ] **Step 2: Write the failing conformance test**

`packages/engine-jam/src/conformance.test.ts`:

```ts
import { runBoardEngineConformance } from "@board-kit/contracts/conformance";
import { createJamEngineHarness } from "./test-doubles.ts";

runBoardEngineConformance("engine-jam", () => createJamEngineHarness());
```

`test-doubles.ts` provides:

- an in-memory transport echoing updates between sessions on one board id, so the
  engine is verified with no service running;
- a stub for `@excalidraw/excalidraw` rendering a `div` and capturing `onChange` —
  jsdom has no layout, and the real canvas is covered by Playwright in Task 18;
- `createJamEngineHarness(): BoardEngineHarness` returning `{ engine, driver }`,
  the driver simulating user actions against that stub: `select`, `requestComment`,
  `edit`, `join`, and the optional `reportCapabilities` added in Task 2.

- [ ] **Step 3: Run it to verify it fails**

```bash
npx vitest run packages/engine-jam
```

Expected: FAIL — `createJamEngine` does not exist.

- [ ] **Step 4: Implement mount and unmount**

`mount.tsx` renders Excalidraw into the host element, wires `capabilities` to the
tool set, and returns an `EngineSession` with `setCapabilities`, `requestSnapshot`
and `unmount`. `setCapabilities` must affect the **live** session — conformance
drives an edit after revocation and asserts no `dirty` event.

- [ ] **Step 5: Verify and commit**

```bash
npm run typecheck && npm run lint
npx vitest run packages/engine-jam
git add packages/engine-jam vite.config.ts eslint.config.js
git commit -m "feat(engine-jam): Excalidraw mounted behind the engine port"
```

- [ ] **Step 6: Mutation-verify**

Make `setCapabilities` store into a variable the tool wiring does not read;
confirm conformance's _"honours a capability REVOKED while mounted"_ fails.

---

### Task 5: Index extraction from Excalidraw elements

**Files:**

- Create: `packages/engine-jam/src/index-extract.ts`, `src/index-extract.test.ts`

**Interfaces:**

- Consumes: `BoardNode` from `@board-kit/contracts`.
- Produces: `extractIndex(elements): readonly BoardNode[]`.

- [ ] **Step 1: Write the failing test**

Cases, each with its reason:

- A standalone text element becomes a **`text`** node carrying its content, and a
  rectangle with bound text becomes a **`sticky`** carrying it. Both kinds exist
  in `BoardNodeKind`, and collapsing labels into stickies tells an agent the board
  is covered in notes when it is covered in captions — it would read back a
  diagram it never drew. Either way `text` must be populated: search and agents
  read it, and an empty one makes a board unfindable by its own content.
- An arrow with **both** `startBinding` and `endBinding` becomes a `connector`
  carrying `from`/`to`; an unbound arrow or line becomes a `shape`. Mapping every
  arrow to `shape` erases the relationships an agent draws with `connect` — it
  could see a line but not what it joins, so it could not read back the diagram
  it just produced (`agent-access-design.md`).
- Any `label` lands in `text`, so edge labels are searchable.
- `isDeleted` elements are omitted. Excalidraw tombstones rather than removing,
  and a deleted sticky that stays findable is a deletion the user watched fail.
- Every node carries a `bbox`. Comment anchoring and thumbnails both need one,
  and a node without it is unanchorable.

- [ ] **Step 2: Run it to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/index-extract.test.ts
```

- [ ] **Step 3: Verify the conformance index cases now pass**

The suite checks the mounted index and the headless `buildIndex` against the same
rules. Both must pass; the headless one is the surface search, agents and comment
anchoring read, so a malformed one is not a lesser failure.

- [ ] **Step 4: Commit**

```bash
git add packages/engine-jam
git commit -m "feat(engine-jam): extract a board index from a scene"
```

- [ ] **Step 5: Mutation-verify**

Drop the `isDeleted` filter; confirm the omission case fails. Map every arrow to
`shape`; confirm the connector case fails.

---

### Task 6: Reconciliation, from shared vectors

**Files:**

- Create: `vectors/reconcile.json`, `packages/engine-jam/src/reconcile.ts`, `src/reconcile.test.ts`

**Interfaces:**

- Consumes: the vector file.
- Produces: `reconcile(local, incoming): readonly Element[]`.

- [ ] **Step 1: Write the vectors**

`vectors/reconcile.json` — each case `{ name, local, incoming, expected }`:

- `higher-version-wins` — incoming `version: 2` replaces local `version: 1`.
- `lower-version-loses` — incoming `version: 1` does not replace local `version: 2`.
- `equal-version-lower-nonce-wins` — the documented Excalidraw rule, and the only
  one two clients can disagree about while both believing they are right.
- `equal-version-higher-nonce-loses` — the same rule from the other side.
- `unknown-element-is-added` — a late joiner receives elements it has never seen.
- `idempotent` — applying one update twice equals applying it once.
- `order-independent` — applying A then B equals B then A. Without this, late
  joiners and reconnects diverge, and the divergence is silent.

- [ ] **Step 2: Write the failing test**

```ts
import { readFileSync } from "node:fs";
import { reconcile } from "./reconcile.ts";

/**
 * The rules, read rather than restated.
 *
 * THROWS if the file cannot be read. A loader that returned zero cases would
 * turn this suite into a test of nothing, which is a failure mode this
 * codebase has already shipped once.
 */
const vectors = (): readonly Case[] => {
  // `import.meta.url`, not `__dirname`: this package is `"type": "module"`, so
  // `__dirname` is undefined and the suite would fail before reading a vector.
  const raw = readFileSync(new URL("../../../vectors/reconcile.json", import.meta.url), "utf8");
  const cases = JSON.parse(raw) as Case[];
  if (cases.length === 0) throw new Error("reconcile vectors are empty");
  return cases;
};

describe("reconcile", () => {
  const cases = vectors();

  // The COUNT, asserted. A truncated or partially-parsed file otherwise passes
  // by running fewer cases than it contains.
  it("runs every vector", () => {
    expect(cases.length).toBe(7);
  });

  it.each(cases)("$name", ({ local, incoming, expected }) => {
    expect(reconcile(local, incoming)).toEqual(expected);
  });

  // The two PROPERTIES, which a single call cannot show. A runner that only
  // ever evaluates `reconcile(local, incoming)` passes vectors named
  // "idempotent" and "order-independent" against an implementation that is
  // neither — the names would be the only thing asserting them.
  it.each(cases)("$name is idempotent", ({ local, incoming }) => {
    const once = reconcile(local, incoming);
    expect(reconcile(once, incoming)).toEqual(once);
  });

  it.each(cases)("$name picks the same winners in either order", ({ local, incoming }) => {
    // Per ELEMENT, not per array. Two disjoint sets merge to `[a, b]` one way
    // and `[b, a]` the other, and both are correct: element order is z-order
    // in Excalidraw, so an implementation made to satisfy array equality would
    // sort the scene and silently restack everything on it.
    //
    // What must converge is which version of each element survives — that is
    // the property two clients receiving the same updates in different orders
    // depend on, and the one they have no way to notice the loss of.
    const byId = (els: readonly Element[]) => new Map(els.map((e) => [e.id, e]));
    expect(byId(reconcile(local, incoming))).toEqual(byId(reconcile(incoming, local)));
  });
});
```

- [ ] **Step 3: Run it to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/reconcile.test.ts
```

- [ ] **Step 4: Commit**

```bash
git add vectors packages/engine-jam
git commit -m "feat(engine-jam): reconcile a scene from shared vectors"
```

- [ ] **Step 5: Mutation-verify**

Point the loader at a path that does not exist; confirm the suite ERRORS rather
than reporting zero passing cases. Delete a vector from the file; confirm
_"runs every vector"_ fails.

---

## Relay

### Task 7: `jam-sync` scaffold, reconciliation and persistence

**Files:**

- Create: `jam-sync/package.json`, `jam-sync/tsconfig.json`, `jam-sync/package-lock.json`
- Create: `jam-sync/src/reconcile.ts`, `src/reconcile.test.ts`
- Create: `jam-sync/migrations/001-jam-boards.sql`
- Create: `jam-sync/src/store.ts`, `src/store.test.ts`
- Modify: root `eslint.config.js`

**Interfaces:**

- Consumes: `scopeOf` from `board-identity` (Task 1); the vectors (Task 6).
- Produces: `reconcile(local, incoming)`; `createStore(pool)` with `loadScene`, `saveScene`, `purgeBoard`.

- [ ] **Step 1: Scaffold**

```json
{
  "name": "chat-jam-sync",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "start": "node --enable-source-maps dist/server.js",
    "dev": "tsx src/server.ts",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "migrate": "node --enable-source-maps dist/migrate.js",
    "test": "vitest run"
  },
  "dependencies": {
    "board-identity": "file:../board-identity",
    "chat-acl-bridge": "file:../acl-bridge",
    "pg": "^8.13.0",
    "ws": "^8.18.0"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "@types/pg": "^8.11.0",
    "@types/ws": "^8.5.0",
    "tsx": "^4.19.0",
    "typescript": "^5.7.0",
    "vitest": "^3.0.0"
  },
  "engines": { "node": ">=22" }
}
```

Copy `acl-bridge/tsconfig.json` for module resolution, with `"declaration": true`.
Add `"jam-sync"` to the root ESLint `ignores`.

Run `npm install` **inside `jam-sync`** and **commit its `package-lock.json`**.
It sits outside the root workspace, so the root install never generates one, and
the clean-machine gate runs `npm ci` — which fails outright without a lockfile
rather than resolving versions on the fly. `acl-bridge` already carries one.

`board-identity` is a **built dependency**, not a relative import. This service
compiles with `rootDir: "src"` under NodeNext: TypeScript from outside that root
either fails to compile or emits JavaScript resolving outside `dist`. The package
has no dependencies of its own, so depending on it costs the service nothing but
the resolution.

- [ ] **Step 2: Reconciliation, from the same vectors**

`jam-sync/src/reconcile.test.ts` reads `../../vectors/reconcile.json` with the same
loud loader and the same asserted count, then runs its own implementation against
them. The implementations stay separate; the rules do not.

- [ ] **Step 3: Write the migration**

`jam-sync/migrations/001-jam-boards.sql`:

```sql
CREATE TABLE IF NOT EXISTS jam_boards (
  board_id    TEXT PRIMARY KEY,
  room_id     TEXT NOT NULL,
  elements    JSONB NOT NULL DEFAULT '[]'::jsonb,
  revision    BIGINT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS jam_boards_room_id_idx ON jam_boards (room_id);
```

`room_id` is written server-side from `scopeOf(boardId)` and exists **only** for
cleanup queries — never read to authorise. Authorisation derives the room from the
id every time, so the two cannot disagree about which room governs a board.

`revision` is what makes a write safe to lose a race. Two updates can reconcile in
order and still reach the database out of order, and the loser would then overwrite
the winner — silently, because both writes succeed. Two handlers inside one instance
are enough to cause it; a deploy that briefly overlaps two instances (D7) is the
other way. So `saveScene` compares and swaps, and a caller that loses re-reads,
re-reconciles and retries.

- [ ] **Step 4: Write the failing store test**

```ts
it("returns an empty scene for an unknown board", async () => {
  expect(await createStore(fakePool()).loadScene("nope")).toEqual([]);
});

it("round-trips a saved scene", async () => {
  const store = createStore(fakePool());
  const els = [{ id: "a", version: 1, versionNonce: 2 }];
  await store.saveScene("!r:example.org|b1", els);
  expect(await store.loadScene("!r:example.org|b1")).toEqual(els);
});

it("derives the room it stores from the board id", async () => {
  const pool = fakePool();
  await createStore(pool).saveScene("!r:example.org|b1", []);
  // Not a parameter. A caller-supplied room could name one the board does not
  // belong to, and the cleanup queries that read this column would then act on
  // the wrong room's boards.
  expect(pool.rows.get("!r:example.org|b1")?.room_id).toBe("!r:example.org");
});

it("refuses a board id with no room in it", async () => {
  await expect(createStore(fakePool()).saveScene("malformed", [])).rejects.toThrow();
});

it("refuses a write whose revision is not the one it read", async () => {
  const store = createStore(fakePool());
  const first = await store.loadSceneAt("!r:example.org|b1");
  await store.saveScene("!r:example.org|b1", [el("a")], first.revision);

  // The same revision again: this caller read before the write above landed.
  // Accepting it silently replaces the newer scene with an older one, and both
  // writes report success.
  await expect(store.saveScene("!r:example.org|b1", [el("b")], first.revision)).rejects.toThrow(
    /stale revision/,
  );
});

it("keeps both updates when writes complete out of order", async () => {
  // The race as it actually happens: two handlers reconcile in order, and the
  // database receives their writes reversed. Whoever loses the compare-and-swap
  // re-reads and re-reconciles rather than overwriting.
  const store = createStore(slowPoolWhereFirstWriteLandsLast());
  await Promise.all([applyThroughStore(store, [el("a")]), applyThroughStore(store, [el("b")])]);
  const reloaded = await store.loadScene("!r:example.org|b1");
  expect(reloaded.map((e) => e.id).sort()).toEqual(["a", "b"]);
});
```

- [ ] **Step 5: Run it to verify it fails, then implement**

```bash
cd jam-sync && npx vitest run
```

- [ ] **Step 6: Commit and mutation-verify**

```bash
git add jam-sync vectors
git commit -m "feat(jam-sync): scaffold, reconciliation and persistence"
```

Make `saveScene` take `roomId` as a parameter again; confirm _"derives the room"_
fails. Delete a vector; confirm the count assertion fails.

---

### Task 8: `jam-sync` authorisation

**Files:**

- Create: `jam-sync/src/authorise.ts`, `src/authorise.test.ts`
- Modify: the board-enable path (`setupAction`'s `run`, Stage 0 Task 9) and its tests
- Modify (board-kit): `packages/contracts/src/host.ts` — `BoardCatalog.reprovisionAction`; its conformance suite; `packages/boards/src/BoardList.tsx` and tests
- Modify: `packages/board-matrix/src/catalog.ts` — implement it
- Modify: `jam-sync/src/server.ts` (startup check), `README.md`

**Interfaces:**

- Consumes: `createAclBridge` (Stage 0 Task 7), `scopeOf` (Task 1).
- Produces, additionally: the service account's membership of every board-enabled room.
- Produces: `createAuthoriser({ bridge })` with `forConnection(token, boardId)` returning `{ allowed, canWrite, capabilities: Capability[], lifecycle, reason? }`.

- [ ] **Step 1: Write the failing test**

```ts
const build = (caps: string[], allowed = true, lifecycle = "active") =>
  createAuthoriser({
    bridge: {
      canAccess: () =>
        Promise.resolve({ allowed, capabilities: new Set(caps), canManage: false, lifecycle }),
    },
  });

it("permits writes when edit is granted", async () => {
  expect(await build(["view", "edit"]).forConnection("tok", "!r:example.org|b1")).toMatchObject({
    allowed: true,
    canWrite: true,
  });
});

it("permits connection but refuses writes without edit", async () => {
  expect(await build(["view", "comment"]).forConnection("tok", "!r:example.org|b1")).toMatchObject({
    allowed: true,
    canWrite: false,
  });
});

it("denies a non-member entirely", async () => {
  expect(await build([], false).forConnection("tok", "!r:example.org|b1")).toMatchObject({
    allowed: false,
    canWrite: false,
    capabilities: [],
  });
});

it("derives the room from the board id rather than trusting a parameter", async () => {
  const seen: string[] = [];
  const authoriser = createAuthoriser({
    bridge: {
      canAccess: (_t: string, _b: string, roomId: string) => {
        seen.push(roomId);
        return Promise.resolve({
          allowed: true,
          capabilities: new Set(["view"]),
          canManage: false,
          lifecycle: "active",
        });
      },
    },
  });
  await authoriser.forConnection("tok", "!r:example.org|b1");

  // The claim is self-checking: a client can only name a room it belongs to,
  // because the bridge reads the board's state event IN that room. Taking the
  // room from a separate field would let a member of one room open a board id
  // belonging to another and be graded against the room they named.
  expect(seen).toEqual(["!r:example.org"]);
});

it("denies a board id carrying no room", async () => {
  expect(await build(["view", "edit"]).forConnection("tok", "malformed")).toMatchObject({
    allowed: false,
    canWrite: false,
    capabilities: [],
  });
});

it("refuses writes to an archived board while still permitting reads", async () => {
  // Archive is reversible, so the scene stays readable — but a write to an
  // archived board is a change to something the room has retired.
  const grant = await build(["view", "edit"], true, "archived").forConnection(
    "tok",
    "!r:example.org|b1",
  );
  expect(grant).toMatchObject({ allowed: true, canWrite: false });

  // And `edit` is gone from the capabilities themselves. The shell renders
  // from this array, so leaving `edit` in it shows tools every use of which is
  // refused — with the engine's own answer as the thing that authorised them.
  expect(grant.capabilities).not.toContain("edit");
});

it("denies a deleted board outright rather than opening it read-only", async () => {
  // The row outlives the deletion by the retention window, which exists to
  // make deletion recoverable. Serving snapshots from it turns that window
  // into a way for anyone holding a board id to keep reading deleted content.
  expect(
    await build(["view", "edit"], true, "deleted").forConnection("tok", "!r:example.org|b1"),
  ).toMatchObject({ allowed: false, capabilities: [] });
});

it("returns capabilities as a JSON-safe array, not a Set", async () => {
  const grant = await build(["view", "comment"]).forConnection("tok", "!r:example.org|b1");
  expect(Array.isArray(grant.capabilities)).toBe(true);
  expect(JSON.parse(JSON.stringify(grant)).capabilities).toEqual(["view", "comment"]);
});

it("returns no capabilities on every denial path", async () => {
  // Two independent ways to be denied. If one returns [] and the other
  // undefined, roster construction downstream behaves differently depending on
  // WHY access failed — a bug reproducible under only one failure mode.
  expect((await build([], false).forConnection("tok", "!r:example.org|b1")).capabilities).toEqual(
    [],
  );
  expect((await build(["view"]).forConnection("tok", "malformed")).capabilities).toEqual([]);
});

it("propagates an unavailable bridge rather than reporting a denial", async () => {
  const authoriser = createAuthoriser({
    bridge: { canAccess: () => Promise.reject(new AclError("unavailable", "homeserver down")) },
  });
  // A denial would be indistinguishable from a real one to every caller, and
  // the connection handler must be able to tell "you may not" from "we could
  // not ask" — they have opposite consequences for a live socket.
  await expect(authoriser.forConnection("tok", "!r:example.org|b1")).rejects.toThrow();
});
```

- [ ] **Step 2: Run it to verify it fails, then implement**

```bash
cd jam-sync && npx vitest run src/authorise.test.ts
```

Implement: `scopeOf(boardId)`; deny if null; `bridge.canAccess(token, boardId, roomId)`;
deny if not allowed; `canWrite = capabilities.has("edit") && lifecycle === "active"`;
return `capabilities: [...grant.capabilities]`. Denials return `[]`, never `undefined`.
An `unavailable` error propagates.

The ACL bridge must report `lifecycle` — it already reads the board's state event,
so this is a return-shape change, not a second round trip. Extend it in this task,
with its own test.

- [ ] **Step 3: Provision the service identity**

Enabling boards in a room already writes state (Stage 0 Task 9). It now also
**invites the configured service account**, so the relay can later read that room's
board state and tell "this board is gone" from "I cannot see it" (D6).

An ordinary bot account, not an application service: an AS registration is a
homeserver configuration change and a restart, which an accredited deployment
treats as change control rather than a deploy.

```ts
it("invites the board service when boards are enabled", async () => {
  await setupAction(ROOM)?.run();
  expect(invited).toContain("@jam-sync:agency.gov");
});

it("enables boards even when the service is already a member", async () => {
  // Re-running the setup action is ordinary — a policy change re-provisions
  // rooms — and a duplicate invite must not fail the enable it is part of.
  alreadyJoined("@jam-sync:agency.gov");
  await expect(setupAction(ROOM)?.run()).resolves.not.toThrow();
});

it("still enables boards when the invite fails", async () => {
  // The invite buys deletion hygiene, not access. Failing the whole enable
  // over it would make an unrelated service outage block people from using
  // boards at all. The cost of a missing invite is bounded and recoverable:
  // the relay starts degraded, lists the room as inaccessible, retries, and
  // concludes nothing about it — so the room works, and only its deletion
  // sweep waits for the invite to land.
  invitesFail();
  await expect(setupAction(ROOM)?.run()).resolves.not.toThrow();
  expect(warnings).toContainEqual(expect.stringMatching(/service account/i));
});
```

`jam-sync` **starts degraded rather than refusing to start.** Two failures look
alike at startup and must not be treated alike:

- **Its credentials do not work at all** — no identity, rejected token. Nothing this
  service does is possible, so it exits. That is a misconfiguration.
- **Some rooms are unreadable** — never invited, or the bot was removed. Every other
  room still works, so it serves them and records the rest as inaccessible.

Refusing to start on the second is what turns a deliberately non-blocking invite
failure into a full outage later: a room enabled while invites were failing stores a
scene, and the next restart takes down boards for every room, including the ones the
service can read perfectly well. The blast radius would be inverted — a small,
recoverable gap in one room becomes total unavailability.

Inaccessible rooms are exposed on the health endpoint and retried (Task 17). They
are never a reason to conclude anything about a board (D6).

```ts
it("starts with rooms it cannot read, and reports them", async () => {
  const service = await start({ readable: ["!a:example.org"], forbidden: ["!b:example.org"] });
  expect(service.listening).toBe(true);
  expect(service.health().inaccessibleRooms).toEqual(["!b:example.org"]);
});

it("serves the rooms it can read while others are inaccessible", async () => {
  // The failure is per room. A board in a readable room must not be affected
  // by one in a room the service was never invited to.
  const socket = await connect({ board: "!a:example.org|b1" });
  expect(socket.sent[0]).toMatchObject({ type: "snapshot" });
});

it("exits when its own credentials are rejected", async () => {
  // Not a state of the world — a misconfiguration. Serving on with an identity
  // the homeserver refuses would mean every sweep is inconclusive forever, and
  // deletion would silently never happen at all.
  await expect(start({ token: "invalid" })).rejects.toThrow(/credentials/i);
});
```

The account id is configuration on both sides, and the README records that a
deployment must create it before enabling boards anywhere.

- [ ] **Step 4: Commit and mutation-verify**

```bash
git add jam-sync acl-bridge packages src README.md
git commit -m "feat(jam-sync): connection authorisation and service provisioning"
```

Take the room from a parameter instead of the id; confirm the derivation case
fails. Return `undefined` for one denial path; confirm the both-paths case fails.
Convert `unavailable` to a denial; confirm the propagation case fails. Make a
failed invite reject the enable; confirm the third provisioning case fails.

---

### Task 9: `jam-sync` relay, grants and revalidation

**Files:**

- Create: `jam-sync/src/rooms.ts`, `src/rooms.test.ts`, `src/connection.ts`, `src/connection.test.ts`, `src/server.ts`, `src/ticket.ts`, `src/ticket.test.ts`
- Modify: `acl-bridge/src/index.ts` and tests — `canAccessAsUser`
- Modify: `src/data/web/WebDataLayer.ts`, `src/data/tauri/TauriDataLayer.ts`, `src/data/in-memory-data-layer.ts`, `packages/contracts/src/data-layer.ts` — `boardSyncTicket(boardId)`, with contract tests

**Interfaces:**

- Consumes: `createAuthoriser` (Task 8), `createStore` (Task 7), `reconcile` (Task 7).
- Produces: `createJamRooms({ store })` with `join`, `broadcast`, `leave`, `roster`; `handleConnection(socket, deps)`; a server on `PORT`.

**The credential never appears in the URL.** A Matrix access token is a
long-lived bearer credential, and a query string is written to reverse-proxy
access logs, browser history and every diagnostic that records a request target
— none of which are places a token can be revoked from. The browser cannot set
headers on a WebSocket handshake, so the credential rides the one header it can
control: `Sec-WebSocket-Protocol`.

Better still, it is not the Matrix token at all. Chat mints a **short-lived,
single-board ticket** from the data layer and the client presents that; the
relay redeems it with the ACL bridge. A leaked URL then exposes a credential
that is already expired and could only ever have opened one board.

```ts
it("takes the credential from the subprotocol, not the query string", async () => {
  const socket = await connect({ board: BOARD, ticket: "tkt" });
  expect(socket.handshake.url).not.toContain("tkt");
  expect(socket.handshake.protocols).toContain("jam.ticket.tkt");
});

it("closes 4400 when no credential was offered", async () => {
  // Before authorising: an unauthenticated request must not reach the bridge.
});

it("refuses a ticket minted for another board", async () => {
  // A ticket is scoped to one board, so a leaked one cannot be replayed
  // against every board its holder can see.
});

it("refuses an expired ticket", async () => {});
```

**The exchange is Task 3**, which owns minting, redemption, `canAccessAsUser` and
both platforms' providers. This task consumes it: the handler takes the ticket from
the subprotocol header, redeems it, and then still authorises — a demotion between
minting and connecting must take effect, so a ticket proves _who asked and for
what_, never _what they may do_.

The server selects a **fixed** subprotocol — `jam.v1` — in its handshake response.
Echoing the offered credential back as the selected protocol would write it into
every client-side connection object and any diagnostic that logs the negotiated
protocol, which is the exposure this design exists to remove.

```ts
it("selects a fixed subprotocol rather than echoing the credential", async () => {
  const socket = await connect({ board: BOARD, ticket: "tkt" });
  expect(socket.handshake.selectedProtocol).toBe("jam.v1");
});
```

The lifetime is configuration with a short default, recorded in the README beside
its reasoning. The signing secret is service configuration and never leaves it.

**Rejected fallback, recorded so it is not revisited by accident:** carrying the
Matrix access token over the subprotocol header instead. It is less work and it
keeps the token out of URLs, but it leaves a long-lived account credential in the
client's connection state and in relay memory for the life of every open board —
and it gives reconnect and revocation no boundaries at all, since the same
credential works forever. That is a security debt that gets harder to remove as
more depends on it, not easier.

- [ ] **Step 1: Write the failing room tests**

- Joining delivers the current scene.
- A broadcast reaches every participant but the sender.
- `leave` stops delivery.
- The scene is evicted when the last participant leaves — held state for a board
  nobody has open is a leak per open board, for the life of the process.
- The scene is persisted after each broadcast, so a crash loses at most one update.

- [ ] **Step 2: Write the failing connection tests**

```ts
it("closes 4400 when board or token is missing, before authorising", async () => {
  // Before, deliberately: an unauthenticated request must not reach the ACL
  // bridge at all, or an unauthenticated caller can probe it for timing.
});

it("closes 4403 with the grant's reason when denied", async () => {});

it("sends a snapshot carrying the server's own grant, not just canWrite", async () => {
  // The engine's grant starts UNCONSTRAINED, so until the relay states one the
  // shell renders whatever the host allows. Sending only `canWrite` leaves
  // comment and export unstated at the one moment the two graders are most
  // likely to disagree — connection — and an unchanged viewer grant then shows
  // edit tools indefinitely, because a `grant` frame is only sent on CHANGE.
  expect(socket.sent[0]).toMatchObject({
    type: "snapshot",
    canWrite: false,
    capabilities: ["view"],
  });
});

it("persists, then broadcasts, then acknowledges", async () => {
  socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
  await settle();

  // That order, and no other. An ack is the client's permission to stop
  // holding the edit, so acking before the row is written means a crash loses
  // work the sender has been told is safe. Broadcasting before persisting
  // shows everyone else an edit that may not survive.
  expect(order).toEqual(["save", "broadcast", "ack"]);
  expect(socket.sent).toContainEqual({ type: "ack", updateId: "u1" });
});

it("rejects rather than acknowledging when persistence fails", async () => {
  // An ack the store did not earn is the worst frame this relay can send: the
  // client retires the edit and nothing holds it anywhere.
  store.failNextSave();
  socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
  await settle();
  expect(socket.sent).toContainEqual({
    type: "reject",
    updateId: "u1",
    reason: "not-persisted",
  });
});

it("rejects an update from a connection without write capability", async () => {
  socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
  await settle();

  // The client already refuses to send this, so enforcement here is what makes
  // that a convenience rather than the control. REJECTED rather than dropped:
  // a silent drop leaves the sender holding an edit forever, showing work on a
  // canvas nobody else will ever see.
  expect(broadcasts).toHaveLength(0);
  expect(socket.sent).toContainEqual({
    type: "reject",
    updateId: "u1",
    reason: "no-write-capability",
  });
});

it("rejects an update carrying no id", async () => {
  // An unidentified update can be neither acknowledged nor retired, so the
  // sender waits forever for an answer that cannot be addressed to it.
  socket.receive({ type: "update", elements: [el("a")] });
  await settle();
  expect(broadcasts).toHaveLength(0);
});

it("acknowledges a replayed update without applying or rebroadcasting it", async () => {
  socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
  await settle();
  const after = { saves: saved.length, casts: broadcasts.length };

  // The ack was lost, so the client reconnected and sent it again. This is the
  // ordinary consequence of acknowledging at all: a client that retires on ack
  // MUST resend what it never heard about.
  socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
  await settle();

  expect(socket.sent.filter((m) => m.type === "ack" && m.updateId === "u1")).toHaveLength(2);
  expect(saved).toHaveLength(after.saves);
  expect(broadcasts).toHaveLength(after.casts);
});

it("remembers ids across a reconnect of the same board", async () => {
  // The dedupe cannot live on the connection: a replay arrives on a NEW socket
  // by definition, because the old one is what dropped.
  socket.close();
  const revived = await connect({ board: "!r:example.org|b1" });
  revived.receive({ type: "update", updateId: "u1", elements: [el("a")] });
  await settle();
  expect(broadcasts).toHaveLength(after.casts);
});

it("broadcasts a roster when someone joins", async () => {
  const a = await connect({ board: BOARD });
  const b = await connect({ board: BOARD });
  await settle();

  // Presence has no other delivery path. Task 12 reads the roster from a real
  // session, and a relay that never sends one leaves it permanently empty —
  // while every test written against a fake session passes.
  expect(a.sent.filter((m) => m.type === "roster").at(-1)).toMatchObject({
    participants: [
      { userId: "@a:example.org", capabilities: ["view", "edit"] },
      { userId: "@b:example.org", capabilities: ["view"] },
    ],
  });
});

it("broadcasts a roster when someone leaves", async () => {
  // Without this the reconnect rule — replace, never merge — has nothing to
  // replace with, and everyone who left stays on screen until a remount.
});

it("broadcasts a roster when a re-grade changes someone's capabilities", async () => {
  // The roster carries capabilities, so a demotion changes it. A relay that
  // only sends the demoted user a `grant` leaves everyone else believing they
  // are still looking at an editor.
});

it("relays cursors without persisting them", async () => {
  // Cursors are presence, not document. Persisting them would write on every
  // mouse move and leave a dead cursor in a stored scene.
});

it("re-grades a live connection and sends a grant frame when the answer changes", async () => {
  const clock = fakeClock();
  const grants = [writer(), viewer()];
  const socket = await connectWith(() => grants.shift() ?? viewer(), clock);
  clock.advance(REVALIDATE_MS);
  await settle();

  // Bounded revocation: the demotion took effect on the live socket, not at
  // the next connect. How long "bounded" is, is the polling interval.
  expect(socket.sent.filter((m) => m.type === "grant")).toEqual([
    { type: "grant", canWrite: false, capabilities: ["view"] },
  ]);
});

it("sends no grant frame when the answer has not changed", async () => {
  // Otherwise every interval re-announces a grant nobody changed, and the
  // client cannot tell a real revocation from noise.
});

it("refuses writes once authorisation is stale, without changing the grant", async () => {
  // A LIVE socket first: the connection has to be established and writing
  // before staleness means anything. An authoriser that throws on the first
  // call tests a failed connection, which is a different case entirely.
  let answers = 0;
  const socket = await connectWith(() => {
    answers += 1;
    if (answers === 1) return writer();
    throw new AclError("unavailable", "homeserver down");
  }, clock);
  socket.receive({ type: "update", updateId: "u1", elements: [el("a")] });
  await settle();
  expect(socket.sent).toContainEqual({ type: "ack", updateId: "u1" });

  clock.advance(REVALIDATE_MS * STALE_AFTER);
  await settle();
  socket.receive({ type: "update", updateId: "u2", elements: [el("b")] });
  await settle();

  // A revoked user writing through an outage is the failure that matters. A
  // viewer briefly shown tools whose writes are refused is not — so the GRANT
  // is unchanged and the client keeps displaying what it had, while the write
  // itself is refused and said so.
  expect(broadcasts).toHaveLength(1);
  expect(socket.sent.filter((m) => m.type === "grant")).toHaveLength(0);
  expect(socket.sent).toContainEqual({
    type: "reject",
    updateId: "u2",
    reason: "authorisation-stale",
  });
});

it("closes the socket when a re-grade denies access outright", async () => {
  let answers = 0;
  const socket = await connectWith(() => {
    answers += 1;
    return answers === 1 ? writer() : denied();
  }, clock);
  clock.advance(REVALIDATE_MS);
  await settle();

  // Narrowing a grant is not enough here: this user was removed from the room,
  // so they have lost READ access, and a still-joined socket goes on
  // delivering scene broadcasts, rosters and cursors to them.
  expect(socket.closed).toBe(true);
  expect(rooms.roster(BOARD)).toHaveLength(0);
});

it("closes the socket after repeated authorisation failures", async () => {
  // Refusing writes indefinitely against a bridge that never recovers leaves a
  // session that looks alive and can do nothing.
});
```

- [ ] **Step 3: Run to verify they fail, then implement**

```bash
cd jam-sync && npx vitest run
```

The handler parses `?board=` and takes the credential from the **`Sec-WebSocket-Protocol`
subprotocol header**, closes `4400` if either is missing **before** authorising, calls `forConnection`, closes `4403` with the reason if denied, joins
with `{ userId, displayName, capabilities }` from the grant, sends
`{ type: "snapshot", elements, canWrite, capabilities }` — the grant's full,
JSON-safe capability array, not `canWrite` alone — answers every `update` with `ack` or `reject` with a reason, relaying only when
the current grant allows and authorisation is not stale, relays `cursor` without
persisting,
re-grades every `REVALIDATE_MS`, **closes the socket and calls `rooms.leave` when a
re-grade returns `allowed: false`**, emits `grant` only on change otherwise,
**broadcasts a `roster` on join, on leave and whenever a re-grade changes a
participant's capabilities**, and calls `rooms.leave` on close.

A definite denial and a stale answer are not the same event, and D2's "keep the
grant, refuse the writes" rule is about the second only. Someone removed from the
room has lost read access too: leaving them joined keeps delivering scene
broadcasts, rosters and cursors to a person the homeserver now refuses.

The roster is the only way presence reaches a client. Its absence is invisible
to every test written against a fake session, which is why it is pinned here
rather than in Task 12.

`REVALIDATE_MS` defaults to the bridge's TTL: the grant is cached, so a revalidation
inside the TTL costs no homeserver round trip.

Applied ids are held **per board**, not per connection — a replay arrives on a new
socket by definition — in a bounded LRU sized to a reconnect's worth of edits. An
id evicted before its replay is re-applied rather than deduplicated, which
reconciliation makes harmless: the vectors pin idempotence, so a second application
of the same elements changes nothing. The window exists to suppress the rebroadcast,
not to make the merge safe.

Ids are client-generated UUIDs. Globally unique, so they survive a reconnect
without coordination, and meaningless to anyone but their sender.

- [ ] **Step 4: Commit and mutation-verify**

```bash
git add jam-sync acl-bridge packages src
git commit -m "feat(jam-sync): relay with tickets and live re-grading"
```

Emit a grant frame every interval; confirm _"sends no grant frame when unchanged"_
fails. Hold applied ids on the connection rather than the board; confirm the
across-a-reconnect case fails. Rebroadcast a replay; confirm the replay case
fails. Keep accepting writes while stale; confirm the staleness case fails. Change
the displayed grant on staleness; confirm the same case fails on its second
assertion.

---

## Session

### Task 10: Session and capability intersection

**Files:**

- Create: `packages/engine-jam/src/session.ts`, `src/session.test.ts`

**Interfaces:**

- Consumes: `reconcile` (Task 6), the wire protocol (Task 9).
- Produces: `createJamSession({ url, ticket, boardId, connect? })` with `scene()`, `applyLocal()`, `onRemote()`, `onRoster()`, `onGrant()`, `setShellCapabilities()`, `canWrite()`, `close()`.

`ticket` is the **thunk** `boardSyncTicket(boardId)` from Task 3, not a value, and
**every connection attempt invokes it again** — including every reconnect, without
checking whether the previous one might still be valid. A ticket short enough to be
safe has expired by the time a reconnect needs one, and single-use means even an
unexpired one is spent. A session that captured a credential opens exactly one
socket and then cannot recover.

- [ ] **Step 1: Write the failing test**

```ts
it("resolves with the snapshot the server sent", async () => {});

it("reports the snapshot's grant upward immediately", async () => {
  const seen: ReadonlySet<string>[] = [];
  const session = createJamSession({
    url: "ws://x",
    ticket: mintTicket,
    boardId: "b1",
    connect: () => socket,
  });
  session.onGrant((caps) => seen.push(caps));
  socket.emit({ type: "snapshot", elements: [], canWrite: false, capabilities: ["view"] });
  await session.ready;

  // Through the SAME path a later `grant` frame takes. A session that reports
  // its grant only when it changes never reports the first one.
  expect(seen.at(-1)?.has("edit")).toBe(false);
});

it("takes write capability from the server, not from a client request", async () => {
  const socket = createFakeSocket();
  const session = createJamSession({
    url: "ws://x",
    ticket: mintTicket,
    boardId: "b1",
    connect: () => socket,
  });
  socket.emit({ type: "snapshot", elements: [], canWrite: false });
  await session.ready;
  expect(session.canWrite()).toBe(false);
});

it("does not send when the server refused write capability", async () => {
  // Defence in depth: the server already refuses, and the client must not try.
});

it("does not send when the SHELL has revoked edit, even if the server allows it", async () => {
  const socket = createFakeSocket();
  const session = createJamSession({
    url: "ws://x",
    ticket: mintTicket,
    boardId: "b1",
    connect: () => socket,
  });
  socket.emit({ type: "snapshot", elements: [], canWrite: true });
  await session.ready;
  session.setShellCapabilities(new Set(["view"]));
  session.applyLocal([el("a")]);

  // The two graders read the same facts by different paths at different times.
  // Neither is authoritative alone, so a write needs both — and the shell is
  // the one that knows about a demotion the relay has not re-graded yet.
  expect(socket.sent.filter((m) => m.type === "update")).toHaveLength(0);
});

it("does not send when the shell allows edit but the server has withdrawn it", async () => {
  // The same rule from the other side, and the case a client-only check misses.
  socket.emit({ type: "grant", canWrite: false, capabilities: ["view"] });
  session.applyLocal([el("a")]);
  expect(socket.sent.filter((m) => m.type === "update")).toHaveLength(0);
});

it("reports a server grant change upward", async () => {
  const seen: ReadonlySet<string>[] = [];
  session.onGrant((caps) => seen.push(caps));
  socket.emit({ type: "grant", canWrite: false, capabilities: ["view"] });

  // The engine turns this into BoardEvent.capabilities. Without it the shell
  // renders edit tools over a session every write is refused by, and the user
  // discovers the revocation by drawing.
  expect(seen.at(-1)?.has("edit")).toBe(false);
});

it("decodes wire capabilities into a Set exactly once", async () => {
  socket.emit({
    type: "roster",
    participants: [
      { userId: "@a:example.org", displayName: "A", capabilities: ["view", "comment"] },
    ],
  });
  expect(roster[0]?.capabilities).toBeInstanceOf(Set);
  expect(roster[0]?.capabilities.has("comment")).toBe(true);
});

it("tolerates a frame that arrived through real JSON serialisation", async () => {
  // `Participant.capabilities` is a ReadonlySet in the contract because that is
  // the right shape to USE, and an array on the wire because that is the only
  // shape that SURVIVES: JSON.stringify(new Set(...)) is {}. Decoding in two
  // places would be harmless; decoding in none empties every capability set
  // with no error raised anywhere.
  const wire = JSON.parse(
    JSON.stringify({
      type: "roster",
      participants: [{ userId: "@a:example.org", displayName: "A", capabilities: ["view"] }],
    }),
  );
  socket.emit(wire);
  expect(roster[0]?.capabilities.has("view")).toBe(true);
});
```

- [ ] **Step 2: Run to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/session.test.ts
```

`canWrite()` is `shellCapabilities.has("edit") && serverCanWrite`. The roster handler
maps each wire participant to `{ ...p, capabilities: new Set(p.capabilities) }` at
this one boundary.

- [ ] **Step 3: Wire the grant to a `BoardEvent`**

`mount.tsx` subscribes to `onGrant` and emits
`{ type: "capabilities", capabilities }`. The shell intersects it with its own.

- [ ] **Step 4: Commit and mutation-verify**

```bash
git add packages/engine-jam && git commit -m "feat(engine-jam): capability intersection over a live session"
```

Make `canWrite()` read only the server's answer; confirm the shell-revocation case
fails. Make it read only the shell's; confirm the server-withdrawal case fails.
Drop the `new Set` decode; confirm both JSON cases fail.

---

### Task 11: Reconnect

**Files:**

- Create: `packages/engine-jam/src/connection-status.ts`, `src/reconnect.test.ts`
- Modify: `packages/engine-jam/src/session.ts`, `src/mount.tsx`

**Interfaces:**

- Consumes: `createJamSession` (Task 10).
- Produces: `ConnectionStatus = "connecting" | "live" | "reconnecting" | "closed"`, surfaced **inside** the engine.

- [ ] **Step 1: Write the failing test**

```ts
it("retires an edit only when the relay acknowledges it", async () => {
  const socket = await liveSession();
  session.applyLocal([el("a")]);
  expect(session.pending()).toHaveLength(1);

  socket.emit({ type: "ack", updateId: session.pending()[0]?.updateId });
  await settle();

  // Broadcasts exclude the sender, so an ack is the ONLY thing that ever tells
  // this client its edit landed. Retiring on send instead would lose every
  // edit that was in flight when the socket dropped.
  expect(session.pending()).toHaveLength(0);
});

it("retires and reports an edit the relay rejected", async () => {
  session.applyLocal([el("a")]);
  socket.emit({
    type: "reject",
    updateId: session.pending()[0]?.updateId,
    reason: "no-write-capability",
  });
  await settle();

  // Holding it forever would replay a write the relay has already refused, on
  // every reconnect, indefinitely.
  expect(session.pending()).toHaveLength(0);
  expect(rejections).toEqual(["no-write-capability"]);
});

it("takes a rejected edit off the canvas, not just out of the queue", async () => {
  socket.emit({
    type: "snapshot",
    elements: [el("a", { version: 1 })],
    canWrite: true,
    capabilities: ["view", "edit"],
  });
  await session.ready;
  session.applyLocal([el("a", { version: 2, text: "refused" })]);
  socket.emit({
    type: "reject",
    updateId: session.pending()[0]?.updateId,
    reason: "no-write-capability",
  });
  await settle();

  // Emptying the queue leaves the element in the local document at the HIGHER
  // version, so reconciling the authoritative scene keeps it. The writer goes
  // on seeing refused work and cannot tell it from saved work.
  expect(session.scene()[0]).toMatchObject({ version: 1 });
});

it("takes discarded edits off the canvas after a reconnect that revoked write", async () => {
  // The same rollback on the other path: pending edits discarded because the
  // grant narrowed must leave the scene too.
});

it("replays edits made while disconnected once write is still granted", async () => {
  const socket = await liveSession();
  socket.drop();
  session.applyLocal([el("a")]);
  socket.reconnect({ type: "snapshot", elements: [], canWrite: true });
  await settle();

  // Silently dropping them is what the previous plan did. A user who drew
  // during a blip watched their work vanish with nothing said.
  expect(socket.sent.filter((m) => m.type === "update")).toHaveLength(1);
});

it("discards pending edits and reports it when write was revoked meanwhile", async () => {
  socket.drop();
  session.applyLocal([el("a")]);
  socket.reconnect({ type: "snapshot", elements: [], canWrite: false });
  await settle();

  // Replaying them would be a write the server refuses; keeping them silently
  // would leave the canvas showing work no one else can see.
  expect(socket.sent.filter((m) => m.type === "update")).toHaveLength(0);
  expect(discarded).toBe(1);
});

it("replaces the roster on reconnect rather than merging", async () => {
  // Merging leaves ghosts of everyone who left during the gap, and presence
  // that says people are watching when they are not is worse than none.
});

it("reports a capability change that happened during the gap", async () => {
  // Same path as any other grant change, so the shell hears about a demotion
  // it slept through.
});

it("backs off between attempts and gives up bounded", async () => {});

it("surfaces reconnecting status inside the engine", async () => {
  // A board that has quietly stopped syncing looks identical to one that is
  // working. This is engine-internal: BoardEvent has no connection variant
  // because the port is shared with an engine that has no transport at all.
  expect(status()).toBe("reconnecting");
});
```

- [ ] **Step 2: Run to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/reconnect.test.ts
```

Hold each local edit under its `updateId` until the relay `ack`s it; a `reject`
retires it too, reports the reason, and **rolls it out of the visible scene** —
which retiring alone does not do, because the elements are still in the local
document and reconciling a fresh snapshot keeps them whenever their version is
higher. That is what makes "unacknowledged" mean something: broadcasts exclude
the sender, so an ack is the only signal the sender ever gets. On reconnect:
reconcile the fresh snapshot, **replace** the roster, apply the new grant
through the Task 10 path, then replay pending edits if the new grant allows and
discard-with-rollback if it does not.
Bounded exponential backoff with jitter.

- [ ] **Step 3: Commit and mutation-verify**

```bash
git add packages/engine-jam && git commit -m "feat(engine-jam): reconnect with pending edits and a fresh grant"
```

Replay pending edits unconditionally; confirm the revocation case fails. Merge the
roster; confirm the replacement case fails. Retire an edit on send rather than on
ack; confirm the acknowledgement case fails. Ignore `reject`; confirm the
rejection case fails.

---

## Board surface

## Board surface

Carried from the superseded plan with the corrections below applied in place —
that plan is deleted, so nothing here may delegate to it.

- Imports come from `@board-kit/contracts`, never `@chat/contracts`.
- **Task 13** touches exactly one comment-port surface: an anchor produces a
  `nodeId` for `CommentStore.post(boardId, nodeId, body, point?)`. It reads no
  pages, cursors or `reach`, so Stage 0's page contract does not reach it. An
  anchor whose element was deleted resolves to `undefined`, and the thread
  renders unanchored rather than vanishing.
- **Task 14** calls `takeSnapshot(session)` against the session the shell
  mounted. It takes no board id: `EngineSession` carries no board identity, so a
  pipeline given a session for one board and a record for another could not
  detect the mismatch.

### Task 12: Presence — roster up, cursors internal

**Files:**

- Create: `packages/engine-jam/src/presence.ts`, `packages/engine-jam/src/presence.test.ts`

**Interfaces:**

- Consumes: session roster (Task 10).
- Produces: `createPresence(session, onEvent)` with `publishCursor(point)`, `onPeerCursors(handler)`, `roster()`.

> **Note the fixtures below use `new Set(...)`, and that is correct here.**
> `createPresence` consumes a `JamSession`, which sits _downstream_ of Task 8's
> wire decode — by this point capabilities are already `Set`s and match the
> board layer's `Participant`. The array shape belongs only between `jam-sync`
> and `createJamSession`. Tests here use `createFakeSession` (decoded), not
> `createFakeSocket` (wire); converting these to arrays would be moving the
> boundary, not fixing it.

- [ ] **Step 1: Write the failing test**

```ts
import { createPresence } from "./presence.ts";
import { createFakeSession } from "./test-doubles.ts";

it("publishes a cursor to the transport", () => {
  const session = createFakeSession();
  createPresence(session).publishCursor({ x: 1, y: 2 });
  expect(session.sent.filter((m) => m.type === "cursor")).toHaveLength(1);
});

it("delivers peer cursors to engine-internal subscribers", () => {
  const session = createFakeSession();
  const seen: unknown[] = [];
  createPresence(session).onPeerCursors((c) => seen.push(...c));
  session.emit({ type: "cursor", userId: "@b:example.org", x: 5, y: 6 });
  expect(seen).toHaveLength(1);
});

it("exposes only roster fields upward — never cursor coordinates", () => {
  const session = createFakeSession();
  const presence = createPresence(session);
  session.emit({
    type: "roster",
    participants: [{ userId: "@a:example.org", displayName: "A", capabilities: new Set(["view"]) }],
  });
  const [participant] = presence.roster();
  expect(participant).toEqual({
    userId: "@a:example.org",
    displayName: "A",
    capabilities: new Set(["view"]),
  });
  expect(participant).not.toHaveProperty("x");
  expect(participant).not.toHaveProperty("y");
});

it("emits a roster BoardEvent so the shell can render presence", () => {
  const session = createFakeSession();
  const events: { type: string }[] = [];
  createPresence(session, (e) => events.push(e));
  session.emit({
    type: "roster",
    participants: [{ userId: "@a:example.org", displayName: "A", capabilities: new Set(["view"]) }],
  });
  expect(events.map((e) => e.type)).toContain("roster");
});

it("emits no BoardEvent for a peer cursor", () => {
  const session = createFakeSession();
  const events: { type: string }[] = [];
  createPresence(session, (e) => events.push(e));
  session.emit({ type: "cursor", userId: "@b:example.org", x: 5, y: 6 });
  expect(events).toHaveLength(0);
});
```

The third case enforces spec §5.4 structurally: if cursor coordinates ever appear on a roster participant, this fails.

Cases four and five are the split made operational. `createPresence` takes the engine's `onEvent` channel as its second argument and forwards **roster changes only**. Cursors stay entirely inside the engine — the fifth case fails if a cursor ever escapes upward, which is what keeps `BoardEvent` engine-neutral across two engines with incompatible coordinate models.

- [ ] **Step 2: Run it to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/presence.test.ts
```

Expected: FAIL, then implement.

- [ ] **Step 3: Verify and commit**

```bash
npx vitest run packages/engine-jam
git add packages/engine-jam
git commit -m "feat(engine-jam): presence with roster/cursor split"
```

---

### Task 13: Comment anchors on scene elements

**Files:**

- Create: `packages/engine-jam/src/anchors.ts`, `packages/engine-jam/src/anchors.test.ts`

**Interfaces:**

- Consumes: `BoardEvent` (`comment-anchor`), `extractIndex` (Task 5).
- Produces: `anchorFromSelection(elements, selectedIds)`, `resolveAnchor(elements, nodeId)`.

- [ ] **Step 1: Write the failing test**

```ts
import { anchorFromSelection, resolveAnchor } from "./anchors.ts";

const el = (id: string, over = {}) => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
  ...over,
});

it("anchors to the single selected element", () => {
  expect(anchorFromSelection([el("a")], ["a"])).toMatchObject({ nodeId: "a" });
});

it("anchors to the first of a multi-selection", () => {
  expect(anchorFromSelection([el("a"), el("b")], ["b", "a"])).toMatchObject({ nodeId: "b" });
});

it("returns undefined with no selection", () => {
  expect(anchorFromSelection([el("a")], [])).toBeUndefined();
});

it("resolves an anchor to its element's current position", () => {
  expect(resolveAnchor([el("a", { x: 30, y: 40 })], "a")).toEqual({ x: 30, y: 40 });
});

it("returns undefined for an anchor whose element was deleted", () => {
  expect(resolveAnchor([el("a", { isDeleted: true })], "a")).toBeUndefined();
});
```

The last case matters: comments must degrade gracefully when their anchor is deleted rather than rendering at coordinates that no longer mean anything.

- [ ] **Step 2: Run it to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/anchors.test.ts
```

Expected: FAIL, then implement. Wire `anchorFromSelection` into the engine so a comment request emits `{ type: "comment-anchor", nodeId, point }` — the shell owns the comment UI.

- [ ] **Step 3: Verify and commit**

```bash
npx vitest run packages/engine-jam
git add packages/engine-jam
git commit -m "feat(engine-jam): comment anchors bound to scene elements"
```

---

### Task 14: Snapshot and thumbnail export

**A snapshot must be RESTORABLE, not merely named.** `requestSnapshot` returning an
id while nothing stores the scene satisfies conformance and delivers nothing: the
id cannot be redeemed after the next edit, let alone after a restart. This task
therefore adds durable snapshots to the relay and store, not only PNG rendering.

```sql
-- migrations/003-snapshots.sql
CREATE TABLE IF NOT EXISTS jam_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  board_id    TEXT NOT NULL REFERENCES jam_boards(board_id) ON DELETE CASCADE,
  elements    JSONB NOT NULL,
  taken_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jam_snapshots_board_idx ON jam_snapshots (board_id);
```

```ts
it("stores the scene as it was when the snapshot was taken", async () => {
  const id = await session.requestSnapshot();
  await applyAndAck(session, [el("a", { version: 2 })]);

  // The point of a snapshot is that later edits do not reach it. An id backed
  // by nothing returns the CURRENT scene, or nothing at all, and the failure
  // shows up only when someone tries to restore.
  expect(await store.loadSnapshot(id)).toEqual([el("a", { version: 1 })]);
});

it("survives a restart", async () => {
  // In memory it is a cache, not a snapshot.
});

it("goes when its board is purged", async () => {
  // ON DELETE CASCADE, so retention does not leave scene content behind in a
  // table the deletion sweep never looks at.
});
```

**And a path to load one back.** A protocol that only creates snapshots and returns
ids leaves them unreachable: the id names a row nothing can read, so "restorable
after later edits or a restart" is still untrue. The relay gains the other half —
`{ type: "snapshot-restore", requestId, snapshotId }` answered with
`{ type: "snapshot-scene", requestId, elements }`, authorised exactly as reading the
board is, and refusing an id belonging to another board.

Restoring is deliberately a **read**: it hands the scene back and lets the client
apply it as ordinary edits, subject to write capability, rather than having the
relay overwrite the board. A server-side overwrite would be a write nobody
authorised, on a board the requester may only be able to view.

```ts
it("loads a snapshot back by id", async () => {});

it("refuses a snapshot id belonging to another board", async () => {
  // Otherwise a viewer of one board reads any scene whose id they can guess.
});

it("refuses a restore from a connection that may not view the board", async () => {});

it("does not itself overwrite the board", async () => {
  // The scene comes back as data. Applying it is a write, and goes through the
  // same capability check every other write does.
  await restore(id);
  expect(broadcasts).toHaveLength(0);
});
```

`ON DELETE CASCADE` is load-bearing: without it, purging a board leaves its
snapshots holding the very content the purge was for.

**The parent row has to exist first.** `loadScene` returns `[]` for an unknown
board without creating anything, so a board snapshotted before its first edit —
opened, snapshotted, never drawn on — has no `jam_boards` row and the insert
violates the foreign key. The relay upserts the row when a connection joins,
which is also where `room_id` is derived, so a board is durable from the moment
someone opens it rather than from the first edit.

```ts
it("snapshots a board nobody has drawn on yet", async () => {
  // Opened and snapshotted with no edits. The FK makes this a hard failure
  // rather than a missing row, and it is the first thing a new board does.
  const id = await session.requestSnapshot();
  expect(await store.loadSnapshot(id)).toEqual([]);
});
```

**Files:**

- Modify: `packages/engine-jam/src/index.ts`, `packages/engine-jam/src/session.ts`
- Create: `packages/engine-jam/src/export.ts`, `packages/engine-jam/src/export.test.ts`
- Create: `jam-sync/migrations/003-snapshots.sql`
- Modify: `jam-sync/src/store.ts`, `src/store.test.ts`, `src/connection.ts`, `src/connection.test.ts`

**Interfaces:**

- Consumes: Excalidraw's `exportToBlob`.
- Produces: `renderThumbnail(boardId)`, `requestSnapshot()` wired into the engine. The engine resolves `boardId` to a scene through `jam-sync`, which authorises it — there is no client-supplied document pointer (spec §5.1).

- [ ] **Step 1: Write the failing test**

```ts
import { renderSceneThumbnail } from "./export.ts";

it("produces a png blob from a scene", async () => {
  const blob = await renderSceneThumbnail([
    {
      id: "a",
      type: "rectangle",
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
    },
  ]);
  expect(blob.type).toBe("image/png");
});

it("produces a blob for an empty scene rather than throwing", async () => {
  expect(await renderSceneThumbnail([])).toBeInstanceOf(Blob);
});
```

Mock `exportToBlob` from `@excalidraw/excalidraw` — jsdom cannot rasterise a canvas, and real output is verified by Playwright in Task 18.

- [ ] **Step 2: Add durable snapshots to the store and the relay**

Write the migration above, then `store.saveSnapshot(boardId, elements)` and
`store.loadSnapshot(snapshotId)`, upserting the parent `jam_boards` row so a board
snapshotted before its first edit does not violate the key.

The relay gains one frame pair: the client sends
`{ type: "snapshot-request", requestId }` and the relay answers
`{ type: "snapshot-taken", requestId, snapshotId }` **after the row is committed** —
the same persist-then-answer order as `update`, for the same reason.
`requestSnapshot()` sends it and resolves with the id.

```bash
cd jam-sync && npx vitest run src/store.test.ts src/connection.test.ts
```

Run the durability cases stated above — stores the scene as it was, survives a
restart, goes when its board is purged, snapshots a board nobody has drawn on —
plus:

```ts
it("answers a snapshot request only after the row is committed", async () => {
  // An id returned before the write may name nothing, and the caller has no
  // way to find out.
  expect(order).toEqual(["saveSnapshot", "snapshot-taken"]);
});

it("refuses a snapshot request from a connection that may not view the board", async () => {
  // A snapshot is a copy of the whole scene, so whatever bars reading bars this.
});
```

- [ ] **Step 3: Run it to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/export.test.ts
```

Expected: FAIL, then implement over `exportToBlob` with a bounded max dimension so a large board does not produce a huge thumbnail.

- [ ] **Step 4: Verify and commit**

```bash
npx vitest run packages/engine-jam
(cd jam-sync && npx vitest run)
git add packages/engine-jam jam-sync
git commit -m "feat(engine-jam): snapshot and thumbnail export"
```

---

### Task 15: Mobile minimal edit mode

**Verify the mechanism against the installed Excalidraw before writing the test.**
`UIOptions` in 0.18 may not expose per-tool toggles for sticky, text, draw and
shape; if it does not, mapping `effectiveTools` into it will not typecheck and
will not hide the native controls. Check the installed package's types first, and
if the toggles are absent, render a custom toolbar over a canvas with the native
one hidden.

What must hold either way is the behaviour: a mobile profile offers exactly the
tools `effectiveTools` returns, and no native control reaches a tool it excluded.
Pin that, not the option shape.

**Files:**

- Modify: `packages/engine-jam/src/mount.tsx`
- Create: `packages/engine-jam/src/mount.mobile.test.tsx`

**Interfaces:**

- Consumes: `effectiveTools` (Stage 0 Task 1).
- Produces: no new exports; constrains the palette by surface profile.

- [ ] **Step 1: Write the failing test**

```tsx
import { render, screen } from "@testing-library/react";
import { createJamEngine } from "./index.ts";
import { createFakeTransport } from "./test-doubles.ts";

const mountWith = async (profile: "mobile" | "web") => {
  const engine = createJamEngine({ connect: createFakeTransport(), profile });
  const host = document.createElement("div");
  document.body.appendChild(host);
  await engine.mount(host, {
    boardId: "b1",
    capabilities: new Set(["view", "comment", "edit"]) as never,
    onEvent: () => undefined,
  });
};

it("offers sticky, text and draw on mobile", async () => {
  await mountWith("mobile");
  for (const tool of [/sticky/i, /text/i, /draw/i]) {
    expect(screen.getByRole("button", { name: tool })).toBeInTheDocument();
  }
});

it("omits shape tools on mobile", async () => {
  await mountWith("mobile");
  expect(screen.queryByRole("button", { name: /shape/i })).not.toBeInTheDocument();
});

it("offers shape tools on web with the identical grant", async () => {
  await mountWith("web");
  expect(screen.getByRole("button", { name: /shape/i })).toBeInTheDocument();
});
```

The third case is the proof that mobile constraint is a surface decision, not a permission one — same capability set, different palette.

- [ ] **Step 2: Run it to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/mount.mobile.test.tsx
```

Expected: FAIL, then drive Excalidraw's `UIOptions.tools` from `effectiveTools(capabilities, profile, "jam")`.

- [ ] **Step 3: Verify and commit**

```bash
npx vitest run packages/engine-jam
git add packages/engine-jam
git commit -m "feat(engine-jam): mobile minimal edit palette by surface profile"
```

---

### Task 16: Import and export of `.excalidraw` files

**Nonces must be unique across CLIENTS, not within a module.** A module-level
counter starts at the same value in every browser context, so two people
importing the same file first produce identical `version`/`versionNonce` pairs —
recreating exactly the collision the tie-break rule exists to resolve, and doing
it deterministically rather than rarely.

Generate collision-resistant nonces (`crypto.getRandomValues`) or fresh element
ids on import, and **inject the generator** so tests can be deterministic without
production being predictable. A counter chosen to make a test readable is a
counter every client shares.

```ts
it("does not collide with another client importing the same file", () => {
  // Two INDEPENDENT generators, as two browser contexts have. Calling one
  // generator twice tests a sequence, not two clients — and a shared counter
  // passes that while failing this.
  const a = importScene(file, { nonces: createNonces() });
  const b = importScene(file, { nonces: createNonces() });
  expect(a[0]?.versionNonce).not.toBe(b[0]?.versionNonce);
});
```

**Files:**

- Create: `packages/engine-jam/src/io.ts`, `packages/engine-jam/src/io.test.ts`

**Interfaces:**

- Consumes: `JamElement` (Task 6).
- Produces: `importExcalidraw(json)`, `exportExcalidraw(elements)`.

- [ ] **Step 1: Write the failing test**

```ts
import { importExcalidraw, exportExcalidraw } from "./io.ts";

const VALID = JSON.stringify({
  type: "excalidraw",
  version: 2,
  source: "https://excalidraw.com",
  elements: [
    { id: "a", type: "rectangle", x: 0, y: 0, width: 5, height: 5, version: 1, versionNonce: 1 },
  ],
  appState: {},
});

it("imports elements from a valid file", () => {
  expect(importExcalidraw(VALID).map((e) => e.id)).toEqual(["a"]);
});

it("round-trips through export and import", () => {
  const els = importExcalidraw(VALID);
  // Identity fields are REGENERATED on import (cross-client uniqueness), so
  // an exact round trip can never hold. Compare everything else, and assert
  // the nonce changed rather than ignoring it.
  const stripIdentity = (list: readonly Element[]) => list.map(({ versionNonce, ...rest }) => rest);
  const reimported = importExcalidraw(exportExcalidraw(els), { nonces: createNonces() });
  expect(stripIdentity(reimported)).toEqual(stripIdentity(els));
  expect(reimported[0]?.versionNonce).not.toBe(els[0]?.versionNonce);
});

it("rejects a file of the wrong type", () => {
  expect(() => importExcalidraw(JSON.stringify({ type: "not-excalidraw", elements: [] }))).toThrow(
    /not an excalidraw file/i,
  );
});

it("rejects malformed json", () => {
  expect(() => importExcalidraw("{{{")).toThrow(/could not be read/i);
});

it("assigns fresh version nonces on import so merges do not collide", () => {
  const first = importExcalidraw(VALID);
  const second = importExcalidraw(VALID);
  expect(first[0]?.versionNonce).not.toBe(second[0]?.versionNonce);
});
```

The last case prevents a real bug: importing the same file twice into one board with identical `versionNonce` values would make reconciliation ties non-deterministic.

- [ ] **Step 2: Run it to verify it fails, then implement**

```bash
npx vitest run packages/engine-jam/src/io.test.ts
```

Expected: FAIL, then implement. Derive fresh nonces from the **injected**
collision-resistant generator described above — `crypto.getRandomValues` in
production, a seeded stub in tests. A module-level counter is what makes tests
deterministic _and_ makes every browser context produce the same sequence, so
determinism has to come from the injection point rather than from the generator
itself.

- [ ] **Step 3: Verify and commit**

```bash
npx vitest run packages/engine-jam
git add packages/engine-jam
git commit -m "feat(engine-jam): .excalidraw import and export"
```

---

## Lifecycle and product

### Task 17: Board deletion, purge and retention

**Files:**

- Create: `jam-sync/migrations/002-retention.sql`, `jam-sync/src/lifecycle.ts`, `src/lifecycle.test.ts`
- Modify: `jam-sync/src/server.ts`, `README.md`, `docs/ROADMAP.md`

**Interfaces:**

- Consumes: `createStore` (Task 7); a homeserver client authenticated as the service.
- Modify: `jam-sync/src/store.ts` and tests — `listBoards()`
- Produces: `markDeleted(boardId)`, `sweepLifecycle()`, `sweepRetention(olderThan)`.

**The sweep needs something to enumerate.** Task 7's store loads, saves and purges
one board at a time; nothing lists them. `listBoards()` returns `{ boardId, roomId,
deletedAt }` for every row, and without it both the deletion sweep and the
inaccessible-room report have no source for the ids they are specified to inspect.

**The trigger, stated.** `jam-sync` holds its **own** access token — configured, not
a user's — and periodically asks the homeserver, for each board it stores, whether
that board's state event still exists and what lifecycle it declares. A board that
is gone or `deleted` gets `deleted_at` stamped by `sweepLifecycle`; `sweepRetention`
purges rows stamped longer ago than the window.

**Provisioning happens in Task 8**, where enabling boards invites the service
account (D6) — best-effort, so this task must behave correctly without it. A room
the service was never invited to, or was removed from, yields no conclusion rather
than a deletion, is **retried on every sweep** in case the invite lands later, and
is **named** in the health report so an operator can re-invite it.

Retry is the recovery path for the whole best-effort chain. Without it a failed
invite is permanent, and "bounded and recoverable" becomes "bounded" alone.

**Re-provisioning needs its own action.** `setupAction` returns `null` as soon as
`boardsEnabled(scopeId)` is true, so "re-run the board-enable action" is not
something an operator can do — the affordance disappears at exactly the moment
the room becomes enabled-but-unprovisioned. A recovery path documented but
unreachable leaves the service permanently unable to sweep that room.

**On the PORT, not only on the Matrix catalogue.** `BoardCatalog` exposes
`setupAction` and nothing else, so a method added to the concrete implementation is
unreachable by everything that consumes boards through board-kit — including the
shell that would render it. So `reprovisionAction` goes on `BoardCatalog` in
`@board-kit/contracts` (returning `null` for hosts with no such concept, as
`setupAction` already does for Nostr), `BoardList` renders it beside the setup
action when present, and the conformance suite covers both answers.

Task 8 therefore adds `reprovisionAction(scopeId)` beside `setupAction`,
returning an action when boards are enabled and the service account is **not** a
member, and `null` otherwise. It invites, and nothing else — enabling is already
done.

```ts
it("offers reprovisioning for an enabled room the service cannot see", async () => {
  boardsEnabled(ROOM);
  serviceNotAMember(ROOM);
  expect(await catalog.reprovisionAction(ROOM)).not.toBeNull();
});

it("offers nothing once the service is a member", async () => {
  // Otherwise the control never goes away, and an operator cannot tell a room
  // that needs attention from one that does not.
  boardsEnabled(ROOM);
  serviceJoined(ROOM);
  expect(await catalog.reprovisionAction(ROOM)).toBeNull();
});

it("offers nothing for a room where boards were never enabled", async () => {
  // That is `setupAction`'s job, and two controls claiming the same moment is
  // how one of them ends up doing nothing.
  expect(await catalog.reprovisionAction(ROOM)).toBeNull();
});
```

The README records that a room appearing in `inaccessibleRooms` is re-provisioned
through that action, and that its boards work normally meanwhile — only their
deletion sweep waits.

Chat pushes nothing. A browser cannot hold a credential trusted to destroy other
people's work, and a user-scoped answer cannot be trusted to describe a board's
existence: the ACL bridge makes 403 and 404 deliberately indistinguishable, so
"this user cannot see it" and "it is gone" arrive as the same answer.

- [ ] **Step 1: Write the failing test**

```ts
it("purges a deleted board's scene and rows", async () => {});

it("stamps deleted_at when the service sees the board is gone", async () => {
  const homeserver = serviceClientWhere({ "!r:example.org|b1": "missing" });
  await createLifecycle({ store, homeserver }).sweepLifecycle();

  // The SERVICE asked, from a room it can read — the only answer that
  // distinguishes "gone" from "not yours".
  expect(await store.deletedAt("!r:example.org|b1")).not.toBeNull();
});

it("draws NO conclusion when the service cannot read the room", async () => {
  const homeserver = serviceClientWhere({ "!r:example.org|b1": "forbidden" });
  const health = await createLifecycle({ store, homeserver }).sweepLifecycle();

  // The service being removed from a room must not delete every board in it.
  // A refusal says nothing about whether the board exists — that is the same
  // 403/404 indistinguishability the user-scoped path is barred for, and a
  // service token does not escape it by being a service token.
  expect(await store.deletedAt("!r:example.org|b1")).toBeNull();
  expect(health.inconclusive).toBe(1);
});

it("draws no conclusion when the homeserver is unreachable", async () => {
  // Same rule, and the more common case: an outage must not read as a mass
  // deletion of everything the service was holding.
});

it("retries a room that was inaccessible last time", async () => {
  const homeserver = serviceClientWhere({ "!r:example.org|b1": "forbidden" });
  const lifecycle = createLifecycle({ store, homeserver });
  await lifecycle.sweepLifecycle();

  // The invite that failed at enable time has since landed — which is the
  // whole recovery path for a best-effort invite. A sweep that gave up on a
  // room permanently would make that failure permanent too.
  homeserver.grantAccess("!r:example.org");
  const health = await lifecycle.sweepLifecycle();
  expect(health.inconclusive).toBe(0);
});

it("reports which rooms it cannot read", async () => {
  const homeserver = serviceClientWhere({ "!r:example.org|b1": "forbidden" });
  const health = await createLifecycle({ store, homeserver }).sweepLifecycle();

  // Named, not counted. An operator re-invites a room; a number tells them
  // something is wrong and nothing about where.
  expect(health.inaccessibleRooms).toEqual(["!r:example.org"]);
});

it("stamps deleted_at for a board whose lifecycle says deleted", async () => {});

it("leaves an archived board alone", async () => {
  // Archive is reversible. Purging it would make the one lifecycle transition
  // users are told is safe the one that destroys their work.
});

it("does NOT purge on an authorisation denial", async () => {
  // The bridge makes 403 and 404 indistinguishable BY DESIGN — probing which
  // one applies would reveal which rooms exist to anyone holding a string. So
  // a removed user's denial says nothing about whether the board exists, and
  // treating it as deletion would destroy a board that is live for everyone
  // else, triggered by the one person who just lost access to it.
  await lifecycle.onDenied("!r:example.org|b1");
  expect(await store.loadScene("!r:example.org|b1")).not.toEqual([]);
});

it("retains deleted data for the configured window, then sweeps it", async () => {
  // Deletion is not always intended, and a retention window is the only thing
  // standing between a misclick and unrecoverable loss.
});

it("records a purge in the audit log", async () => {});
```

- [ ] **Step 2: Migration**

```sql
ALTER TABLE jam_boards ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS jam_boards_deleted_at_idx ON jam_boards (deleted_at)
  WHERE deleted_at IS NOT NULL;
```

- [ ] **Step 3: Implement and document the limits**

Purge is driven by an explicit, **service-level** signal or a sweep — never by a
user-scoped denial. Retention window is configurable; the default is recorded in
the README beside its rationale.

The README and `docs/ROADMAP.md` state plainly:

> **Per-element Matrix redaction is not supported for jam scenes.** A redaction
> removes a Matrix event; a scene is rows in Postgres, and nothing in the Matrix
> model reaches them. Board deletion purges the whole scene, subject to the
> retention window. **Jam does not claim IL-4 readiness** until the retention
> policy and its audit behaviour are approved by the security officer.

- [ ] **Step 4: Commit and mutation-verify**

```bash
git add jam-sync README.md docs/ROADMAP.md
git commit -m "feat(jam-sync): service-triggered deletion, retention and its stated limits"
```

Make `onDenied` purge; confirm the denial case fails. Have `sweepLifecycle` treat
a forbidden answer as missing; confirm the no-conclusion case fails. Have it skip
rooms it found inaccessible before; confirm the retry case fails — that skip is
what would make a failed invite permanent. Have it stamp
archived boards; confirm the archive case fails. Have `sweepRetention` purge rows
with a null `deleted_at`; confirm the retention case fails — a sweep that ignores
the stamp deletes every live board it holds.

---

### Task 18: Product wiring, acceptance and deployment

**Files:**

- Modify: `src/` DM and channel composition
- Create: `e2e/specs/jam-boards.spec.ts`
- Modify: `docker-compose.yml`, `.github/workflows/`, `README.md`

**Interfaces:**

- Consumes: everything above plus `@board-kit/boards`.
- Produces: no exports; wires jam boards into the product.

- [ ] **Step 1: Verify the banner assertion against what actually renders**

Before writing the E2E spec, read `ClassificationBanner` and its tests. Stage 0
reworked it to speak **separately** about the board document and the room
discussion, driven by `discussionEncrypted`. Assert the text and role it renders
today; do not carry forward `getByRole("status")` containing
`/not end-to-end encrypted/i` without checking it.

- [ ] **Step 2: Write the failing E2E spec**

```ts
test("starts a jam from a DM and renders the canvas", async ({ page }) => {
  await page.getByRole("button", { name: /start a jam/i }).click();
  await expect(page.getByTestId("jam-canvas")).toBeVisible();
  // Banner assertion: exactly what Step 1 established.
});

test("lists boards in a channel and opens one", async ({ page }) => {});

test("finds a board by the text drawn on it", async ({ page }) => {});

test("a demoted user loses edit tools on a live board", async ({ page, admin }) => {
  // The whole capability chain, end to end: the homeserver demotes, the relay
  // re-grades within its interval, the engine reports it, the shell intersects.
  // Every link is unit-tested; this is the only place they are tested joined.
});
```

- [ ] **Step 3: Select the jam engine in the product**

This is where `Test engine — no jam editor is attached yet` stops appearing.

- [ ] **Step 4: Deployment**

`docker-compose.yml` gains `jam-sync` and its Postgres, at **one replica with a
recreate rollout** (D7), and **runs the migrations before the service accepts
connections**: `jam-sync` applies every file in `migrations/` in order at startup,
idempotently, and refuses to listen if any fails. Adding a service and a database
does not create tables, and the first store call against an empty schema is where
that shows up. A rolling deploy overlaps two instances by design, which
is the split-brain that decision excludes; clients reconnect across the gap, which
Task 11 specifies.

The compose file and the pipeline also carry the service account's credentials, and
the README records that a deployment creates that account before boards are enabled
anywhere.

Pipeline changes are **batched for a session where the run can be watched** — do not
push them blind.

- [ ] **Step 5: Full gate**

```bash
# A machine that has never built any of this. The standalone packages sit
# OUTSIDE the root workspace, so the root install does not touch them — a gate
# that skips these passes only where someone has already built them by hand.
rm -rf node_modules board-identity/{dist,node_modules} \
       acl-bridge/{dist,node_modules} jam-sync/{dist,node_modules}
npm install                               # postinstall builds board-identity
(cd acl-bridge && npm ci && npm run build)
(cd jam-sync && npm ci && npm run build && npm run migrate)
npm run typecheck && npm run lint && npx vitest run && npm run build
cd acl-bridge && npm test && cd ..
cd jam-sync && npm run typecheck && npm test && cd ..
cd src-tauri && cargo clippy --all-targets && cargo test --lib && cd ..
cd ../board-kit && npm run typecheck && npm run lint && npm test
```

- [ ] **Step 6: Commit**

```bash
git add src e2e docker-compose.yml .github README.md
git commit -m "feat(board): jam boards in the product"
```

Staged explicitly: this task modifies tracked files and creates an untracked
spec, and every task before it commits its own work — so a bare `commit` here
either omits the new spec or reports nothing to commit.

---

## Self-review

Checked against the spec and the ratified decisions:

- **Spec coverage.** §4.3 engine port (Tasks 4–6), §4.6 sync and persistence
  (6–10), §5 presence and comments (11–12), §6 export and mobile (13–15).
- **Decision coverage.** D1 Task 4; D2 Tasks 2, 8, 9, 10; D3 Tasks 1, 7, 8;
  D4 Task 11; D5 Tasks 6, 7; D6 Tasks 8, 17; D7 Tasks 7, 18; D8 Tasks 3, 9.
  Acknowledgements
  span 8, 9 and 10.
- **Type consistency.** `canWrite` is a method on the session and a field on the
  wire; `capabilities` is `Capability[]` on the wire and `CapabilitySet` in every
  contract; `boardId` always carries its room.
- **Clean-machine verification.** The gate starts from a removed `dist/` and
  `node_modules`, because every packaging failure in this plan is one that a
  working tree already carrying the artifacts cannot show.
- **Known gaps, deliberate.** Revocation is bounded by the polling interval, not
  immediate. Deletion is bounded by the sweep interval. Per-element redaction is
  unsupported. The relay is single-active, so it scales up rather than out until
  shared pub/sub, a shared applied-id record and cross-instance rosters exist. All three are stated in code and in the README rather than left to
  be discovered.
- **Protocol completeness.** Every client→relay frame has an answer: `update` is
  acked or rejected, a connection is granted or closed with a code. A frame with
  no answer is one the client cannot reason about, which is where the original
  "unacknowledged edits" hole came from. Acknowledging creates a second
  obligation — a lost ack means a replay — so ids are unique and replays are
  idempotent, or the fix for lost edits becomes duplicated ones.
- **Durability.** A write is persisted before it is broadcast and before it is
  acked, and persistence compares and swaps on a revision. Ordering alone is not
  enough: two relay instances have two processes, and the loser of a race would
  otherwise overwrite the winner with both writes reporting success.
- **Best-effort, end to end.** A failed invite does not block enabling boards, an
  unreadable room does not stop the relay serving the others, and every
  inaccessible room is retried and named. The halves have to agree: a
  non-blocking failure whose consequence is a refusal to start later is a
  delayed outage with a wider blast radius than the failure it avoided.
- **Credentials never travel in a URL, and are never account tokens.** A query
  string reaches proxy logs, browser history and every diagnostic that records a
  request target, none of which can revoke what they recorded — and a credential
  that works forever gives reconnect and revocation no boundary to hold. The
  relay takes a short-lived, single-board, single-use ticket over the subprotocol
  header, and answers with a fixed protocol rather than echoing it back.
- **A capability nobody can call is not a capability.** A recovery action added
  to a concrete adapter but not to the port is unreachable by the shell that
  would render it — the same shape as a snapshot id backed by no storage, or a
  ticket with no minter.
- **Storage nothing can read is not storage either.** A snapshot needed both a
  write path and a read path; the id was reachable long before the scene was.
- **An identifier is not storage.** A snapshot id that nothing persists passes
  every test that only checks an id came back, and fails the first time anyone
  tries to restore.
- **A denial is not a demotion.** A re-grade that returns `allowed: false` closes
  the socket; only a narrowed grant is reported and left open. Conflating them
  keeps delivering scene broadcasts to someone the homeserver has stopped
  recognising, which is the opposite of what bounded revocation is for.
- **Conclusions require authority.** Nothing marks a board deleted except an
  authoritative answer from a room the service can read. Forbidden, unreachable
  and not-joined are all "no conclusion" — the same 403/404 indistinguishability
  that bars the user-scoped path does not go away because the caller is a
  service.
