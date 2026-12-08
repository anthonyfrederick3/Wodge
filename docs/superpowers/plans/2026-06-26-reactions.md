# Reactions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add emoji reactions (add / remove / live display) to the web Matrix client, closing part of M2.

**Architecture:** A data-layer-owned hydrated-relation cache merges the message's server bundled `m.annotation` aggregation (cold-load counts) with locally-known reaction events (per-user identity, live/pending/redaction). `WebDataLayer.getTimeline` awaits full `/relations` hydration for reacted messages so `eventToDto` can aggregate synchronously; the SDK event bridge keeps the cache current and emits a new `timeline.reaction` event; the central router invalidates the timeline page; the UI renders toggle pills and an emoji picker behind a local `EmojiPicker` boundary (frimousse, self-hosted Emojibase data).

**Tech Stack:** TypeScript, React 19, matrix-js-sdk, TanStack Query, Vitest + React Testing Library, Tailwind 4, frimousse.

**Spec:** `docs/superpowers/specs/2026-06-26-reactions-design.md` (rev 5).

## Global Constraints

- Node ≥ 22; install in CI with `npm ci` (frozen lockfile).
- New dependency licenses must be MIT / Apache-2.0 / BSD-\* / ISC / MPL-2.0. `frimousse` is MIT.
- No native modules in the JS layer. No git/path deps.
- **No CDN fetches at runtime** (CSP `connect-src 'self' <homeserver> <sygnal>`). Emoji data is self-hosted same-origin.
- DTOs are defined once in `shared-types/`; no `matrix-js-sdk` types cross the data-layer boundary.
- House style: **invalidate-then-refetch**, never optimistic cache patching.
- Every gate green before a task is done: `npm run typecheck`, `npm run lint` (`--max-warnings=0`), `npm run format:check`, `npm run test`. New-code coverage ≥ 85%.
- The data layer is selected only in `src/data/select-data-layer.ts`; no other file branches on platform.
- `ReactionDTO` shape (from `shared-types/dtos/timeline.ts`): `{ emoji: string; count: number; userIds: string[]; reactedByMe: boolean }`. `count` is **distinct users**.
- `timeline.reaction` event (from `shared-types/events.ts`): `{ type: "timeline.reaction"; roomId: string; eventId: string; reaction: ReactionDTO }`.
- **ESLint runs `tseslint.configs.strictTypeChecked`** (`eslint.config.js`). `@typescript-eslint/no-explicit-any` and the `no-unsafe-*` family are **errors even in test files** (tests only relax `@typescript-eslint/no-non-null-assertion`). So: never write `any` or `as never`. Build a **typed** stub object literal and cast once with `as unknown as <SdkType>` (e.g. `as unknown as MatrixEvent`), exactly as the existing `stubRoom`/`makeStubClient` helpers in `src/data/web/sdk-event-bridge.test.ts` do. Where you reach a class's private field in a test, type the bridge precisely: `(layer as unknown as { client: MatrixClient | null }).client = client`. After each task, `npm run lint` must pass with zero warnings — fix typing there, mirroring the established stub pattern.
- **Reuse the existing bridge test helpers.** `src/data/web/sdk-event-bridge.test.ts` already defines `makeStubClient(rooms: Room[])` (records `on`/`off`, exposes `_emit`/`_listenerCount`, `getRoom`/`getRooms`) and `stubRoom(opts)` (exposes `_emit`). Do not invent new `makeClient`/`makeRoom` helpers — extend these (Task 7 adds `getUserId` to the client stub and `findEventById`/`getUnfilteredTimelineSet` to the room stub).
- **Vitest mocks under strict typing:** `vi.fn()` types `.mock.calls` loosely, which trips `no-unsafe-*`. Prefer asserting on values captured into a **typed array** (`const received: T[] = []; layer.subscribe(..., (e) => received.push(e))`) as the contract block does, or give the mock an explicit signature (`vi.fn<(roomId: string, type: string, content: RelatesTo) => Promise<{ event_id: string }>>()`). Files that don't end in `.test.ts` (`reaction-contract.ts`, `web-harness.ts`) are linted as **strict source** — no non-null assertions (`!`); use an `ensure()` helper or explicit guards.

---

## File Structure

| File                                                                       | Responsibility                                                                                                                         |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `src/data/in-memory-data-layer.ts` (modify)                                | Reference `addReaction`/`removeReaction`: empty-emoji `InvalidInput`; emit `timeline.reaction`.                                        |
| `src/data/web/adapters/reactions.ts` (new)                                 | `ReactionCache` (seed / hydrate / patch) + `aggregateReactions` (bundled + cache merge). The only place reaction relation logic lives. |
| `src/data/web/adapters/events.ts` (modify)                                 | `eventToDto` accepts a cache entry + `myUserId`; calls `aggregateReactions`.                                                           |
| `src/data/web/WebDataLayer.ts` (modify)                                    | Implement `addReaction`/`removeReaction`; `getTimeline` hydrates reacted events; own a `ReactionCache`.                                |
| `src/data/web/sdk-event-bridge.ts` (modify)                                | `reactionTargets` map; seed cache at attach; emit `timeline.reaction` on add/ack/failure/redaction; patch cache.                       |
| `src/lib/query.ts` (modify)                                                | Route `timeline.reaction` → invalidate the room timeline key.                                                                          |
| `src/hooks/timeline/useReactions.ts` (new)                                 | `useAddReaction` / `useRemoveReaction` mutations (static `["reaction"]` key).                                                          |
| `src/components/primitives/EmojiPicker.tsx` (new)                          | frimousse boundary, self-hosted `emojibaseUrl`.                                                                                        |
| `src/components/messages/ReactionPicker.tsx` (new)                         | Add-reaction popover (native Popover API; focus-return / Escape / outside-dismiss / placement).                                        |
| `src/components/messages/MessageBubble.tsx` (modify)                       | Reaction pills + toggle; controls gated on `status === "sent"`; per-pill pending disable.                                              |
| `src/data/__contract__/reaction-contract.ts` (new)                         | Reusable `describeReactionContract(makeHarness)`.                                                                                      |
| `src/data/__contract__/web-harness.ts` (new)                               | Fake `matrix-js-sdk` client builder; reaction-scoped Web harness.                                                                      |
| `src/data/__contract__/contract.test.ts` (modify)                          | Run `describeReactionContract` for InMemory + Web; full suite unchanged.                                                               |
| `public/emojibase/en/data.json`, `public/emojibase/en/messages.json` (new) | Self-hosted English Emojibase dataset.                                                                                                 |
| `docs/implementation-inventory.md` (modify)                                | Correct `useReactions` location; note `EmojiPicker`/`ReactionPicker`.                                                                  |

---

## Task 1: InMemory reference reactions (validation + emit)

The shared mock must reject empty emoji and emit `timeline.reaction`, so the contract block and every hook/component test that uses the mock sees the same cache-refresh behavior the Web layer produces.

**Files:**

- Modify: `src/data/in-memory-data-layer.ts` (`addReaction` ~381, `removeReaction` ~407)
- Test: `src/data/in-memory-data-layer.test.ts` (create if absent)

**Interfaces:**

- Consumes: `DataLayerError.of`, `this.emit`, `this.requireSession`, `this.timelines` (Map<roomId, EventDTO[]>).
- Produces: `addReaction(eventId, emoji)` / `removeReaction(eventId, emoji)` now emit `{ type: "timeline.reaction", roomId, eventId, reaction }` and throw `InvalidInput` on empty emoji.

- [ ] **Step 1: Write the failing tests**

Append to `src/data/in-memory-data-layer.test.ts` (create the file with this content if it does not exist):

```ts
import { describe, it, expect, vi } from "vitest";
import { InMemoryDataLayer } from "./in-memory-data-layer";
import type { EventDTO } from "../../shared-types/dtos/timeline";

const SESSION = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function msg(id: string): EventDTO {
  return {
    id,
    roomId: "!r:agency.gov",
    senderId: "@bob:agency.gov",
    senderDisplayName: "Bob",
    ts: 1000,
    content: { kind: "text", plain: "hi", html: "hi" },
    reactions: [],
    status: "sent",
  };
}

describe("InMemoryDataLayer reactions", () => {
  function layerWithMessage() {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({ timelines: { "!r:agency.gov": [msg("$evt1")] } });
    return layer;
  }

  it("rejects empty emoji with InvalidInput", async () => {
    const layer = layerWithMessage();
    await expect(layer.addReaction("$evt1", "")).rejects.toMatchObject({ code: "InvalidInput" });
  });

  it("emits timeline.reaction with the aggregated DTO on add", async () => {
    const layer = layerWithMessage();
    const handler = vi.fn();
    layer.subscribe("timeline.reaction", handler);
    await layer.addReaction("$evt1", "👍");
    expect(handler).toHaveBeenCalledWith({
      type: "timeline.reaction",
      roomId: "!r:agency.gov",
      eventId: "$evt1",
      reaction: { emoji: "👍", count: 1, userIds: ["@alice:agency.gov"], reactedByMe: true },
    });
  });

  it("emits timeline.reaction with count 0 when the last reaction is removed", async () => {
    const layer = layerWithMessage();
    await layer.addReaction("$evt1", "👍");
    const handler = vi.fn();
    layer.subscribe("timeline.reaction", handler);
    await layer.removeReaction("$evt1", "👍");
    expect(handler).toHaveBeenCalledWith({
      type: "timeline.reaction",
      roomId: "!r:agency.gov",
      eventId: "$evt1",
      reaction: { emoji: "👍", count: 0, userIds: [], reactedByMe: false },
    });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/data/in-memory-data-layer.test.ts`
Expected: FAIL — empty emoji currently resolves (no `InvalidInput`), and no `timeline.reaction` is emitted.

- [ ] **Step 3: Implement the emit + validation**

In `src/data/in-memory-data-layer.ts`, replace the body of `addReaction`:

```ts
  async addReaction(eventId: string, emoji: string): Promise<void> {
    const session = this.requireSession();
    if (!emoji) throw DataLayerError.of("InvalidInput", "emoji is required");
    for (const [roomId, events] of this.timelines) {
      const target = events.find((e) => e.id === eventId);
      if (target) {
        const existing = target.reactions.find((r) => r.emoji === emoji);
        if (existing) {
          if (!existing.reactedByMe) {
            existing.userIds.push(session.userId);
            existing.count += 1;
            existing.reactedByMe = true;
          }
        } else {
          target.reactions.push({
            emoji,
            count: 1,
            userIds: [session.userId],
            reactedByMe: true,
          });
        }
        const dto = target.reactions.find((r) => r.emoji === emoji) ?? {
          emoji,
          count: 0,
          userIds: [],
          reactedByMe: false,
        };
        this.emit({ type: "timeline.reaction", roomId, eventId, reaction: { ...dto } });
        return;
      }
    }
    throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`);
  }
```

And replace the body of `removeReaction`:

```ts
  async removeReaction(eventId: string, emoji: string): Promise<void> {
    const session = this.requireSession();
    if (!emoji) throw DataLayerError.of("InvalidInput", "emoji is required");
    for (const [roomId, events] of this.timelines) {
      const target = events.find((e) => e.id === eventId);
      if (target) {
        const idx = target.reactions.findIndex((r) => r.emoji === emoji);
        if (idx >= 0) {
          const r = target.reactions[idx];
          r.userIds = r.userIds.filter((u) => u !== session.userId);
          r.count = Math.max(0, r.count - 1);
          r.reactedByMe = false;
          if (r.count === 0) target.reactions.splice(idx, 1);
        }
        this.emit({
          type: "timeline.reaction",
          roomId,
          eventId,
          reaction: target.reactions.find((r) => r.emoji === emoji) ?? {
            emoji,
            count: 0,
            userIds: [],
            reactedByMe: false,
          },
        });
        return;
      }
    }
    throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`);
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/data/in-memory-data-layer.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/data/in-memory-data-layer.ts src/data/in-memory-data-layer.test.ts
git commit -m "feat(data): InMemory reactions emit timeline.reaction + validate emoji"
```

---

## Task 2: Reaction aggregation core (`aggregateReactions`)

The pure merge of bundled server counts with locally-known reaction events. No SDK calls — operates on plain inputs so it is fully unit-testable.

**Files:**

- Create: `src/data/web/adapters/reactions.ts`
- Test: `src/data/web/adapters/reactions.test.ts`

**Interfaces:**

- Produces:
  - `type CachedReaction = { reactionId: string; sender: string; key: string; pending: boolean }`
  - `type BundledAnnotation = { key: string; count: number }`
  - `aggregateReactions(bundled: BundledAnnotation[], cached: CachedReaction[], coveredKeys: Set<string>, myUserId: string | null): ReactionDTO[]`
  - `coveredKeys` = emoji keys for which the cache is authoritative (entry complete, or has live children for that key). For keys in `coveredKeys`, cache wins; otherwise the bundled count is used.

- [ ] **Step 1: Write the failing tests**

Create `src/data/web/adapters/reactions.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { aggregateReactions, type CachedReaction } from "./reactions";

const me = "@alice:agency.gov";
const r = (reactionId: string, sender: string, key: string, pending = false): CachedReaction => ({
  reactionId,
  sender,
  key,
  pending,
});

describe("aggregateReactions", () => {
  it("returns bundled counts when no children are loaded (cold load)", () => {
    const out = aggregateReactions([{ key: "👍", count: 3 }], [], new Set(), me);
    expect(out).toEqual([{ emoji: "👍", count: 3, userIds: [], reactedByMe: false }]);
  });

  it("cache wins for covered keys (reflects redaction/removal vs stale bundled)", () => {
    // Bundled snapshot said 3, but locally only one child survives for a covered key.
    const out = aggregateReactions(
      [{ key: "👍", count: 3 }],
      [r("$x", "@bob:agency.gov", "👍")],
      new Set(["👍"]),
      me,
    );
    expect(out).toEqual([
      { emoji: "👍", count: 1, userIds: ["@bob:agency.gov"], reactedByMe: false },
    ]);
  });

  it("counts distinct users and sets reactedByMe", () => {
    const out = aggregateReactions(
      [],
      [r("$a", me, "❤️"), r("$b", "@bob:agency.gov", "❤️"), r("$c", me, "❤️")],
      new Set(["❤️"]),
      me,
    );
    expect(out).toEqual([
      { emoji: "❤️", count: 2, userIds: [me, "@bob:agency.gov"], reactedByMe: true },
    ]);
  });

  it("includes pending echoes", () => {
    const out = aggregateReactions([], [r("$p", me, "🎉", true)], new Set(["🎉"]), me);
    expect(out).toEqual([{ emoji: "🎉", count: 1, userIds: [me], reactedByMe: true }]);
  });

  it("drops keys whose count is zero", () => {
    const out = aggregateReactions([], [], new Set(["👍"]), me);
    expect(out).toEqual([]);
  });

  it("sorts by count descending then first-seen", () => {
    const out = aggregateReactions(
      [],
      [r("$1", "@b:x", "👍"), r("$2", "@c:x", "❤️"), r("$3", "@d:x", "❤️")],
      new Set(["👍", "❤️"]),
      me,
    );
    expect(out.map((x) => x.emoji)).toEqual(["❤️", "👍"]);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/data/web/adapters/reactions.test.ts`
Expected: FAIL — `./reactions` has no `aggregateReactions` export.

- [ ] **Step 3: Implement `aggregateReactions`**

Create `src/data/web/adapters/reactions.ts` (the `ReactionCache` class is added in Task 3; this step is the pure merge only):

```ts
import type { ReactionDTO } from "../../../../shared-types/dtos/timeline";

/** A single reaction event known to the cache. */
export interface CachedReaction {
  reactionId: string;
  sender: string;
  key: string;
  /** SENDING/QUEUED local echo — counted, but not yet server-acked. */
  pending: boolean;
}

/** A `{ key, count }` entry from a message's bundled `m.annotation` aggregation. */
export interface BundledAnnotation {
  key: string;
  count: number;
}

/**
 * Merge server bundled counts with locally-known reaction events.
 *
 * For keys in `coveredKeys` the cache is authoritative (entry complete, or has
 * live children for that key) so the local distinct-user count wins — this is
 * what makes redaction and failed echoes exact rather than max()-ing a stale
 * bundled snapshot. Keys only in the bundled chunk keep their bundled count
 * with empty user info until hydration covers them.
 */
export function aggregateReactions(
  bundled: BundledAnnotation[],
  cached: CachedReaction[],
  coveredKeys: Set<string>,
  myUserId: string | null,
): ReactionDTO[] {
  const order: string[] = [];
  const byKey = new Map<string, { count: number; userIds: string[]; reactedByMe: boolean }>();

  const ensure = (key: string) => {
    let entry = byKey.get(key);
    if (!entry) {
      entry = { count: 0, userIds: [], reactedByMe: false };
      byKey.set(key, entry);
      order.push(key);
    }
    return entry;
  };

  // 1. Seed from bundled server counts.
  for (const { key, count } of bundled) ensure(key).count = count;

  // 2. Overlay local children grouped by key (distinct users).
  const usersByKey = new Map<string, string[]>();
  for (const c of cached) {
    const users = usersByKey.get(c.key) ?? [];
    if (!users.includes(c.sender)) users.push(c.sender);
    usersByKey.set(c.key, users);
  }

  // 3. For covered keys, the cache wins.
  for (const key of coveredKeys) {
    const users = usersByKey.get(key) ?? [];
    const entry = ensure(key);
    entry.count = users.length;
    entry.userIds = users;
    entry.reactedByMe = myUserId !== null && users.includes(myUserId);
  }

  // 4. Emit count>0, sorted by count desc then first-seen.
  return order
    .map((key) => ({ emoji: key, ...byKey.get(key)! }))
    .filter((dto) => dto.count > 0)
    .sort((a, b) => b.count - a.count || order.indexOf(a.emoji) - order.indexOf(b.emoji));
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/data/web/adapters/reactions.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/data/web/adapters/reactions.ts src/data/web/adapters/reactions.test.ts
git commit -m "feat(data/web): aggregateReactions merge (bundled + local cache)"
```

---

## Task 3: ReactionCache (seed / hydrate / patch)

The data-layer-owned cache of reaction events keyed by target message id. Reads the SDK only through narrow, mockable shapes so it is unit-testable without a real client.

**Files:**

- Modify: `src/data/web/adapters/reactions.ts`
- Test: `src/data/web/adapters/reaction-cache.test.ts`

**Interfaces:**

- Consumes: `CachedReaction` (Task 2).
- Produces a `ReactionCache` class:
  - `entry(eventId): { reactions: CachedReaction[]; complete: boolean; coveredKeys: Set<string> }` — `coveredKeys` is all keys present plus, when `complete`, an authoritative empty set marker (covered = complete OR key has a child).
  - `seedReaction(targetId, reaction: CachedReaction): void` — adds/updates as part of an incomplete entry.
  - `markComplete(targetId): void`.
  - `removeReaction(reactionId): { targetId: string } | null` — removes by reaction id; returns its target.
  - `rekey(oldReactionId, newReactionId): void`.
  - `setPending(reactionId, pending): void`.
  - Static `reactionFromSdk(e: { id: string; sender: string; key: string; pending: boolean })` is **not** needed — callers build `CachedReaction` directly.
- For aggregation, `coveredKeys` returned by `entry()` already encodes the rule: if `complete`, every key the message could have is covered (so a key with zero children resolves to count 0); otherwise only keys with at least one cached child are covered.

- [ ] **Step 1: Write the failing tests**

Create `src/data/web/adapters/reaction-cache.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { ReactionCache } from "./reactions";

describe("ReactionCache", () => {
  it("seeds reactions as an incomplete entry and covers their keys", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "$r1", sender: "@b:x", key: "👍", pending: false });
    const e = cache.entry("$t");
    expect(e.complete).toBe(false);
    expect(e.reactions).toHaveLength(1);
    expect(e.coveredKeys.has("👍")).toBe(true);
  });

  it("markComplete makes a missing key covered (count resolves to 0)", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "$r1", sender: "@b:x", key: "👍", pending: false });
    cache.markComplete("$t");
    const e = cache.entry("$t");
    expect(e.complete).toBe(true);
    // A complete entry covers any key for aggregation purposes.
    expect(e.coveredKeys.has("anything")).toBe(true);
  });

  it("removeReaction deletes by id and returns its target", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "$r1", sender: "@b:x", key: "👍", pending: false });
    expect(cache.removeReaction("$r1")).toEqual({ targetId: "$t" });
    expect(cache.entry("$t").reactions).toHaveLength(0);
  });

  it("rekey moves a reaction from local id to canonical id", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "~local", sender: "@a:x", key: "🎉", pending: true });
    cache.rekey("~local", "$canon");
    expect(cache.removeReaction("$canon")).toEqual({ targetId: "$t" });
  });

  it("setPending flips a reaction's pending flag", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$t", { reactionId: "$r1", sender: "@a:x", key: "🎉", pending: true });
    cache.setPending("$r1", false);
    expect(cache.entry("$t").reactions[0].pending).toBe(false);
  });

  it("returns an empty entry for unknown targets", () => {
    const cache = new ReactionCache();
    const e = cache.entry("$nope");
    expect(e).toEqual({ reactions: [], complete: false, coveredKeys: expect.any(Set) });
    expect(e.coveredKeys.size).toBe(0);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/data/web/adapters/reaction-cache.test.ts`
Expected: FAIL — no `ReactionCache` export.

- [ ] **Step 3: Implement `ReactionCache`**

Append to `src/data/web/adapters/reactions.ts`:

```ts
interface CacheEntry {
  reactions: Map<string, CachedReaction>; // reactionId → reaction
  complete: boolean;
}

/**
 * A complete entry covers every key (a missing key resolves to count 0); an
 * incomplete entry covers only keys with at least one cached child. This Set
 * subclass answers `has()` accordingly so `aggregateReactions` needs no special
 * casing.
 */
class CoveredKeys extends Set<string> {
  constructor(
    keys: Iterable<string>,
    private readonly complete: boolean,
  ) {
    super(keys);
  }
  override has(key: string): boolean {
    return this.complete || super.has(key);
  }
}

export interface ReactionCacheEntry {
  reactions: CachedReaction[];
  complete: boolean;
  coveredKeys: Set<string>;
}

/** Reaction events keyed by target message id. Owned by WebDataLayer. */
export class ReactionCache {
  private entries = new Map<string, CacheEntry>();
  private targetByReaction = new Map<string, string>();

  private ensure(targetId: string): CacheEntry {
    let entry = this.entries.get(targetId);
    if (!entry) {
      entry = { reactions: new Map(), complete: false };
      this.entries.set(targetId, entry);
    }
    return entry;
  }

  entry(targetId: string): ReactionCacheEntry {
    const entry = this.entries.get(targetId);
    if (!entry) {
      return { reactions: [], complete: false, coveredKeys: new CoveredKeys([], false) };
    }
    const reactions = [...entry.reactions.values()];
    return {
      reactions,
      complete: entry.complete,
      coveredKeys: new CoveredKeys(
        reactions.map((r) => r.key),
        entry.complete,
      ),
    };
  }

  seedReaction(targetId: string, reaction: CachedReaction): void {
    this.ensure(targetId).reactions.set(reaction.reactionId, reaction);
    this.targetByReaction.set(reaction.reactionId, targetId);
  }

  markComplete(targetId: string): void {
    this.ensure(targetId).complete = true;
  }

  removeReaction(reactionId: string): { targetId: string } | null {
    const targetId = this.targetByReaction.get(reactionId);
    if (targetId === undefined) return null;
    this.entries.get(targetId)?.reactions.delete(reactionId);
    this.targetByReaction.delete(reactionId);
    return { targetId };
  }

  rekey(oldReactionId: string, newReactionId: string): void {
    const targetId = this.targetByReaction.get(oldReactionId);
    if (targetId === undefined) return;
    const entry = this.entries.get(targetId);
    const reaction = entry?.reactions.get(oldReactionId);
    if (!entry || !reaction) return;
    entry.reactions.delete(oldReactionId);
    entry.reactions.set(newReactionId, { ...reaction, reactionId: newReactionId });
    this.targetByReaction.delete(oldReactionId);
    this.targetByReaction.set(newReactionId, targetId);
  }

  setPending(reactionId: string, pending: boolean): void {
    const targetId = this.targetByReaction.get(reactionId);
    const reaction =
      targetId !== undefined && this.entries.get(targetId)?.reactions.get(reactionId);
    if (reaction) reaction.pending = pending;
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/data/web/adapters/reaction-cache.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/data/web/adapters/reactions.ts src/data/web/adapters/reaction-cache.test.ts
git commit -m "feat(data/web): ReactionCache (seed/hydrate/patch by target id)"
```

---

## Task 4: SDK relation extraction helpers

Bridge the matrix-js-sdk `MatrixEvent`/`Room` surfaces to the cache's plain shapes, in one place, so the cache and `eventToDto` never touch SDK types directly.

**Files:**

- Modify: `src/data/web/adapters/reactions.ts`
- Test: `src/data/web/adapters/reaction-sdk.test.ts`

**Interfaces:**

- Produces:
  - `bundledAnnotations(event): BundledAnnotation[]` — reads `event.getServerAggregatedRelation("m.annotation")?.chunk`, keeps `type === "m.reaction"` entries.
  - `reactionFromEvent(event): { targetId: string; reaction: CachedReaction } | null` — reads `event.getRelation()` (`rel_type === "m.annotation"`), maps `EventStatus` to `pending`, returns `null` for non-reaction or `NOT_SENT`/`CANCELLED`/redacted events.
  - `loadedReactionsForRoom(room): Array<{ targetId: string; reaction: CachedReaction }>` — scans `room.getUnfilteredTimelineSet().getLiveTimeline().getEvents()` for `m.reaction` events and maps each via `reactionFromEvent`.

These accept the minimal structural types the helpers use (declared inline), not the full SDK types, so tests pass plain objects.

- [ ] **Step 1: Write the failing tests**

Create `src/data/web/adapters/reaction-sdk.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { EventStatus } from "matrix-js-sdk";
import { bundledAnnotations, reactionFromEvent } from "./reactions";

function fakeReaction(opts: {
  id: string;
  sender: string;
  targetId: string;
  key: string;
  status?: EventStatus | null;
  redacted?: boolean;
}) {
  return {
    getType: () => "m.reaction",
    getId: () => opts.id,
    getSender: () => opts.sender,
    isRedacted: () => opts.redacted ?? false,
    status: opts.status ?? null,
    getRelation: () => ({ rel_type: "m.annotation", event_id: opts.targetId, key: opts.key }),
  };
}

describe("bundledAnnotations", () => {
  it("reads m.reaction chunk entries", () => {
    const event = {
      getServerAggregatedRelation: () => ({
        chunk: [
          { type: "m.reaction", key: "👍", count: 2 },
          { type: "m.reaction", key: "❤️", count: 1 },
        ],
      }),
    };
    expect(bundledAnnotations(event)).toEqual([
      { key: "👍", count: 2 },
      { key: "❤️", count: 1 },
    ]);
  });

  it("returns [] when there is no aggregation", () => {
    expect(bundledAnnotations({ getServerAggregatedRelation: () => undefined })).toEqual([]);
  });
});

describe("reactionFromEvent", () => {
  it("maps a sent reaction", () => {
    const out = reactionFromEvent(
      fakeReaction({ id: "$r", sender: "@a:x", targetId: "$t", key: "👍" }),
    );
    expect(out).toEqual({
      targetId: "$t",
      reaction: { reactionId: "$r", sender: "@a:x", key: "👍", pending: false },
    });
  });

  it("marks SENDING as pending", () => {
    const out = reactionFromEvent(
      fakeReaction({
        id: "$r",
        sender: "@a:x",
        targetId: "$t",
        key: "👍",
        status: EventStatus.SENDING,
      }),
    );
    expect(out?.reaction.pending).toBe(true);
  });

  it("returns null for failed echoes", () => {
    expect(
      reactionFromEvent(
        fakeReaction({
          id: "$r",
          sender: "@a:x",
          targetId: "$t",
          key: "👍",
          status: EventStatus.NOT_SENT,
        }),
      ),
    ).toBeNull();
  });

  it("returns null for redacted reactions", () => {
    expect(
      reactionFromEvent(
        fakeReaction({ id: "$r", sender: "@a:x", targetId: "$t", key: "👍", redacted: true }),
      ),
    ).toBeNull();
  });

  it("returns null for non-reaction events", () => {
    expect(
      reactionFromEvent({
        getType: () => "m.room.message",
        getId: () => "$m",
        getSender: () => "@a:x",
        isRedacted: () => false,
        status: null,
        getRelation: () => null,
      }),
    ).toBeNull();
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/data/web/adapters/reaction-sdk.test.ts`
Expected: FAIL — helpers not exported.

- [ ] **Step 3: Implement the SDK helpers**

Append to `src/data/web/adapters/reactions.ts`:

```ts
import { EventStatus } from "matrix-js-sdk";

// Minimal structural views of the SDK objects these helpers touch, so the
// cache layer never imports concrete matrix-js-sdk event types.
interface AnnotatableEvent {
  getServerAggregatedRelation: (
    relType: string,
  ) => { chunk?: Array<{ type?: string; key?: string; count?: number }> } | undefined;
}
interface ReactionEventView {
  getType: () => string;
  getId: () => string | undefined;
  getSender: () => string | undefined;
  isRedacted: () => boolean;
  status: EventStatus | null;
  getRelation: () => { rel_type?: string; event_id?: string; key?: string } | null;
}
interface RoomView {
  getUnfilteredTimelineSet: () => {
    getLiveTimeline: () => { getEvents: () => ReactionEventView[] };
  };
}

export function bundledAnnotations(event: AnnotatableEvent): BundledAnnotation[] {
  const chunk = event.getServerAggregatedRelation("m.annotation")?.chunk ?? [];
  const out: BundledAnnotation[] = [];
  for (const item of chunk) {
    if (
      item.type === "m.reaction" &&
      typeof item.key === "string" &&
      typeof item.count === "number"
    ) {
      out.push({ key: item.key, count: item.count });
    }
  }
  return out;
}

export function reactionFromEvent(
  event: ReactionEventView,
): { targetId: string; reaction: CachedReaction } | null {
  if (event.getType() !== "m.reaction") return null;
  if (event.isRedacted()) return null;
  if (event.status === EventStatus.NOT_SENT || event.status === EventStatus.CANCELLED) return null;
  const relation = event.getRelation();
  const id = event.getId();
  const sender = event.getSender();
  if (!relation || relation.rel_type !== "m.annotation") return null;
  if (!relation.event_id || typeof relation.key !== "string" || !id || !sender) return null;
  const pending =
    event.status === EventStatus.SENDING ||
    event.status === EventStatus.QUEUED ||
    event.status === EventStatus.ENCRYPTING;
  return {
    targetId: relation.event_id,
    reaction: { reactionId: id, sender, key: relation.key, pending },
  };
}

export function loadedReactionsForRoom(
  room: RoomView,
): Array<{ targetId: string; reaction: CachedReaction }> {
  const out: Array<{ targetId: string; reaction: CachedReaction }> = [];
  for (const event of room.getUnfilteredTimelineSet().getLiveTimeline().getEvents()) {
    const mapped = reactionFromEvent(event);
    if (mapped) out.push(mapped);
  }
  return out;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/data/web/adapters/reaction-sdk.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/data/web/adapters/reactions.ts src/data/web/adapters/reaction-sdk.test.ts
git commit -m "feat(data/web): SDK→cache reaction extraction helpers"
```

---

## Task 5: `eventToDto` populates reactions from the cache

`eventToDto` becomes cache-aware: it merges the message's bundled annotations with the cache entry, synchronously.

**Files:**

- Modify: `src/data/web/adapters/events.ts`
- Test: `src/data/web/adapters/events.test.ts` (existing — add cases)

**Interfaces:**

- New signature: `eventToDto(event, room, reactions?: ReactionCache, myUserId?: string | null): EventDTO | null`. When `reactions` is omitted (existing callers not yet updated), reactions resolve to `[]` (today's behavior) so the change is incremental.
- Consumes: `aggregateReactions`, `bundledAnnotations`, `ReactionCache.entry` (Tasks 2–4).

- [ ] **Step 1: Write the failing test**

Add to `src/data/web/adapters/events.test.ts`:

```ts
import type { MatrixEvent, Room } from "matrix-js-sdk";
import { ReactionCache } from "./reactions";

// Hand-built fakes cast once via `as unknown as <Type>` (strictTypeChecked
// forbids `any`/`as never`). The existing events.test.ts message-event tests
// already follow this pattern — reuse their fake builder if present.
describe("eventToDto reactions", () => {
  function messageEvent(id: string): MatrixEvent {
    return {
      getId: () => id,
      getSender: () => "@bob:agency.gov",
      getRoomId: () => "!r:agency.gov",
      getType: () => "m.room.message",
      isRedacted: () => false,
      getTs: () => 1000,
      getTxnId: () => undefined,
      status: null,
      getContent: () => ({ msgtype: "m.text", body: "hi" }),
      getUnsigned: () => ({}),
      getServerAggregatedRelation: () => ({ chunk: [{ type: "m.reaction", key: "👍", count: 2 }] }),
    } as unknown as MatrixEvent;
  }
  const room = {
    getMember: () => ({ name: "Bob" }),
    client: { getUserId: () => "@alice:agency.gov" },
  } as unknown as Room;

  it("uses bundled counts when the cache has no children", () => {
    const cache = new ReactionCache();
    const dto = eventToDto(messageEvent("$m"), room, cache, "@alice:agency.gov");
    expect(dto?.reactions).toEqual([{ emoji: "👍", count: 2, userIds: [], reactedByMe: false }]);
  });

  it("cache children override bundled and set reactedByMe", () => {
    const cache = new ReactionCache();
    cache.seedReaction("$m", {
      reactionId: "$x",
      sender: "@alice:agency.gov",
      key: "👍",
      pending: false,
    });
    const dto = eventToDto(messageEvent("$m"), room, cache, "@alice:agency.gov");
    expect(dto?.reactions).toEqual([
      { emoji: "👍", count: 1, userIds: ["@alice:agency.gov"], reactedByMe: true },
    ]);
  });

  it("defaults to [] when no cache is provided", () => {
    const dto = eventToDto(messageEvent("$m"), room);
    expect(dto?.reactions).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/data/web/adapters/events.test.ts`
Expected: FAIL — `eventToDto` ignores the cache argument and returns `reactions: []`.

- [ ] **Step 3: Implement the integration**

In `src/data/web/adapters/events.ts`:

1. Add imports at the top:

```ts
import { aggregateReactions, bundledAnnotations, type ReactionCache } from "./reactions";
```

2. Change the signature and the `reactions` field. Replace the `export function eventToDto(event: MatrixEvent, room: Room): EventDTO | null {` line with:

```ts
export function eventToDto(
  event: MatrixEvent,
  room: Room,
  reactions?: ReactionCache,
  myUserId?: string | null,
): EventDTO | null {
```

3. Replace `reactions: [],` in the returned object with:

```ts
    reactions: reactions
      ? aggregateReactions(
          bundledAnnotations(event),
          reactions.entry(id).reactions,
          reactions.entry(id).coveredKeys,
          myUserId ?? null,
        )
      : [],
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/data/web/adapters/events.test.ts`
Expected: PASS (existing cases plus the 3 new ones).

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/data/web/adapters/events.ts src/data/web/adapters/events.test.ts
git commit -m "feat(data/web): eventToDto aggregates reactions from the cache"
```

---

## Task 6: WebDataLayer `addReaction` / `removeReaction` + hydration in `getTimeline`

Wire the cache into `WebDataLayer`, implement the two mutations, and hydrate reacted messages in `getTimeline`.

**Files:**

- Modify: `src/data/web/WebDataLayer.ts`
- Test: `src/data/web/WebDataLayer.reactions.test.ts`

**Interfaces:**

- Consumes: `ReactionCache`, `bundledAnnotations`, `loadedReactionsForRoom` (Tasks 3–4); `eventToDto(event, room, cache, myUserId)` (Task 5).
- Produces on `WebDataLayer`: a private `reactionCache: ReactionCache` (constructed in the ctor, exposed to the bridge in Task 7); working `addReaction`/`removeReaction`; `getTimeline` that awaits `client.relations(...)` pagination for events with bundled annotations and passes the cache to `eventToDto`.
- SDK methods used: `client.getRooms()`, `room.findEventById(id)`, `client.sendEvent(roomId, "m.reaction", content)`, `client.redactEvent(roomId, reactionId)`, `client.relations(roomId, eventId, "m.annotation", "m.reaction", { from })` → `{ events, nextBatch }`, `client.getUserId()`.

- [ ] **Step 1: Write the failing tests**

Create `src/data/web/WebDataLayer.reactions.test.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import type { SessionDTO } from "../../../shared-types/dtos/auth";
import { WebDataLayer } from "./WebDataLayer";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

// Build a WebDataLayer with an injected fake client already "logged in".
// `client` is a hand-built partial; we cast once via `as unknown as MatrixClient`
// (strictTypeChecked forbids `any`).
function loggedInLayer(client: object) {
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = SESSION;
  return layer;
}

function fakeRoomWithEvent(eventId: string) {
  return {
    roomId: "!r:agency.gov",
    findEventById: (id: string) => (id === eventId ? { getId: () => eventId } : null),
  };
}

describe("WebDataLayer.addReaction", () => {
  it("rejects empty emoji with InvalidInput", async () => {
    const layer = loggedInLayer({ getRooms: () => [], getUserId: () => SESSION.userId });
    await expect(layer.addReaction("$e", "")).rejects.toMatchObject({ code: "InvalidInput" });
  });

  it("rejects an unknown event with NotFound", async () => {
    const layer = loggedInLayer({
      getRooms: () => [fakeRoomWithEvent("$other")],
      getUserId: () => SESSION.userId,
    });
    await expect(layer.addReaction("$missing", "👍")).rejects.toMatchObject({ code: "NotFound" });
  });

  it("sends an m.reaction with the annotation relation", async () => {
    const sendEvent = vi.fn().mockResolvedValue({ event_id: "$r" });
    const layer = loggedInLayer({
      getRooms: () => [fakeRoomWithEvent("$e")],
      getUserId: () => SESSION.userId,
      sendEvent,
    });
    await layer.addReaction("$e", "👍");
    expect(sendEvent).toHaveBeenCalledWith("!r:agency.gov", "m.reaction", {
      "m.relates_to": { rel_type: "m.annotation", event_id: "$e", key: "👍" },
    });
  });
});

describe("WebDataLayer.removeReaction", () => {
  it("redacts every matching self reaction", async () => {
    const redactEvent = vi.fn().mockResolvedValue({});
    const reactionView = (id: string, sender: string) => ({
      getId: () => id,
      getSender: () => sender,
      isRedacted: () => false,
      getRelation: () => ({ key: "👍" }),
    });
    const relations = vi.fn().mockResolvedValue({
      events: [
        reactionView("$r1", "@alice:agency.gov"),
        reactionView("$r2", "@alice:agency.gov"),
        reactionView("$r3", "@bob:agency.gov"),
      ],
      nextBatch: null,
    });
    const layer = loggedInLayer({
      getRooms: () => [fakeRoomWithEvent("$e")],
      getUserId: () => "@alice:agency.gov",
      redactEvent,
      relations,
    });
    await layer.removeReaction("$e", "👍");
    expect(redactEvent.mock.calls.map((c) => c[1] as string)).toEqual(["$r1", "$r2"]);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/data/web/WebDataLayer.reactions.test.ts`
Expected: FAIL — `addReaction`/`removeReaction` currently throw `Unsupported`.

- [ ] **Step 3: Implement the cache + mutations + hydration**

In `src/data/web/WebDataLayer.ts`:

1. Add imports (and add `Room` to the existing `matrix-js-sdk` type import at the top of the file):

```ts
import { ReactionCache, bundledAnnotations, reactionFromEvent } from "./adapters/reactions";
```

2. Add a field (near `detachSdkListeners`):

```ts
  /** Reaction relations keyed by target event id. Shared with the SDK bridge. */
  readonly reactionCache = new ReactionCache();
```

3. Add a private helper to resolve the room holding an event (place near other privates, e.g. before `subscribe`):

```ts
  private roomForEvent(eventId: string): { room: Room; roomId: string } {
    const client = this.client;
    if (!client) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    for (const room of client.getRooms()) {
      if (room.findEventById(eventId)) return { room, roomId: room.roomId };
    }
    throw DataLayerError.of("NotFound", `Unknown event: ${eventId}`, { context: { eventId } });
  }
```

4. Replace the `addReaction` stub:

```ts
  async addReaction(eventId: string, emoji: string): Promise<void> {
    if (!emoji) throw DataLayerError.of("InvalidInput", "emoji is required");
    const client = this.client;
    if (!client) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const { roomId } = this.roomForEvent(eventId);
    await client.sendEvent(roomId, "m.reaction", {
      "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key: emoji },
    });
  }
```

5. Replace the `removeReaction` stub:

```ts
  async removeReaction(eventId: string, emoji: string): Promise<void> {
    if (!emoji) throw DataLayerError.of("InvalidInput", "emoji is required");
    const client = this.client;
    if (!client) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const myUserId = client.getUserId();
    const { roomId } = this.roomForEvent(eventId);
    let from: string | undefined;
    const mine: string[] = [];
    do {
      const page = await client.relations(roomId, eventId, "m.annotation", "m.reaction", { from });
      for (const r of page.events) {
        if (
          r.getSender() === myUserId &&
          !r.isRedacted() &&
          r.getRelation()?.key === emoji &&
          r.getId()
        ) {
          mine.push(r.getId()!);
        }
      }
      from = page.nextBatch ?? undefined;
    } while (from);
    for (const id of mine) await client.redactEvent(roomId, id);
  }
```

6. In `getTimeline`, hydrate reacted events before mapping. Replace the block that builds `allEvents` (currently `.map((e) => eventToDto(e, room))`) with:

```ts
const rawEvents = room.getLiveTimeline().getEvents();
const myUserId = client.getUserId();
for (const e of rawEvents) {
  if (bundledAnnotations(e).length === 0) continue;
  const targetId = e.getId();
  if (!targetId || this.reactionCache.entry(targetId).complete) continue;
  let from: string | undefined;
  do {
    const page = await client.relations(room.roomId, targetId, "m.annotation", "m.reaction", {
      from,
    });
    for (const r of page.events) {
      const mapped = reactionFromEvent(r);
      if (mapped) this.reactionCache.seedReaction(mapped.targetId, mapped.reaction);
    }
    from = page.nextBatch ?? undefined;
  } while (from);
  this.reactionCache.markComplete(targetId);
}
const allEvents = rawEvents
  .map((e) => eventToDto(e, room, this.reactionCache, myUserId))
  .filter((dto): dto is NonNullable<typeof dto> => dto !== null)
  .sort((a, b) => a.ts - b.ts);
```

(Remove the old `const allEvents = room.getLiveTimeline()...` chain it replaces.)

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/data/web/WebDataLayer.reactions.test.ts`
Then the full web suite: `npx vitest run src/data/web`
Expected: PASS, including the existing `getTimeline` tests.

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/data/web/WebDataLayer.ts src/data/web/WebDataLayer.reactions.test.ts
git commit -m "feat(data/web): implement add/removeReaction + getTimeline hydration"
```

---

## Task 7: SDK bridge emits `timeline.reaction` + keeps the cache current

The bridge seeds the cache at attach, tracks reaction targets, patches the cache on live events, and emits `timeline.reaction` for add / ack / failure / redaction.

**Files:**

- Modify: `src/data/web/sdk-event-bridge.ts`
- Modify: `src/data/web/WebDataLayer.ts` (pass `reactionCache` to `wireSdkEvents`)
- Test: `src/data/web/sdk-event-bridge.test.ts` (existing — add a `describe` block)

**Interfaces:**

- New `wireSdkEvents(client, emit, reactionCache)` — third arg added. Consumes `ReactionCache`, `reactionFromEvent`, `loadedReactionsForRoom`, `bundledAnnotations`, `aggregateReactions` from `./adapters/reactions`.
- Emits `{ type: "timeline.reaction", roomId, eventId: targetId, reaction }` where `reaction` is the re-aggregated DTO for the affected `(targetId, key)` (or `{ emoji: key, count: 0, userIds: [], reactedByMe: false }` when the key is gone).

- [ ] **Step 1a: Extend the shared test helpers (so existing tests survive attach-seeding)**

The attach loop (Step 3) calls `loadedReactionsForRoom(room)` for every `client.getRooms()` and `emitReaction` calls `client.getUserId()`. The current `stubRoom`/`makeStubClient` in `src/data/web/sdk-event-bridge.test.ts` lack those surfaces, so add empty defaults:

- In `stubRoom`'s returned object, add:
  ```ts
    findEventById: () => null,
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({ getEvents: () => [] }) }),
  ```
- In `makeStubClient`'s returned `stub` object, add:

  ```ts
    getUserId: () => "@alice:agency.gov",
  ```

- [ ] **Step 1b: Write the failing tests**

Add to `src/data/web/sdk-event-bridge.test.ts`, reusing its `makeStubClient`/`stubRoom` helpers and the `_emit` mechanism (cast hand-built SDK objects with `as unknown as <Type>`, never `any`):

```ts
import { ReactionCache } from "./adapters/reactions";
import { EventStatus, type MatrixEvent } from "matrix-js-sdk";

describe("wireSdkEvents reactions", () => {
  function reactionEvent(id: string, key: string, status: EventStatus | null = null): MatrixEvent {
    return {
      getType: () => "m.reaction",
      getId: () => id,
      getSender: () => "@alice:agency.gov",
      isRedacted: () => false,
      status,
      getRelation: () => ({ rel_type: "m.annotation", event_id: "$target", key }),
    } as unknown as MatrixEvent;
  }

  it("emits timeline.reaction when an m.reaction arrives on the timeline", () => {
    const room = stubRoom({ roomId: "!r:server" });
    const client = makeStubClient([room]);
    const events: DataLayerEvent[] = [];
    wireSdkEvents(
      client,
      (e) => {
        events.push(e);
      },
      new ReactionCache(),
    );
    client._emit(RoomEvent.Timeline, reactionEvent("$r", "👍"), room, undefined, false);
    expect(events).toContainEqual({
      type: "timeline.reaction",
      roomId: "!r:server",
      eventId: "$target",
      reaction: { emoji: "👍", count: 1, userIds: ["@alice:agency.gov"], reactedByMe: true },
    });
  });

  it("emits timeline.reaction with count 0 when a reaction is redacted", () => {
    const room = stubRoom({ roomId: "!r:server" });
    const client = makeStubClient([room]);
    const cache = new ReactionCache();
    cache.seedReaction("$target", {
      reactionId: "$r",
      sender: "@alice:agency.gov",
      key: "👍",
      pending: false,
    });
    const events: DataLayerEvent[] = [];
    wireSdkEvents(
      client,
      (e) => {
        events.push(e);
      },
      cache,
    );
    const redaction = { event: { redacts: "$r" } } as unknown as MatrixEvent;
    client._emit(RoomEvent.Redaction, redaction, room);
    expect(events).toContainEqual({
      type: "timeline.reaction",
      roomId: "!r:server",
      eventId: "$target",
      reaction: { emoji: "👍", count: 0, userIds: [], reactedByMe: false },
    });
  });
});
```

> Note: the redaction test seeds the cache with the reaction directly, but the bridge resolves the redaction target via its `reactionTargets` map, which is populated either at attach (from loaded reactions) or when the add was seen live. For this isolated test the target map is empty, so the redaction can't resolve — instead, fire the add first (`client._emit(RoomEvent.Timeline, reactionEvent("$r", "👍"), room, undefined, false)`) so `reactionTargets` learns `$r → $target`, then emit the redaction. Update the test to do the add-then-redact sequence; assert the **last** emitted event is the count-0 reaction.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/data/web/sdk-event-bridge.test.ts`
Expected: FAIL — `wireSdkEvents` takes two args and emits no `timeline.reaction`.

- [ ] **Step 3: Implement the bridge changes**

In `src/data/web/sdk-event-bridge.ts`:

1. Extend imports:

```ts
import {
  ReactionCache,
  aggregateReactions,
  bundledAnnotations,
  loadedReactionsForRoom,
  reactionFromEvent,
} from "./adapters/reactions";
```

2. Change the signature to add the cache as an **optional** third arg with a default, so the ~10 existing 2-arg `wireSdkEvents(client, emit)` calls in `sdk-event-bridge.test.ts` keep compiling: `export function wireSdkEvents(client: MatrixClient, emit: Emit, reactionCache: ReactionCache = new ReactionCache()): () => void {`.

3. After the `cleanups` array is created, seed the cache and a target map:

```ts
// Seed the cache from already-loaded reactions so a message with a loaded
// reaction but no bundled count still renders its pill.
const reactionTargets = new Map<string, { targetId: string; key: string }>();
for (const room of client.getRooms()) {
  for (const { targetId, reaction } of loadedReactionsForRoom(room)) {
    reactionCache.seedReaction(targetId, reaction);
    reactionTargets.set(reaction.reactionId, { targetId, key: reaction.key });
  }
}

const emitReaction = (room: Room, targetId: string, key: string): void => {
  const target = room.findEventById(targetId);
  const bundled = target ? bundledAnnotations(target) : [];
  const entry = reactionCache.entry(targetId);
  const agg = aggregateReactions(bundled, entry.reactions, entry.coveredKeys, client.getUserId());
  const reaction = agg.find((r) => r.emoji === key) ?? {
    emoji: key,
    count: 0,
    userIds: [],
    reactedByMe: false,
  };
  emit({ type: "timeline.reaction", roomId: room.roomId, eventId: targetId, reaction });
};
```

4. In the existing `onTimeline` handler, before the `eventToDto` message path, handle reactions:

```ts
const mappedReaction = reactionFromEvent(event);
if (event.getType() === "m.reaction") {
  if (mappedReaction) {
    reactionCache.seedReaction(mappedReaction.targetId, mappedReaction.reaction);
    reactionTargets.set(mappedReaction.reaction.reactionId, {
      targetId: mappedReaction.targetId,
      key: mappedReaction.reaction.key,
    });
    emitReaction(room, mappedReaction.targetId, mappedReaction.reaction.key);
  }
  return; // reactions never become message DTOs
}
```

5. In the existing `onLocalEchoUpdated` handler, after `emitRoomUpdated(room)`, handle reaction echoes (the handler receives `oldEventId` as its third arg — add it to the signature `(event: MatrixEvent, room: Room, oldEventId?: string)`):

```ts
if (event.getType() === "m.reaction") {
  const newId = event.getId();
  if (oldEventId && newId && oldEventId !== newId) reactionCache.rekey(oldEventId, newId);
  const mapped = reactionFromEvent(event);
  const target =
    mapped?.targetId ??
    (newId ? reactionTargets.get(newId)?.targetId : undefined) ??
    (oldEventId ? reactionTargets.get(oldEventId)?.targetId : undefined);
  const key = mapped?.reaction.key ?? (newId ? reactionTargets.get(newId)?.key : undefined);
  if (mapped) reactionCache.seedReaction(mapped.targetId, mapped.reaction);
  else if (newId) reactionCache.removeReaction(newId); // failed/cancelled echo
  if (target && key) emitReaction(room, target, key);
  return;
}
```

6. Add a `RoomEvent.Redaction` listener (register alongside the others):

```ts
const onRedaction = (redaction: MatrixEvent, room: Room): void => {
  const redactedId = (redaction.event as { redacts?: string }).redacts;
  if (!redactedId) return;
  const target = reactionTargets.get(redactedId);
  if (!target) return;
  reactionCache.removeReaction(redactedId);
  reactionTargets.delete(redactedId);
  emitReaction(room, target.targetId, target.key);
};
client.on(RoomEvent.Redaction, onRedaction);
cleanups.push(() => {
  client.off(RoomEvent.Redaction, onRedaction);
});
```

7. In the returned detach function, clear the target map: add `reactionTargets.clear();` next to the existing cleanup.

8. In `src/data/web/WebDataLayer.ts`, update the `wireSdkEvents` call site to pass the cache: `this.detachSdkListeners = wireSdkEvents(client, (e) => this.emit(e), this.reactionCache);` (match the existing emit-closure form already in the file).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/data/web/sdk-event-bridge.test.ts`
Then: `npx vitest run src/data/web`
Expected: PASS.

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/data/web/sdk-event-bridge.ts src/data/web/sdk-event-bridge.test.ts src/data/web/WebDataLayer.ts
git commit -m "feat(data/web): bridge emits timeline.reaction; cache seed/track/patch"
```

---

## Task 8: Central router routes `timeline.reaction`

**Files:**

- Modify: `src/lib/query.ts`
- Test: `src/lib/query.test.ts` (existing — add a case)

**Interfaces:**

- Consumes: `dataLayer.subscribe("timeline.reaction", …)`, `QUERY_KEYS.timeline(roomId)`, `queryClient.invalidateQueries`.

- [ ] **Step 1: Write the failing test**

Add to `src/lib/query.test.ts` (mirror the existing `timeline.event` test in that file):

```ts
it("invalidates the room timeline on timeline.reaction", () => {
  const queryClient = createQueryClient();
  const spy = vi.spyOn(queryClient, "invalidateQueries");
  const layer = new InMemoryDataLayer({ session: SESSION });
  const detach = installDataLayerEventHandlers(layer, queryClient);
  layer.simulate({
    type: "timeline.reaction",
    roomId: "!r:agency.gov",
    eventId: "$e",
    reaction: { emoji: "👍", count: 1, userIds: [SESSION.userId], reactedByMe: true },
  });
  expect(spy).toHaveBeenCalledWith({ queryKey: ["timeline", "!r:agency.gov"] });
  detach();
});
```

(Reuse the file's existing `SESSION`/imports; add `vi` to the import if absent.)

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/lib/query.test.ts`
Expected: FAIL — no handler for `timeline.reaction`.

- [ ] **Step 3: Implement the route**

In `src/lib/query.ts`, after the `timeline.event` subscription block, add:

```ts
// Reactions drive the same timeline page invalidation as messages —
// getTimeline re-aggregates current reaction state on refetch.
unsubs.push(
  dataLayer.subscribe("timeline.reaction", (event) => {
    logger?.debug(
      {
        event: "timeline.reaction",
        roomId: event.roomId,
        eventId: event.eventId,
        module: "lib/query",
      },
      "Timeline reaction",
    );
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.timeline(event.roomId) });
  }),
);
```

Also extend the `QUERY_KEYS.timeline` doc comment to mention reactions.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/lib/query.test.ts`
Expected: PASS.

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/lib/query.ts src/lib/query.test.ts
git commit -m "feat(query): route timeline.reaction to timeline invalidation"
```

---

## Task 9: `useReactions` hooks

**Files:**

- Create: `src/hooks/timeline/useReactions.ts`
- Test: `src/hooks/timeline/useReactions.test.tsx`

**Interfaces:**

- Produces: `useAddReaction()` and `useRemoveReaction()` — each returns a TanStack `useMutation` over `{ eventId: string; emoji: string }`, with `mutationKey: ["reaction"]`.
- Consumes: `useDataLayer()` from `src/data/data-layer-context`.

- [ ] **Step 1: Write the failing test**

Create `src/hooks/timeline/useReactions.test.tsx`:

```tsx
import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query";
import { DataLayerContext } from "../../data/data-layer-context";
import { useAddReaction, useRemoveReaction } from "./useReactions";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "../../../shared-types/data-layer";

function wrapper(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <DataLayerContext.Provider value={layer as MatrixDataLayer}>
        {children}
      </DataLayerContext.Provider>
    </QueryClientProvider>
  );
}

describe("useReactions", () => {
  it("useAddReaction calls dataLayer.addReaction", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAddReaction(), { wrapper: wrapper({ addReaction }) });
    result.current.mutate({ eventId: "$e", emoji: "👍" });
    await waitFor(() => expect(addReaction).toHaveBeenCalledWith("$e", "👍"));
  });

  it("useRemoveReaction calls dataLayer.removeReaction", async () => {
    const removeReaction = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useRemoveReaction(), {
      wrapper: wrapper({ removeReaction }),
    });
    result.current.mutate({ eventId: "$e", emoji: "👍" });
    await waitFor(() => expect(removeReaction).toHaveBeenCalledWith("$e", "👍"));
  });
});
```

> If `src/data/data-layer-context` does not export `DataLayerContext`, use the same provider/test-util the existing hook tests use (e.g. `renderWithProviders` from `src/test-utils/`). Check `src/hooks/timeline/useSendMessage` tests (if present) or `src/hooks/rooms/*.test.ts` for the established pattern and mirror it.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/hooks/timeline/useReactions.test.tsx`
Expected: FAIL — `./useReactions` does not exist.

- [ ] **Step 3: Implement the hooks**

Create `src/hooks/timeline/useReactions.ts`:

```ts
import { useMutation } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

interface ReactionVars {
  eventId: string;
  emoji: string;
}

/**
 * Add an emoji reaction. No optimistic cache patch — the SDK bridge emits
 * `timeline.reaction` and the central router invalidates the timeline page
 * (house style, matching `useSendMessage`). A static `["reaction"]` mutation
 * key lets the bubble find an in-flight reaction via a variables predicate.
 */
export function useAddReaction() {
  const dataLayer = useDataLayer();
  return useMutation<void, Error, ReactionVars>({
    mutationKey: ["reaction"],
    mutationFn: ({ eventId, emoji }) => dataLayer.addReaction(eventId, emoji),
  });
}

/** Remove an emoji reaction. See `useAddReaction` for the no-optimistic note. */
export function useRemoveReaction() {
  const dataLayer = useDataLayer();
  return useMutation<void, Error, ReactionVars>({
    mutationKey: ["reaction"],
    mutationFn: ({ eventId, emoji }) => dataLayer.removeReaction(eventId, emoji),
  });
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/hooks/timeline/useReactions.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/hooks/timeline/useReactions.ts src/hooks/timeline/useReactions.test.tsx
git commit -m "feat(hooks): useAddReaction / useRemoveReaction"
```

---

## Task 10: Self-hosted Emojibase data + `frimousse` dependency + `EmojiPicker`

**Files:**

- Modify: `package.json` (add `frimousse`, dev `emojibase-data`); lockfile
- Create: `public/emojibase/en/data.json`, `public/emojibase/en/messages.json`
- Create: `src/components/primitives/EmojiPicker.tsx`
- Test: `src/components/primitives/EmojiPicker.test.tsx`

**Interfaces:**

- Produces: `EmojiPicker({ onSelect, autoFocus? }: { onSelect: (emoji: string) => void; autoFocus?: boolean })`.

- [ ] **Step 1: Add dependencies and copy the dataset**

```bash
npm install frimousse
npm install --save-dev emojibase-data
mkdir -p public/emojibase/en
cp node_modules/emojibase-data/en/data.json public/emojibase/en/data.json
cp node_modules/emojibase-data/en/messages.json public/emojibase/en/messages.json
```

Verify the files exist and are non-empty:

```bash
ls -l public/emojibase/en/data.json public/emojibase/en/messages.json
```

Expected: both files present, each > 100 KB.

- [ ] **Step 2: Write the failing test**

Create `src/components/primitives/EmojiPicker.test.tsx`:

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { EmojiPicker } from "./EmojiPicker";

// Mock frimousse so tests don't load the emoji dataset. Typed props (no `any`).
vi.mock("frimousse", () => ({
  EmojiPicker: {
    Root: ({
      children,
      onEmojiSelect,
    }: {
      children?: ReactNode;
      onEmojiSelect: (e: { emoji: string }) => void;
    }) => (
      <div>
        <button onClick={() => onEmojiSelect({ emoji: "👍" })}>pick-thumbs-up</button>
        {children}
      </div>
    ),
    Search: () => <input aria-label="Search emojis" />,
    Viewport: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    List: () => <div />,
    Loading: () => <span>Loading…</span>,
    Empty: () => <span>No emoji</span>,
  },
}));

describe("EmojiPicker", () => {
  it("calls onSelect with the chosen emoji", async () => {
    const onSelect = vi.fn();
    render(<EmojiPicker onSelect={onSelect} />);
    await userEvent.click(screen.getByText("pick-thumbs-up"));
    expect(onSelect).toHaveBeenCalledWith("👍");
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `npx vitest run src/components/primitives/EmojiPicker.test.tsx`
Expected: FAIL — `./EmojiPicker` does not exist.

- [ ] **Step 4: Implement `EmojiPicker`**

Create `src/components/primitives/EmojiPicker.tsx`:

```tsx
import { EmojiPicker as Frimousse } from "frimousse";

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  autoFocus?: boolean;
}

/**
 * The single boundary around the `frimousse` emoji picker. Styled with our
 * Tailwind tokens. Emoji data is fetched from same-origin self-hosted files
 * (`/emojibase/...`) so nothing hits a CDN under our CSP. This boundary is the
 * future extension point for custom emoji / stickers and a composer emoji
 * button.
 */
export function EmojiPicker({ onSelect, autoFocus = true }: EmojiPickerProps) {
  return (
    <Frimousse.Root
      emojibaseUrl="/emojibase"
      onEmojiSelect={(e) => {
        onSelect(e.emoji);
      }}
      className="flex h-80 w-72 flex-col rounded-lg border border-border bg-surface"
    >
      <Frimousse.Search
        autoFocus={autoFocus}
        className="m-2 rounded-md border border-border bg-bg px-3 py-2 text-sm focus:border-primary focus:outline-none"
        placeholder="Search emojis"
      />
      <Frimousse.Viewport className="relative flex-1 overflow-y-auto">
        <Frimousse.Loading className="p-3 text-sm text-fg-muted">Loading…</Frimousse.Loading>
        <Frimousse.Empty className="p-3 text-sm text-fg-muted">No emoji found.</Frimousse.Empty>
        <Frimousse.List className="select-none pb-2" />
      </Frimousse.Viewport>
    </Frimousse.Root>
  );
}
```

> If the installed `frimousse` API differs (component names / `onEmojiSelect` prop / `emojibaseUrl`), check `node_modules/frimousse` types or <https://frimousse.liveblocks.io/> and adapt this file only — the mock in the test pins the `onSelect` contract, which must not change.

- [ ] **Step 5: Run the test to verify it passes**

Run: `npx vitest run src/components/primitives/EmojiPicker.test.tsx`
Expected: PASS.

- [ ] **Step 6: Confirm the dataset isn't a runtime CDN dependency**

Confirm `EmojiPicker.tsx` contains `emojibaseUrl="/emojibase"` and the only emoji-data files are under `public/emojibase/`:

```bash
grep -n "emojibaseUrl" src/components/primitives/EmojiPicker.tsx
```

Expected: one match, `/emojibase`.

- [ ] **Step 7: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check && npm run build
git add package.json package-lock.json public/emojibase src/components/primitives/EmojiPicker.tsx src/components/primitives/EmojiPicker.test.tsx
git commit -m "feat(ui): EmojiPicker boundary (frimousse + self-hosted emojibase)"
```

(`npm run build` confirms the dataset is bundled/served and the import resolves.)

---

## Task 11: `ReactionPicker` popover

**Files:**

- Create: `src/components/messages/ReactionPicker.tsx`
- Test: `src/components/messages/ReactionPicker.test.tsx`

**Interfaces:**

- Produces: `ReactionPicker({ onSelect }: { onSelect: (emoji: string) => void })` — a trigger button that opens `EmojiPicker` in a native popover and forwards `onSelect`, closing on select.
- Consumes: `EmojiPicker` (Task 10).

- [ ] **Step 1: Write the failing test**

Create `src/components/messages/ReactionPicker.test.tsx`:

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReactionPicker } from "./ReactionPicker";

vi.mock("../primitives/EmojiPicker", () => ({
  EmojiPicker: ({ onSelect }: { onSelect: (e: string) => void }) => (
    <button onClick={() => onSelect("🎉")}>pick</button>
  ),
}));

describe("ReactionPicker", () => {
  it("opens the picker and forwards the selected emoji", async () => {
    const onSelect = vi.fn();
    render(<ReactionPicker onSelect={onSelect} />);
    await userEvent.click(screen.getByRole("button", { name: /add reaction/i }));
    await userEvent.click(screen.getByText("pick"));
    expect(onSelect).toHaveBeenCalledWith("🎉");
  });

  it("returns focus to the trigger after selecting", async () => {
    render(<ReactionPicker onSelect={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: /add reaction/i });
    await userEvent.click(trigger);
    await userEvent.click(screen.getByText("pick"));
    expect(trigger).toHaveFocus();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/components/messages/ReactionPicker.test.tsx`
Expected: FAIL — `./ReactionPicker` does not exist.

- [ ] **Step 3: Implement `ReactionPicker`**

Create `src/components/messages/ReactionPicker.tsx`:

```tsx
import { useId, useRef, useState } from "react";
import { EmojiPicker } from "../primitives/EmojiPicker";

interface ReactionPickerProps {
  onSelect: (emoji: string) => void;
}

/**
 * "Add reaction" trigger that opens the EmojiPicker in a native popover.
 * Native Popover API gives top-layer rendering, light-dismiss, and Escape;
 * this component adds focus-return on close. Positioning uses CSS anchor
 * positioning where supported, clamped to the viewport.
 */
export function ReactionPicker({ onSelect }: ReactionPickerProps) {
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  function close() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        // @ts-expect-error popovertarget is valid HTML, not yet in React's types
        popovertarget={popoverId}
        aria-label="Add reaction"
        className="rounded-full px-2 py-0.5 text-sm text-fg-muted hover:bg-surface-muted"
        onClick={() => {
          setOpen(true);
        }}
      >
        🙂+
      </button>
      <div
        id={popoverId}
        // @ts-expect-error popover is valid HTML, not yet in React's types
        popover="auto"
        className="m-0 rounded-lg border border-border bg-surface p-0 shadow-lg [position-area:top]"
        onToggle={(e) => {
          // Keep React state and focus in sync with native light-dismiss/Escape.
          if ((e as unknown as { newState: string }).newState === "closed" && open) close();
        }}
      >
        {open && (
          <EmojiPicker
            onSelect={(emoji) => {
              onSelect(emoji);
              close();
            }}
          />
        )}
      </div>
    </>
  );
}
```

> The native popover's `popovertarget`/`popover` attributes and the `toggle` event are standard but not yet in React's prop types, hence the `@ts-expect-error` lines. If lint/types reject them, an alternative is `useEffect` + `ref.showPopover()/hidePopover()`. If native popover behavior can't satisfy focus-return / Escape / outside-dismiss / placement on the CI jsdom + target browsers, swap this file for `@radix-ui/react-popover` (documented fallback in the spec §7) — the test contract (open → select → forward + focus-return) stays the same.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/components/messages/ReactionPicker.test.tsx`
Expected: PASS (2 tests). If jsdom lacks Popover API support and the focus-return test is flaky, implement close()/focus via the `ref` approach above (still no behavior change).

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/components/messages/ReactionPicker.tsx src/components/messages/ReactionPicker.test.tsx
git commit -m "feat(ui): ReactionPicker popover over EmojiPicker"
```

---

## Task 12: MessageBubble reaction pills + toggle + gating

**Files:**

- Modify: `src/components/messages/MessageBubble.tsx`
- Test: `src/components/messages/MessageBubble.test.tsx` (existing or new — add cases)

**Interfaces:**

- Consumes: `useAddReaction`/`useRemoveReaction` (Task 9), `useIsMutating` from `@tanstack/react-query`, `ReactionPicker` (Task 11), `EventDTO.reactions`.
- Behavior: pills render `emoji + count` with `aria-pressed = reactedByMe`; click toggles (add/remove by `reactedByMe`); the add affordance + pill interactions render only when `event.status === "sent"`; a pill is disabled while `useIsMutating({ mutationKey: ["reaction"], predicate })` matches its `(eventId, emoji)`.

- [ ] **Step 1: Write the failing tests**

Create/extend `src/components/messages/MessageBubble.test.tsx`:

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query";
import { DataLayerContext } from "../../data/data-layer-context";
import { MessageBubble } from "./MessageBubble";
import type { EventDTO } from "../../../shared-types/dtos/timeline";
import type { MatrixDataLayer } from "../../../shared-types/data-layer";

function event(overrides: Partial<EventDTO> = {}): EventDTO {
  return {
    id: "$e",
    roomId: "!r:agency.gov",
    senderId: "@bob:agency.gov",
    senderDisplayName: "Bob",
    ts: 1000,
    content: { kind: "text", plain: "hi", html: "hi" },
    reactions: [],
    status: "sent",
    ...overrides,
  };
}

function renderBubble(ev: EventDTO, layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <DataLayerContext.Provider value={layer as MatrixDataLayer}>
        <ul>
          <MessageBubble event={ev} ownUserId="@alice:agency.gov" />
        </ul>
      </DataLayerContext.Provider>
    </QueryClientProvider>,
  );
}

describe("MessageBubble reactions", () => {
  it("renders a pill with emoji and count, aria-pressed by reactedByMe", () => {
    renderBubble(
      event({
        reactions: [{ emoji: "👍", count: 2, userIds: ["@alice:agency.gov"], reactedByMe: true }],
      }),
      {},
    );
    const pill = screen.getByRole("button", { name: /👍/ });
    expect(pill).toHaveAttribute("aria-pressed", "true");
    expect(pill).toHaveTextContent("2");
  });

  it("clicking an un-reacted pill calls addReaction", async () => {
    const addReaction = vi.fn().mockResolvedValue(undefined);
    renderBubble(
      event({
        reactions: [{ emoji: "👍", count: 1, userIds: ["@bob:agency.gov"], reactedByMe: false }],
      }),
      { addReaction },
    );
    await userEvent.click(screen.getByRole("button", { name: /👍/ }));
    expect(addReaction).toHaveBeenCalledWith("$e", "👍");
  });

  it("clicking a reacted pill calls removeReaction", async () => {
    const removeReaction = vi.fn().mockResolvedValue(undefined);
    renderBubble(
      event({
        reactions: [{ emoji: "👍", count: 1, userIds: ["@alice:agency.gov"], reactedByMe: true }],
      }),
      { removeReaction },
    );
    await userEvent.click(screen.getByRole("button", { name: /👍/ }));
    expect(removeReaction).toHaveBeenCalledWith("$e", "👍");
  });

  it("hides reaction controls on a pending (non-canonical) message", () => {
    renderBubble(event({ status: "pending", id: "local:txn1", txnId: "txn1" }), {});
    expect(screen.queryByRole("button", { name: /add reaction/i })).toBeNull();
  });
});
```

> `MessageBubble`'s current prop is `isOwn?: boolean` (see `RoomView`). This task changes the prop to `ownUserId: string | null` so the bubble can compute `isOwn` and pass the viewer to reaction logic. Update the `RoomView` call site accordingly in Step 3.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/components/messages/MessageBubble.test.tsx`
Expected: FAIL — no pills, no `add reaction` control, prop mismatch.

- [ ] **Step 3: Implement the bubble changes**

Rewrite `src/components/messages/MessageBubble.tsx` to add reactions while preserving the existing content rendering:

```tsx
import { useIsMutating } from "@tanstack/react-query";
import type { EventDTO, ReactionDTO } from "../../../shared-types/dtos/timeline";
import { useAddReaction, useRemoveReaction } from "../../hooks/timeline/useReactions";
import { ReactionPicker } from "./ReactionPicker";

/**
 * Render one timeline event as a chat bubble, with emoji reactions.
 *
 * Reaction controls are inert on non-canonical messages (`status !== "sent"`):
 * a pending echo's id is `local:<txnId>`, not a usable Matrix event id. Each
 * pill is disabled while its own add/remove mutation is in flight, found via a
 * variables predicate over the shared `["reaction"]` mutation key.
 */
export function MessageBubble({ event, ownUserId }: { event: EventDTO; ownUserId: string | null }) {
  const isOwn = event.senderId === ownUserId;
  const canReact = event.status === "sent";
  const add = useAddReaction();
  const remove = useRemoveReaction();

  function toggle(reaction: ReactionDTO) {
    if (reaction.reactedByMe) remove.mutate({ eventId: event.id, emoji: reaction.emoji });
    else add.mutate({ eventId: event.id, emoji: reaction.emoji });
  }

  return (
    <li className={`flex flex-col gap-1 px-4 py-2 ${isOwn ? "items-end" : "items-start"}`}>
      <div className="flex items-baseline gap-2 text-xs text-fg-muted">
        {!isOwn && <span className="font-medium text-fg">{event.senderDisplayName}</span>}
        <time dateTime={new Date(event.ts).toISOString()}>{formatTime(event.ts)}</time>
      </div>
      <div
        className={`max-w-[80%] rounded-2xl px-3 py-2 ${
          isOwn ? "bg-primary text-primary-fg" : "bg-surface-muted text-fg"
        }`}
      >
        <Content event={event} />
      </div>
      {(event.reactions.length > 0 || canReact) && (
        <div className="flex flex-wrap items-center gap-1">
          {event.reactions.map((reaction) => (
            <ReactionPill
              key={reaction.emoji}
              eventId={event.id}
              reaction={reaction}
              disabled={!canReact}
              onToggle={() => {
                toggle(reaction);
              }}
            />
          ))}
          {canReact && (
            <ReactionPicker
              onSelect={(emoji) => {
                add.mutate({ eventId: event.id, emoji });
              }}
            />
          )}
        </div>
      )}
    </li>
  );
}

function ReactionPill({
  eventId,
  reaction,
  disabled,
  onToggle,
}: {
  eventId: string;
  reaction: ReactionDTO;
  disabled: boolean;
  onToggle: () => void;
}) {
  const pending = useIsMutating({
    mutationKey: ["reaction"],
    predicate: (m) => {
      const v = m.state.variables as { eventId?: string; emoji?: string } | undefined;
      return v?.eventId === eventId && v?.emoji === reaction.emoji;
    },
  });
  return (
    <button
      type="button"
      aria-pressed={reaction.reactedByMe}
      disabled={disabled || pending > 0}
      onClick={onToggle}
      className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs disabled:opacity-50 ${
        reaction.reactedByMe ? "border-primary bg-primary/10 text-primary" : "border-border text-fg"
      }`}
    >
      <span>{reaction.emoji}</span>
      <span>{reaction.count}</span>
    </button>
  );
}

function Content({ event }: { event: EventDTO }) {
  switch (event.content.kind) {
    case "text":
      return <p className="whitespace-pre-wrap text-sm">{event.content.plain}</p>;
    case "redacted":
      return (
        <p className="text-sm italic opacity-70">
          {event.content.reason ? `Message deleted (${event.content.reason})` : "Message deleted"}
        </p>
      );
    case "image":
    case "file":
    case "unknown":
      return (
        <p className="text-sm italic opacity-70">
          [unsupported message type:{" "}
          {event.content.kind === "unknown" ? event.content.raw : event.content.kind}]
        </p>
      );
  }
}

function formatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
```

Update the call site in `src/components/rooms/RoomView.tsx`: replace
`<MessageBubble key={event.id} event={event} isOwn={event.senderId === ownUserId} />`
with `<MessageBubble key={event.id} event={event} ownUserId={ownUserId} />`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/components/messages/MessageBubble.test.tsx`
Then: `npx vitest run src/components/rooms`
Expected: PASS (RoomView still renders; bubble reaction cases green).

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/components/messages/MessageBubble.tsx src/components/messages/MessageBubble.test.tsx src/components/rooms/RoomView.tsx
git commit -m "feat(ui): MessageBubble reaction pills + toggle + gating"
```

---

## Task 13: Reaction contract block + Web harness

Extract the reaction cases into a reusable block run against InMemory and a reaction-scoped Web harness, without touching the full-suite `IMPLEMENTATIONS`.

**Files:**

- Create: `src/data/__contract__/reaction-contract.ts`
- Create: `src/data/__contract__/web-harness.ts`
- Modify: `src/data/__contract__/contract.test.ts`

**Interfaces:**

- `reaction-contract.ts` produces `describeReactionContract(name: string, makeHarness: () => { layer: MatrixDataLayer; seedMessage: (roomId: string, event: EventDTO) => void })`.
- `web-harness.ts` produces `makeWebReactionHarness()` returning the same harness shape, building a `WebDataLayer` over a fake `MatrixClient`.

- [ ] **Step 1: Write the reaction contract block (the test)**

Create `src/data/__contract__/reaction-contract.ts`:

```ts
import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "../../../shared-types/data-layer";
import type { EventDTO } from "../../../shared-types/dtos/timeline";
import type { EventByType } from "../../../shared-types/events";

export interface ReactionHarness {
  layer: MatrixDataLayer;
  seedMessage: (roomId: string, event: EventDTO) => void;
}

const MSG: EventDTO = {
  id: "$evt",
  roomId: "!r:agency.gov",
  senderId: "@bob:agency.gov",
  senderDisplayName: "Bob",
  ts: 1000,
  content: { kind: "text", plain: "hi", html: "hi" },
  reactions: [],
  status: "sent",
};

export function describeReactionContract(name: string, makeHarness: () => ReactionHarness): void {
  describe(`${name} — reaction contract`, () => {
    it("rejects empty emoji with InvalidInput", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage("!r:agency.gov", MSG);
      await expect(layer.addReaction("$evt", "")).rejects.toMatchObject({ code: "InvalidInput" });
    });

    it("rejects an unknown event with NotFound", async () => {
      const { layer } = makeHarness();
      await expect(layer.addReaction("$missing", "👍")).rejects.toMatchObject({ code: "NotFound" });
    });

    it("emits timeline.reaction on add", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage("!r:agency.gov", MSG);
      const received: Array<EventByType<"timeline.reaction">> = [];
      layer.subscribe("timeline.reaction", (e) => received.push(e));
      await layer.addReaction("$evt", "👍");
      const arg = received[0];
      expect(arg).toMatchObject({
        type: "timeline.reaction",
        roomId: "!r:agency.gov",
        eventId: "$evt",
      });
      expect(arg.reaction.emoji).toBe("👍");
      expect(arg.reaction.count).toBeGreaterThanOrEqual(1);
    });

    it("toggle-off removes the reaction", async () => {
      const { layer, seedMessage } = makeHarness();
      seedMessage("!r:agency.gov", MSG);
      await layer.addReaction("$evt", "👍");
      const received: Array<EventByType<"timeline.reaction">> = [];
      layer.subscribe("timeline.reaction", (e) => received.push(e));
      await layer.removeReaction("$evt", "👍");
      const last = received[received.length - 1];
      expect(last.reaction.reactedByMe).toBe(false);
    });
  });
}
```

- [ ] **Step 2: Wire InMemory into the block first (verify it passes)**

Add to `src/data/__contract__/contract.test.ts` (bottom of the file):

```ts
import { describeReactionContract } from "./reaction-contract";

describeReactionContract("InMemoryDataLayer", () => {
  const layer = new InMemoryDataLayer({ session: ALICE_SESSION });
  return {
    layer,
    seedMessage: (roomId, event) => {
      layer.seed({ timelines: { [roomId]: [event] } });
    },
  };
});
```

Run: `npx vitest run src/data/__contract__/contract.test.ts`
Expected: PASS — the InMemory reaction block is green (it reuses Task 1's behavior).

- [ ] **Step 3: Write the Web harness (the failing part)**

Create `src/data/__contract__/web-harness.ts`. Under `strictTypeChecked`, build each fake as a typed object literal and cast once with `as unknown as <SdkType>` — no `any`, no `as never`. `content` from `sendEvent` is typed as the annotation relation shape:

```ts
import { EventStatus, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { WebDataLayer } from "../web/WebDataLayer";
import type { EventDTO } from "../../../shared-types/dtos/timeline";
import type { SessionDTO } from "../../../shared-types/dtos/auth";
import type { ReactionHarness } from "./reaction-contract";

interface RelatesTo {
  "m.relates_to": { rel_type: string; event_id: string; key: string };
}

const ME = "@alice:agency.gov";

/**
 * A reaction-scoped fake matrix-js-sdk client: enough surface for the reaction
 * contract block (rooms, findEventById, sendEvent, redactEvent, relations
 * pagination, event emitter). NOT a full MatrixClient — only the reaction path
 * is exercised, which is why Web is not added to the full-suite IMPLEMENTATIONS.
 */
export function makeWebReactionHarness(): ReactionHarness {
  type Listener = (...args: unknown[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  const reactions: Array<{
    id: string;
    sender: string;
    target: string;
    key: string;
    redacted: boolean;
  }> = [];
  const messages = new Map<string, { roomId: string }>();
  let seq = 0;

  const room = {
    roomId: "!r:agency.gov",
    findEventById: (id: string) => (messages.has(id) ? { getId: () => id } : null),
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({ getEvents: () => [] }) }),
  };

  const emit = (type: string, ...args: unknown[]) => {
    for (const l of listeners.get(type) ?? []) l(...args);
  };
  const ensure = (type: string): Set<Listener> => {
    const existing = listeners.get(type);
    if (existing) return existing;
    const fresh = new Set<Listener>();
    listeners.set(type, fresh);
    return fresh;
  };

  const client = {
    getUserId: () => ME,
    getRooms: () => [room],
    on: (type: string, l: Listener) => {
      ensure(type).add(l);
      return client;
    },
    off: (type: string, l: Listener) => {
      listeners.get(type)?.delete(l);
      return client;
    },
    sendEvent: async (_roomId: string, _type: string, content: RelatesTo) => {
      const id = `$react-${seq++}`;
      const rel = content["m.relates_to"];
      reactions.push({ id, sender: ME, target: rel.event_id, key: rel.key, redacted: false });
      // Simulate the SDK firing a timeline event for the local echo.
      emit(
        "Room.timeline",
        reactionView(id, ME, rel.event_id, rel.key, EventStatus.SENT, false),
        room,
        undefined,
        false,
      );
      return { event_id: id };
    },
    redactEvent: async (_roomId: string, id: string) => {
      const r = reactions.find((x) => x.id === id);
      if (r) r.redacted = true;
      emit("Room.redaction", { event: { redacts: id } }, room);
      return {};
    },
    relations: async (_roomId: string, eventId: string, _rel: string, _type: string) => ({
      events: reactions
        .filter((r) => r.target === eventId && !r.redacted)
        .map((r) => reactionView(r.id, r.sender, r.target, r.key, EventStatus.SENT, false)),
      nextBatch: null,
    }),
  };

  function reactionView(
    id: string,
    sender: string,
    target: string,
    key: string,
    status: EventStatus | null,
    redacted: boolean,
  ): MatrixEvent {
    return {
      getType: () => "m.reaction",
      getId: () => id,
      getSender: () => sender,
      isRedacted: () => redacted,
      status,
      getRelation: () => ({ rel_type: "m.annotation", event_id: target, key }),
    } as unknown as MatrixEvent;
  }

  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = {
    userId: ME,
    displayName: "Alice",
    serverUrl: "https://chat.agency.gov",
    deviceId: "DEV1",
  };
  // Attach the bridge so addReaction → sendEvent → timeline → timeline.reaction.
  // The layer wires the bridge on login; for the harness, wire it explicitly.
  // `attachForTest` is a real public method on WebDataLayer (added in Step 3).
  layer.attachForTest(sdk);

  return {
    layer,
    seedMessage: (_roomId, event: EventDTO) => {
      messages.set(event.id, { roomId: "!r:agency.gov" });
    },
  };
}
```

Add a tiny test hook to `WebDataLayer` so the harness can attach the bridge without a full login. In `src/data/web/WebDataLayer.ts` add a method:

```ts
  /** Test-only: attach the SDK event bridge to an injected client. */
  attachForTest(client: MatrixClient): void {
    this.detachSdkListeners?.();
    this.detachSdkListeners = wireSdkEvents(client, (e) => this.emit(e), this.reactionCache);
  }
```

Then wire the Web block into `contract.test.ts`:

```ts
import { makeWebReactionHarness } from "./web-harness";

describeReactionContract("WebDataLayer", makeWebReactionHarness);
```

> The fake client's event-type strings (`"Room.timeline"`, `"Room.redaction"`) must match the runtime values of `RoomEvent.Timeline` / `RoomEvent.Redaction`. Verify with `node -e "const {RoomEvent}=require('matrix-js-sdk');console.log(RoomEvent.Timeline, RoomEvent.Redaction, RoomEvent.LocalEchoUpdated)"` and adjust the strings in the harness to the printed values.

- [ ] **Step 4: Run the contract suite**

Run: `npx vitest run src/data/__contract__`
Expected: PASS — both `InMemoryDataLayer — reaction contract` and `WebDataLayer — reaction contract` green; the existing full suite unchanged.

- [ ] **Step 5: Run gates and commit**

```bash
npm run typecheck && npm run lint && npm run format:check
git add src/data/__contract__/reaction-contract.ts src/data/__contract__/web-harness.ts src/data/__contract__/contract.test.ts src/data/web/WebDataLayer.ts
git commit -m "test(contract): reaction contract block for InMemory + Web harness"
```

---

## Task 14: Seed-from-loaded regression test + inventory doc

The spec calls out one specific case to lock down: a message with an already-loaded reaction but **no bundled count** still renders its pill. Plus the docs fix.

**Files:**

- Test: `src/data/web/sdk-event-bridge.test.ts` (add one case)
- Modify: `docs/implementation-inventory.md`

- [ ] **Step 1: Write the seed-from-loaded test**

Add to `src/data/web/sdk-event-bridge.test.ts`:

```ts
it("seeds the cache from already-loaded reactions at attach (no bundled count)", () => {
  const cache = new ReactionCache();
  const loadedReaction = {
    getType: () => "m.reaction",
    getId: () => "$loaded",
    getSender: () => "@bob:agency.gov",
    isRedacted: () => false,
    status: null,
    getRelation: () => ({ rel_type: "m.annotation", event_id: "$target", key: "👍" }),
  } as unknown as MatrixEvent;
  // stubRoom now exposes getUnfilteredTimelineSet (Task 7 Step 1a); override it
  // for this test to return the one loaded reaction.
  const room = stubRoom({ roomId: "!r:server" });
  (room as unknown as { getUnfilteredTimelineSet: () => unknown }).getUnfilteredTimelineSet =
    () => ({
      getLiveTimeline: () => ({ getEvents: () => [loadedReaction] }),
    });
  const client = makeStubClient([room]);
  wireSdkEvents(client, () => {}, cache);
  // The loaded reaction is now in the cache even though no /relations fetch ran
  // and the message has no bundled annotation count.
  const entry = cache.entry("$target");
  expect(entry.reactions).toHaveLength(1);
  expect(entry.coveredKeys.has("👍")).toBe(true);
});
```

- [ ] **Step 2: Run it (it should pass — Task 7 already seeds at attach)**

Run: `npx vitest run src/data/web/sdk-event-bridge.test.ts`
Expected: PASS. If it FAILS, the attach-seed loop from Task 7 Step 3.3 is missing or `getRooms` isn't read at attach — fix the bridge so attach calls `loadedReactionsForRoom` for every `client.getRooms()`.

- [ ] **Step 3: Update the implementation inventory**

In `docs/implementation-inventory.md`:

- In the Frontend Hooks table, change the `useReactions` row path from `src/hooks/rooms/useReactions.ts` to `src/hooks/timeline/useReactions.ts`.
- In the Frontend Components table, add rows:
  - `src/components/primitives/EmojiPicker.tsx` → `EmojiPicker`
  - `src/components/messages/ReactionPicker.tsx` → `ReactionPicker`

- [ ] **Step 4: Run the full suite + gates**

```bash
npm run typecheck && npm run lint && npm run format:check && npm run test
```

Expected: all green; coverage report shows new reaction files ≥ 85%.

- [ ] **Step 5: Commit**

```bash
git add src/data/web/sdk-event-bridge.test.ts docs/implementation-inventory.md
git commit -m "test(data/web): seed-from-loaded regression; docs: inventory paths"
```

---

## Final verification (whole-feature)

- [ ] **Run every gate from a clean state:**

```bash
npm ci
npm run typecheck && npm run lint && npm run format:check && npm run test && npm run build
```

Expected: all pass. Confirm the acceptance criteria from the spec §2 are each covered by a test:

1. Reload (bundled + hydration) — Task 6 hydration + Task 5 bundled cases.
2. Remote update — Task 7 timeline add.
3. Local echo — Task 4 pending mapping + Task 2 includes pending.
4. Duplicate rejection / toggle-off-all — Task 1 + Task 6 redact-all + Task 13 toggle-off.
5. Redaction — Task 7 redaction → count 0.
6. Send failure — Task 4 excludes NOT_SENT/CANCELLED + Task 7 failed-echo path.

- Non-canonical gating — Task 12 hides controls when `status !== "sent"`.
- Per-pill pending — Task 12 `useIsMutating` predicate.

- [ ] **Manual smoke (optional, against local Synapse):** `./scripts/matrix-dev.sh`, sign in, open a room, react to a message, react from a second user, redact, reload the tab — counts and your own highlight stay correct.
