# Org-style Sidebar Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restructure Chat's Home conversation rail into Buzz-style categorized "Channels" — user-defined categories (persisted per-user via Matrix account data), drag + keyboard organization, join-rule-driven iconography — with the account-data write path race-safe at the producer layer.

**Architecture:** Contract-first. First land the two data-plane changes every layer depends on (`joinRule` on the list `RoomDTO`; an `account_data.updated` event across TypeScript / Rust / in-memory). Then a pure, React-free category store + a session-fenced serialized write coordinator (where the race tests live). Then the React hook, the sidebar UI + terminology sweep, dnd-kit pointer+keyboard organization, and finally browser a11y verification and full gates.

**Tech Stack:** TypeScript (npm workspaces), React 18 + React Query, matrix-js-sdk 41.8 (web) / matrix-rust-sdk 0.17 (Tauri), Vitest 3 + @testing-library/react + user-event, Playwright (e2e), `@dnd-kit/*` (new).

## Global Constraints

- **Spec:** `docs/superpowers/specs/2026-08-03-org-sidebar-design.md` governs. Every task's requirements implicitly include this section.
- **Terminology:** user-facing "Room(s)" → "Channel(s)" in the conversation rail, add/create flows, headers, empty states — copy only, NOT identifiers/type names/event types/matrix strings/data-layer. Keep "Spaces" and "Direct messages" verbatim. `#` prefix on channel rows/headers.
- **Join-rule enum (verbatim, reuse the detail union):** `"public" | "invite" | "knock" | "restricted"`. Lock glyph **only** for `"invite"`; `public`/`restricted`/`knock` render `#` with no lock. Driven off join rule, **never** `encryption.kind` (encryption keeps its separate trailing "E2EE" badge).
- **No emojis in UI.** Use the inline SVG icon set at `src/components/primitives/icons.tsx` (reuse `LockIcon` for the invite-only glyph; add new icons there when needed). Plain typographic characters like `#` are fine; never use emoji-presentation glyphs (no 🔒, no ✅, etc.).
- **Account-data event type (namespaced):** `us.teambespin.chat.channel_sections`. Blob is **not** encrypted in v1.
- **Store shape:** `{ version: 1; categories: {id,name,order}[]; assignments: Record<roomId, categoryId> }`. A channel is in ≤1 category.
- **Sort within a category:** single fixed `recent` (`lastActivityTs` desc). The pure helper also implements `alpha` (by `name`) for the deferred toggle, but v1 persists no sort mode and shows no sort UI.
- **Write protocol:** serialized single-in-flight writes; session/account fenced (drop a write that resolves after an account switch); read-modify-write (re-read latest, re-base pending on a remote update); preserve unknown fields; version gate → a greater-`version` blob is read-only and never overwritten; bounded retry with backoff then keep optimistic state.
- **Race tests live at the writer/producer layer** (against the in-memory data layer or a hand fake), not via React behavior.
- **New deps:** `@dnd-kit/core`, `@dnd-kit/sortable`, `@dnd-kit/utilities` (scoped to the sidebar). No other DnD lib exists today.
- **Deferred (do NOT build):** muted-channel styling (no `muted` DTO field), per-category sort-mode toggle UI, top surfaces (Inbox/Projects/Agents), per-Space categories.
- **Gate commands:** TS — `npm run lint` (`eslint . --max-warnings=0`), `npm run typecheck` (`tsc -b --noEmit`), `npm run test:coverage` (vitest + 80% floor), `npm run build`. Rust — in `src-tauri/`: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`. Parity — `src/data/tauri/dto-parity.test.ts`.
- **Test layout:** co-located `*.test.ts(x)` beside source; Vitest globals on; jsdom (no layout — pointer DnD hit-testing is unreliable, prefer keyboard sensor + direct reducer tests). One test = imports `describe/it/expect` explicitly per house style.
- **Branch:** `feat/org-sidebar` (already checked out). Commit per task; do not push (user merges).

---

## File Structure

**New files**

- `src/lib/channelSections.ts` — store types + `CHANNEL_SECTIONS_TYPE` + pure mutation/group/sort helpers (Task 4).
- `src/lib/channelSectionsStore.ts` — parse / forward-compat transform / version gate (Task 5). _(Kept separate from mutations so the "safe-decode + rebase" logic is reviewable on its own.)_
- `src/lib/channelSectionsWriter.ts` — session-fenced serialized write coordinator (Task 6).
- `src/hooks/channels/useChannelSections.ts` — React Query hook exposing categories + mutations (Task 7).
- `src/components/rooms/CategorySection.tsx` — one collapsible category (generalizes `ConversationSection`) (Task 10).
- `src/components/rooms/ChannelsNav.tsx` — DnD context + ordered categories + catch-all + DMs (Tasks 11, 14).
- `src/components/rooms/channelDragReducer.ts` — pure `handleDragEnd` reducer (Task 13).
- `e2e/org-sidebar.spec.ts` — Playwright keyboard/a11y verification (Task 16).

**Modified files**

- `packages/contracts/src/dtos/rooms.ts` — add `joinRule` to `RoomDTO` (Task 1).
- `src-tauri/src/dto.rs` — add `join_rule` to `RoomDto` + `room_to_dto` (Task 1).
- `src/data/web/adapters/rooms.ts` — populate `joinRule` in `roomToDto` (Task 1).
- `packages/contracts/src/events.ts` — add `account_data.updated` variant (Task 2).
- `src/lib/query.ts` — `QUERY_KEYS.channelSections` + router subscription (Task 2).
- `src/data/web/sdk-event-bridge.ts` — `ClientEvent.AccountData` listener (Task 2).
- `src/data/in-memory-data-layer.ts` — emit `account_data.updated` from `setGlobalAccountData` (Task 2).
- `src-tauri/src/bridge.rs` — global-account-data handler emitting `MX_EVENT` (Task 3).
- `src/components/primitives/UnreadBadge.tsx` — dot-only mode (Task 8).
- `src/components/rooms/RoomListView.tsx` — leading glyph + active highlight (Task 9).
- `src/components/Shell.tsx` — swap the Home block for `ChannelsNav`; thread `selectedRoomId` (Task 11); terminology (Task 12).
- `src/components/rooms/RoomList.tsx`, `NewRoomForm.tsx`, `DirectorySearch.tsx`, `RoomSearch.tsx`, `InvitesList.tsx` — terminology (Task 12).
- `package.json` — dnd-kit deps (Task 13).

---

## Phase 1 — `joinRule` on the list DTO

### Task 1: Add `joinRule` to the list `RoomDTO` end-to-end

**Files:**

- Modify: `packages/contracts/src/dtos/rooms.ts:36-55` (add field to `RoomDTO`)
- Modify: `src-tauri/src/dto.rs:267-283` (struct) and `:285-330` (`room_to_dto`)
- Modify: `src/data/web/adapters/rooms.ts:19-39` (`roomToDto`)
- Test: `src/data/__contract__/contract.test.ts:240-263` (listRooms block), `src/data/tauri/dto-parity.test.ts`, `src/data/web/adapters/rooms.test.ts` (create if absent)

**Interfaces:**

- Produces: `RoomDTO.joinRule: "public" | "invite" | "knock" | "restricted"` (required). In-memory already returns it (it stores `RoomDetailDTO`). Web reads it via `readJoinRule(room)` from `src/data/web/adapters/room-detail.ts:38-46`. Rust populates it via the existing `join_rule_str(room.join_rule())` (`dto.rs:763-772`).

- [ ] **Step 1: Write the failing contract assertion.** In `contract.test.ts`, inside `describe("listRooms()")` (around :240), add:

```ts
it("exposes the room join rule on list rows", async () => {
  const layer = await harness.authenticated();
  harness.seedRoom(adminRoom("!jr:server", { joinRule: "invite" }));
  const rooms = await layer.listRooms();
  expect(rooms.find((r) => r.id === "!jr:server")?.joinRule).toBe("invite");
});
```

- [ ] **Step 2: Run it — expect a TYPE error first.** Run: `npm run typecheck`. Expected: FAIL — `joinRule` is not on `RoomDTO`.

- [ ] **Step 3: Add the field to the contract.** In `packages/contracts/src/dtos/rooms.ts`, inside the `RoomDTO` interface (after `isSpace` at :50), add:

```ts
/** Room visibility / join rule — drives the sidebar lock glyph. Independent of encryption. */
joinRule: "public" | "invite" | "knock" | "restricted";
```

- [ ] **Step 4: Run the contract test.** Run: `npm run test -- src/data/__contract__/contract.test.ts`. Expected: PASS (in-memory already carries `joinRule` because it stores `RoomDetailDTO`).

- [ ] **Step 5: Run the parity gate — expect FAIL.** Run: `npm run test -- src/data/tauri/dto-parity.test.ts`. Expected: FAIL — TS `RoomDTO` now has a required `joinRule` the Rust `RoomDto` lacks.

- [ ] **Step 6: Add the field to Rust `RoomDto` + mapper.** In `src-tauri/src/dto.rs`, add to the `RoomDto` struct (after `is_space`, in the `:267-283` block):

```rust
    pub join_rule: String,
```

In `room_to_dto` (`:285-330`), populate it reusing the existing helper:

```rust
        join_rule: join_rule_str(room.join_rule()),
```

- [ ] **Step 7: Run the parity gate + Rust build.** Run: `npm run test -- src/data/tauri/dto-parity.test.ts` (PASS), then in `src-tauri/`: `cargo build` (compiles) and `cargo test` (PASS).

- [ ] **Step 8: Populate `joinRule` in the web mapper + test it.** In `src/data/web/adapters/rooms.ts`, import `readJoinRule` from `./room-detail` and add to the object built in `roomToDto` (`:19-39`):

```ts
    joinRule: readJoinRule(room),
```

Create `src/data/web/adapters/rooms.test.ts` (if none) with a fake room whose `m.room.join_rules` state = `{ join_rule: "invite" }`, asserting `roomToDto(room, client).joinRule === "invite"` and a room with no such state defaults to `"invite"` (per `readJoinRule`'s conservative default). Use the SDK room fakes at `src/test-utils/sdk-room-fakes.ts` as the pattern.

- [ ] **Step 9: Run web adapter test + full typecheck.** Run: `npm run test -- src/data/web/adapters/rooms.test.ts` (PASS), `npm run typecheck` (PASS).

- [ ] **Step 10: Commit.**

```bash
git add packages/contracts/src/dtos/rooms.ts src-tauri/src/dto.rs src/data/web/adapters/rooms.ts src/data/__contract__/contract.test.ts src/data/web/adapters/rooms.test.ts
git commit -m "feat(contracts): add joinRule to list RoomDTO across all adapters"
```

---

## Phase 2 — `account_data.updated` across TypeScript + in-memory

### Task 2: Add the `account_data.updated` event, in-memory emit, web bridge, and router

**Files:**

- Modify: `packages/contracts/src/events.ts:42-92` (union)
- Modify: `src/data/in-memory-data-layer.ts:1156-1166` (emit from `setGlobalAccountData`)
- Modify: `src/data/web/sdk-event-bridge.ts` (add `ClientEvent.AccountData` listener; import at :1)
- Modify: `src/lib/query.ts` (`QUERY_KEYS` ~:55 area; `installDataLayerEventHandlers` ~:351 pattern)
- Test: `src/data/in-memory-data-layer.test.ts` (or the account-data test file), `src/lib/query.test.ts`

**Interfaces:**

- Produces: union variant `{ type: "account_data.updated"; eventType: string }`; `QUERY_KEYS.channelSections = ["channelSections"] as const`. Consumed by the router (invalidates `channelSections` when `eventType === CHANNEL_SECTIONS_TYPE`) and by `useChannelSections` (Task 7).
- Consumes: `CHANNEL_SECTIONS_TYPE` — to avoid a Phase-3 dependency, hardcode the string literal `"us.teambespin.chat.channel_sections"` in the router guard here with a `// keep in sync with channelSections.ts` comment; Task 4 exports the constant and Task 7's tests assert equality.

- [ ] **Step 1: Write the failing in-memory emit test.** In the in-memory layer test file, add:

```ts
it("emits account_data.updated when global account data is written", async () => {
  const layer = await freshAuthenticatedInMemoryLayer(); // existing helper
  const seen: string[] = [];
  layer.subscribe("account_data.updated", (e) => seen.push(e.eventType));
  await layer.setGlobalAccountData("us.teambespin.chat.channel_sections", { version: 1 });
  expect(seen).toEqual(["us.teambespin.chat.channel_sections"]);
});
```

- [ ] **Step 2: Run it — expect FAIL.** Run: `npm run typecheck`. Expected: FAIL — `"account_data.updated"` is not a member of the event union.

- [ ] **Step 3: Add the union variant.** In `packages/contracts/src/events.ts`, inside `DataLayerEvent` (before the final `audit.emitted` at :91), add:

```ts
  | { type: "account_data.updated"; eventType: string }
```

- [ ] **Step 4: Emit from the in-memory layer.** In `src/data/in-memory-data-layer.ts`, at the end of `setGlobalAccountData` (`:1156-1166`), after `this.accountData.set(...)`:

```ts
this.emit({ type: "account_data.updated", eventType: type });
```

- [ ] **Step 5: Run the emit test.** Run: `npm run test -- src/data/in-memory-data-layer.test.ts`. Expected: PASS.

- [ ] **Step 6: Add the web bridge listener.** In `src/data/web/sdk-event-bridge.ts`, add `AccountData` to the `ClientEvent` import (:1), then inside `wireSdkEvents` (mirroring the typing/Sync registration pattern), before the teardown return:

```ts
const onAccountData = (event: MatrixEvent): void => {
  emit({ type: "account_data.updated", eventType: event.getType() });
};
client.on(ClientEvent.AccountData, onAccountData);
cleanups.push(() => {
  client.off(ClientEvent.AccountData, onAccountData);
});
```

- [ ] **Step 7: Write the failing router test.** In `src/lib/query.test.ts`, assert that emitting `account_data.updated` with the channel-sections type invalidates `QUERY_KEYS.channelSections`:

```ts
it("invalidates channelSections on a matching account_data.updated", () => {
  const { dataLayer, queryClient, invalidateSpy } = setupRouterHarness(); // existing helper style
  installDataLayerEventHandlers(dataLayer, queryClient);
  dataLayer.emitForTest({
    type: "account_data.updated",
    eventType: "us.teambespin.chat.channel_sections",
  });
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["channelSections"] });
});
```

- [ ] **Step 8: Run it — expect FAIL.** Run: `npm run test -- src/lib/query.test.ts`. Expected: FAIL — key missing / not routed.

- [ ] **Step 9: Add the key + subscription.** In `src/lib/query.ts`, add to `QUERY_KEYS` (near `rooms` at :55):

```ts
  channelSections: ["channelSections"] as const,
```

In `installDataLayerEventHandlers` (mirroring the typing block at :351):

```ts
unsubs.push(
  dataLayer.subscribe("account_data.updated", (e) => {
    // keep in sync with channelSections.ts CHANNEL_SECTIONS_TYPE
    if (e.eventType === "us.teambespin.chat.channel_sections") {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.channelSections });
    }
  }),
);
```

- [ ] **Step 10: Run router test + typecheck.** Run: `npm run test -- src/lib/query.test.ts` (PASS), `npm run typecheck` (PASS).

- [ ] **Step 11: Commit.**

```bash
git add packages/contracts/src/events.ts src/data/in-memory-data-layer.ts src/data/web/sdk-event-bridge.ts src/lib/query.ts src/data/in-memory-data-layer.test.ts src/lib/query.test.ts
git commit -m "feat: add account_data.updated event (contract, in-memory, web bridge, router)"
```

---

## Phase 2 (cont.) — `account_data.updated` on the native/Rust layer

### Task 3: Emit `account_data.updated` from the Tauri sync bridge

**Files:**

- Modify: `src-tauri/src/bridge.rs` (add a global-account-data handler beside the typing handler at `:162-189`; constant `MX_EVENT` at `:21`; emit import `:17`)
- Test: `src-tauri/src/bridge.rs` `#[cfg(test)]` module (`:521-1106`)

**Interfaces:**

- Produces: a Tauri `MX_EVENT` payload `{"type":"account_data.updated","eventType": <string>}` — forwarded verbatim to `DataLayerEmitter` by the existing generic `bridgeTauriEvents` (`src/data/tauri/tauri-events.ts:15-19`), so **no TS change** is needed on the Tauri receive side (the union variant from Task 2 already exists).
- Consumes: matrix-sdk 0.17 `AnyGlobalAccountDataEvent` + `client.add_event_handler` + `client.event_handler_drop_guard` (same mechanism as the typing handler).

- [ ] **Step 1: Write a failing Rust unit test for the payload shape.** In the `#[cfg(test)]` module of `bridge.rs`, add:

```rust
#[test]
fn account_data_payload_carries_event_type() {
    let payload = account_data_payload("us.teambespin.chat.channel_sections");
    assert_eq!(payload["type"], "account_data.updated");
    assert_eq!(payload["eventType"], "us.teambespin.chat.channel_sections");
}
```

- [ ] **Step 2: Run it — expect FAIL.** Run (in `src-tauri/`): `cargo test account_data_payload`. Expected: FAIL — `account_data_payload` undefined.

- [ ] **Step 3: Add the pure payload helper.** In `bridge.rs`, near the other payload builders:

```rust
fn account_data_payload(event_type: &str) -> serde_json::Value {
    serde_json::json!({ "type": "account_data.updated", "eventType": event_type })
}
```

- [ ] **Step 4: Run the test.** Run: `cargo test account_data_payload`. Expected: PASS.

- [ ] **Step 5: Register the handler in `run_sync`.** In `bridge.rs`, alongside the typing handler registration (`:162-189`), add — importing `matrix_sdk::ruma::events::AnyGlobalAccountDataEvent` at the top:

```rust
    let ad_app = app.clone();
    let ad_handle = client.add_event_handler(move |event: AnyGlobalAccountDataEvent| {
        let app = ad_app.clone();
        async move {
            let _ = app.emit(MX_EVENT, account_data_payload(event.event_type().to_string().as_str()));
        }
    });
    let _ad_guard = client.event_handler_drop_guard(ad_handle);
    // keep _ad_guard alive for the lifetime of the sync task, exactly like the typing guard
```

Match the existing guard-lifetime handling used for the typing handler (store the guard where the typing guard is stored so it is dropped only when sync stops).

- [ ] **Step 6: Run the Rust gates.** Run (in `src-tauri/`): `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`. Expected: all PASS. (If clippy flags the `.to_string().as_str()` round-trip, use `event.event_type().to_string()` bound to a `let` and pass `&s`.)

- [ ] **Step 7: Commit.**

```bash
git add src-tauri/src/bridge.rs
git commit -m "feat(tauri): emit account_data.updated from global account-data sync"
```

---

## Phase 3 — Pure store: parser, forward-compat preservation, mutations

### Task 4: Store types + `CHANNEL_SECTIONS_TYPE` + pure mutation/group/sort helpers

**Files:**

- Create: `src/lib/channelSections.ts`
- Test: `src/lib/channelSections.test.ts`

**Interfaces:**

- Produces: `CHANNEL_SECTIONS_TYPE = "us.teambespin.chat.channel_sections"`; types `ChannelCategory`, `ChannelSectionsStore`; pure fns `createCategory`, `renameCategory`, `deleteCategory`, `reorderCategories`, `assign`, `unassign`, `groupChannels`, `sortChannels`. All pure (no React/Matrix). Consumed by Tasks 5, 6, 7, 10, 13.

- [ ] **Step 1: Write failing tests for the mutations.** Create `src/lib/channelSections.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import {
  emptyStore,
  createCategory,
  renameCategory,
  deleteCategory,
  reorderCategories,
  assign,
  unassign,
  groupChannels,
  sortChannels,
} from "./channelSections";

const base = () => createCategory(emptyStore(), "cat-a", "Team");

describe("channelSections mutations", () => {
  it("createCategory appends with the next order", () => {
    const s = createCategory(base(), "cat-b", "Ops");
    expect(s.categories.map((c) => [c.id, c.order])).toEqual([
      ["cat-a", 0],
      ["cat-b", 1],
    ]);
  });
  it("renameCategory changes only the name", () => {
    expect(renameCategory(base(), "cat-a", "Renamed").categories[0]?.name).toBe("Renamed");
  });
  it("deleteCategory removes it AND unassigns its channels", () => {
    const s = assign(base(), "!r1", "cat-a");
    const after = deleteCategory(s, "cat-a");
    expect(after.categories).toEqual([]);
    expect(after.assignments["!r1"]).toBeUndefined();
  });
  it("assign is single-category (reassign replaces)", () => {
    let s = createCategory(base(), "cat-b", "Ops");
    s = assign(assign(s, "!r1", "cat-a"), "!r1", "cat-b");
    expect(s.assignments["!r1"]).toBe("cat-b");
  });
  it("unassign drops the mapping", () => {
    expect(unassign(assign(base(), "!r1", "cat-a"), "!r1").assignments["!r1"]).toBeUndefined();
  });
  it("reorderCategories renumbers order densely", () => {
    let s = createCategory(base(), "cat-b", "Ops");
    s = reorderCategories(s, ["cat-b", "cat-a"]);
    expect(s.categories.map((c) => [c.id, c.order])).toEqual([
      ["cat-b", 0],
      ["cat-a", 1],
    ]);
  });
  it("groupChannels splits into ordered categories + catch-all", () => {
    let s = assign(base(), "!r1", "cat-a");
    const rooms = [{ id: "!r1" }, { id: "!r2" }] as any;
    const g = groupChannels(s, rooms);
    expect(g.categories[0].category.id).toBe("cat-a");
    expect(g.categories[0].rooms.map((r) => r.id)).toEqual(["!r1"]);
    expect(g.uncategorized.map((r) => r.id)).toEqual(["!r2"]);
  });
  it("sortChannels recent = lastActivityTs desc; alpha = name asc", () => {
    const rooms = [
      { id: "!a", name: "Beta", lastActivityTs: 1 },
      { id: "!b", name: "Alpha", lastActivityTs: 2 },
    ] as any;
    expect(sortChannels(rooms, "recent").map((r) => r.id)).toEqual(["!b", "!a"]);
    expect(sortChannels(rooms, "alpha").map((r) => r.id)).toEqual(["!b", "!a"]);
  });
});
```

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/lib/channelSections.test.ts`. Expected: FAIL — module not found.

- [ ] **Step 3: Implement the pure store.** Create `src/lib/channelSections.ts`:

```ts
export const CHANNEL_SECTIONS_TYPE = "us.teambespin.chat.channel_sections";

export interface ChannelCategory {
  id: string;
  name: string;
  order: number;
}
export interface ChannelSectionsStore {
  version: 1;
  categories: ChannelCategory[];
  assignments: Record<string, string>;
}

export type SortMode = "recent" | "alpha";

/** Minimal room shape the pure helpers rely on. */
export interface ChannelLike {
  id: string;
  name: string;
  lastActivityTs: number;
}

export function emptyStore(): ChannelSectionsStore {
  return { version: 1, categories: [], assignments: {} };
}

export function createCategory(
  s: ChannelSectionsStore,
  id: string,
  name: string,
): ChannelSectionsStore {
  if (s.categories.some((c) => c.id === id)) return s;
  return { ...s, categories: [...s.categories, { id, name, order: s.categories.length }] };
}

export function renameCategory(
  s: ChannelSectionsStore,
  id: string,
  name: string,
): ChannelSectionsStore {
  return { ...s, categories: s.categories.map((c) => (c.id === id ? { ...c, name } : c)) };
}

export function deleteCategory(s: ChannelSectionsStore, id: string): ChannelSectionsStore {
  const assignments: Record<string, string> = {};
  for (const [roomId, catId] of Object.entries(s.assignments)) {
    if (catId !== id) assignments[roomId] = catId;
  }
  return renumber({ ...s, categories: s.categories.filter((c) => c.id !== id), assignments });
}

export function reorderCategories(
  s: ChannelSectionsStore,
  orderedIds: string[],
): ChannelSectionsStore {
  const byId = new Map(s.categories.map((c) => [c.id, c]));
  const next = orderedIds.map((id) => byId.get(id)).filter((c): c is ChannelCategory => Boolean(c));
  for (const c of s.categories) if (!orderedIds.includes(c.id)) next.push(c);
  return renumber({ ...s, categories: next });
}

export function assign(
  s: ChannelSectionsStore,
  roomId: string,
  categoryId: string,
): ChannelSectionsStore {
  if (!s.categories.some((c) => c.id === categoryId)) return s;
  return { ...s, assignments: { ...s.assignments, [roomId]: categoryId } };
}

export function unassign(s: ChannelSectionsStore, roomId: string): ChannelSectionsStore {
  if (!(roomId in s.assignments)) return s;
  // rebuild without the key — `delete obj[dynamicKey]` trips @typescript-eslint/no-dynamic-delete
  const assignments = Object.fromEntries(
    Object.entries(s.assignments).filter(([id]) => id !== roomId),
  );
  return { ...s, assignments };
}

export function sortChannels<T extends ChannelLike>(rooms: T[], mode: SortMode): T[] {
  const copy = [...rooms];
  copy.sort((a, b) =>
    mode === "alpha" ? a.name.localeCompare(b.name) : b.lastActivityTs - a.lastActivityTs,
  );
  return copy;
}

export interface GroupedChannels<T> {
  categories: { category: ChannelCategory; rooms: T[] }[];
  uncategorized: T[];
}

export function groupChannels<T extends ChannelLike>(
  s: ChannelSectionsStore,
  rooms: T[],
  mode: SortMode = "recent",
): GroupedChannels<T> {
  const ordered = [...s.categories].sort((a, b) => a.order - b.order);
  const byCat = new Map<string, T[]>(ordered.map((c) => [c.id, []]));
  const uncategorized: T[] = [];
  for (const room of rooms) {
    const catId = s.assignments[room.id];
    const bucket = catId ? byCat.get(catId) : undefined;
    if (bucket) bucket.push(room);
    else uncategorized.push(room);
  }
  return {
    categories: ordered.map((category) => ({
      category,
      rooms: sortChannels(byCat.get(category.id) ?? [], mode),
    })),
    uncategorized: sortChannels(uncategorized, mode),
  };
}

function renumber(s: ChannelSectionsStore): ChannelSectionsStore {
  return { ...s, categories: s.categories.map((c, i) => ({ ...c, order: i })) };
}
```

- [ ] **Step 4: Run — expect PASS.** Run: `npm run test -- src/lib/channelSections.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/lib/channelSections.ts src/lib/channelSections.test.ts
git commit -m "feat: pure channel-sections store (types, mutations, group, sort)"
```

### Task 5: Safe decode + forward-compat transform + version gate

**Files:**

- Create: `src/lib/channelSectionsStore.ts`
- Test: `src/lib/channelSectionsStore.test.ts`

**Interfaces:**

- Produces: `decodeStore(raw: unknown): DecodedStore` where `DecodedStore = { store: ChannelSectionsStore; unknown: Record<string, unknown>; readOnly: boolean }`; `applyMutation(raw: unknown, fn: (s: ChannelSectionsStore) => ChannelSectionsStore): { content: Record<string, unknown>; readOnly: boolean }`. Preserves unknown top-level keys; `readOnly === true` when the stored `version` is greater than `KNOWN_VERSION` (1). Consumed by Task 6 (writer) and Task 7 (hook).

- [ ] **Step 1: Write failing tests.** Create `src/lib/channelSectionsStore.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { decodeStore, applyMutation } from "./channelSectionsStore";
import { createCategory, renameCategory } from "./channelSections";

describe("decodeStore", () => {
  it("returns an empty store for null / malformed input, not readonly", () => {
    for (const bad of [null, undefined, 42, "x", { categories: "nope" }]) {
      const d = decodeStore(bad);
      expect(d.store.categories).toEqual([]);
      expect(d.readOnly).toBe(false);
    }
  });
  it("marks readOnly when stored version is newer than known", () => {
    expect(decodeStore({ version: 2, categories: [], assignments: {} }).readOnly).toBe(true);
  });
  it("captures unknown top-level keys", () => {
    const d = decodeStore({ version: 1, categories: [], assignments: {}, future: { x: 1 } });
    expect(d.unknown).toEqual({ future: { x: 1 } });
  });
});

describe("applyMutation", () => {
  // NOTE: `content` is Record<string, unknown> — index into it directly (content.future);
  // do NOT use `as any` (repo lints @typescript-eslint/no-explicit-any as an error).
  it("preserves unknown TOP-LEVEL fields through a write", () => {
    const raw = { version: 1, categories: [], assignments: {}, future: 7 };
    const { content, readOnly } = applyMutation(raw, (s) => createCategory(s, "c1", "A"));
    expect(readOnly).toBe(false);
    expect(content.future).toBe(7);
    expect(content.categories).toHaveLength(1);
  });
  it("preserves unknown PER-CATEGORY fields through a write", () => {
    const raw = {
      version: 1,
      categories: [{ id: "c1", name: "A", order: 0, color: "red" }],
      assignments: {},
    };
    const { content } = applyMutation(raw, (s) => renameCategory(s, "c1", "B"));
    expect(content.categories).toEqual([{ id: "c1", name: "B", order: 0, color: "red" }]);
  });
  it("refuses to write (readOnly) when version is newer", () => {
    const { readOnly, content } = applyMutation({ version: 3 }, (s) =>
      createCategory(s, "c1", "A"),
    );
    expect(readOnly).toBe(true);
    expect(content).toEqual({ version: 3 }); // untouched
  });
});
```

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/lib/channelSectionsStore.test.ts`. Expected: FAIL — module not found.

- [ ] **Step 3: Implement.** Create `src/lib/channelSectionsStore.ts`:

```ts
import { emptyStore, type ChannelSectionsStore, type ChannelCategory } from "./channelSections";

const KNOWN_VERSION = 1;
const KNOWN_KEYS = new Set(["version", "categories", "assignments"]);

export interface DecodedStore {
  store: ChannelSectionsStore;
  unknown: Record<string, unknown>;
  readOnly: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function coerceCategories(v: unknown): ChannelCategory[] {
  if (!Array.isArray(v)) return [];
  const out: ChannelCategory[] = [];
  for (const c of v) {
    if (
      isRecord(c) &&
      typeof c.id === "string" &&
      typeof c.name === "string" &&
      typeof c.order === "number"
    ) {
      // spread FIRST to preserve unknown per-category fields (forward-compat), then pin the known keys
      out.push({ ...c, id: c.id, name: c.name, order: c.order });
    }
  }
  return out;
}

function coerceAssignments(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val;
  return out;
}

export function decodeStore(raw: unknown): DecodedStore {
  if (!isRecord(raw)) return { store: emptyStore(), unknown: {}, readOnly: false };
  const version = typeof raw.version === "number" ? raw.version : KNOWN_VERSION;
  const readOnly = version > KNOWN_VERSION;
  const unknown: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (!KNOWN_KEYS.has(k)) unknown[k] = v;
  const store: ChannelSectionsStore = {
    version: 1,
    categories: coerceCategories(raw.categories),
    assignments: coerceAssignments(raw.assignments),
  };
  return { store, unknown, readOnly };
}

/** Read-modify-write: decode `raw`, apply `fn`, re-attach unknown keys. No-op content if readOnly. */
export function applyMutation(
  raw: unknown,
  fn: (s: ChannelSectionsStore) => ChannelSectionsStore,
): { content: Record<string, unknown>; readOnly: boolean } {
  const { store, unknown, readOnly } = decodeStore(raw);
  if (readOnly) return { content: isRecord(raw) ? raw : {}, readOnly: true };
  const next = fn(store);
  return { content: { ...unknown, ...next }, readOnly: false };
}
```

- [ ] **Step 4: Run — expect PASS.** Run: `npm run test -- src/lib/channelSectionsStore.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/lib/channelSectionsStore.ts src/lib/channelSectionsStore.test.ts
git commit -m "feat: channel-sections safe decode + forward-compat write transform"
```

---

## Phase 4 — Session-fenced serialized write coordinator

### Task 6: `channelSectionsWriter` with race tests at the writer layer

**Files:**

- Create: `src/lib/channelSectionsWriter.ts`
- Test: `src/lib/channelSectionsWriter.test.ts`

**Interfaces:**

- Produces:
  ```ts
  interface WriterDeps {
    read: () => Promise<unknown>;                 // latest stored blob (getGlobalAccountData)
    write: (content: Record<string, unknown>) => Promise<void>; // setGlobalAccountData
    currentUserId: () => string | null;           // LIVE session id (read fresh each call — via a ref in the hook)
    debounceMs?: number;                           // coalesce a burst into ONE write (default 1000; tests pass 0)
    maxRetries?: number;                           // default 3
    backoffMs?: (attempt: number) => number;       // default attempt*10
    onError?: (e: unknown) => void;                // surfaced failure after retries exhausted
  }
  createChannelSectionsWriter(deps: WriterDeps): {
    enqueue(fn: (s: ChannelSectionsStore) => ChannelSectionsStore): Promise<void>;
    flush(): Promise<void>;   // force the pending batch out now (used by tests)
    pending(): number;        // buffered mutation count (for tests)
  }
  ```
- Consumes: `applyMutation` (Task 5), `ChannelSectionsStore` (Task 4).
- Behavior contract (tested HERE at the writer layer, not via React):
  - **(a) Debounced batching.** `enqueue` buffers the mutation and (re)schedules a flush after `debounceMs`. A burst of mutations flushes as ONE write (drag storms → one PUT), applied in order onto a single freshly-read blob.
  - **(b) Read-modify-write PER ATTEMPT.** Each write attempt re-reads via `read()`, re-applies the whole buffered batch onto that fresh blob via `applyMutation`, then writes. So a remote write that lands **during a failed attempt's backoff** is picked up by the retry — the writer NEVER re-pushes a precomputed/stale blob (this is the core of the spec's re-base requirement).
  - **(c) Session fence, live.** The batch owner is the `currentUserId()` at enqueue; if the live `currentUserId()` differs at flush/attempt time (account switched), the batch is dropped without writing and its waiters resolve. The hook wires `currentUserId` to a ref so it reads the _current_ account, not a stale captured one.
  - **(d) Bounded retry then surface.** A failed `write` retries up to `maxRetries` with `backoffMs`; on exhaustion it calls `onError(e)` and rejects the enqueue promise(s) — it does not silently swallow, and does not clobber the server with a stale blob.
  - **(e) Version gate.** If `applyMutation` reports `readOnly` (stored `version` newer than known), the batch is dropped without writing.

- [ ] **Step 1: Write the failing race tests.** Create `src/lib/channelSectionsWriter.test.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import { createChannelSectionsWriter } from "./channelSectionsWriter";
import { createCategory } from "./channelSections";

function fakeStore(initial: unknown) {
  let blob: unknown = initial;
  return {
    blob: () => blob,
    setBlob: (v: unknown) => {
      blob = v;
    }, // simulate a remote write
    read: vi.fn(async () => blob),
    write: vi.fn(async (content: any) => {
      blob = content;
    }),
  };
}
const me = () => "@me";

describe("channelSectionsWriter", () => {
  it("batches a burst of mutations into ONE write, applied in order", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
    });
    await Promise.all([
      w.enqueue((s) => createCategory(s, "a", "A")),
      w.enqueue((s) => createCategory(s, "b", "B")),
    ]);
    expect(fs.write).toHaveBeenCalledTimes(1); // debounced into one PUT
    expect((fs.blob() as any).categories.map((c: any) => c.id)).toEqual(["a", "b"]);
  });

  it("re-reads and re-applies on retry, so a remote write during backoff is NOT clobbered", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    // first attempt fails; while it "was in flight" a remote category appeared
    fs.write.mockImplementationOnce(async () => {
      fs.setBlob({
        version: 1,
        categories: [{ id: "remote", name: "R", order: 0 }],
        assignments: {},
      });
      throw new Error("boom");
    });
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
      backoffMs: () => 0,
    });
    await w.enqueue((s) => createCategory(s, "local", "L"));
    // retry re-read the remote blob and re-applied "local" onto it — both survive
    expect((fs.blob() as any).categories.map((c: any) => c.id)).toEqual(["remote", "local"]);
    expect(fs.write).toHaveBeenCalledTimes(2);
  });

  it("drops the batch when the account changed before it flushed", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    let user: string | null = "@me";
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: () => user,
      debounceMs: 5,
    });
    const p = w.enqueue((s) => createCategory(s, "a", "A"));
    user = "@other"; // account switch before the debounce fires
    await p; // resolves (dropped), no throw
    expect(fs.write).not.toHaveBeenCalled();
  });

  it("does not write when the stored blob is a newer version (read-only)", async () => {
    const fs = fakeStore({ version: 99, categories: [], assignments: {} });
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
    });
    await w.enqueue((s) => createCategory(s, "a", "A"));
    expect(fs.write).not.toHaveBeenCalled();
  });

  it("tolerates malformed stored content without throwing", async () => {
    const fs = fakeStore("garbage");
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
    });
    await expect(w.enqueue((s) => createCategory(s, "a", "A"))).resolves.toBeUndefined();
    expect((fs.blob() as any).categories[0].id).toBe("a");
  });

  it("surfaces failure via onError and rejects after retries are exhausted", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    fs.write.mockRejectedValue(new Error("down"));
    const onError = vi.fn();
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
      backoffMs: () => 0,
      maxRetries: 2,
      onError,
    });
    await expect(w.enqueue((s) => createCategory(s, "a", "A"))).rejects.toThrow("down");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(fs.write).toHaveBeenCalledTimes(3); // initial + 2 retries
  });
});
```

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/lib/channelSectionsWriter.test.ts`. Expected: FAIL — module not found.

- [ ] **Step 3: Implement the coordinator.** Create `src/lib/channelSectionsWriter.ts`:

```ts
import { applyMutation } from "./channelSectionsStore";
import type { ChannelSectionsStore } from "./channelSections";

export interface WriterDeps {
  read: () => Promise<unknown>;
  write: (content: Record<string, unknown>) => Promise<void>;
  currentUserId: () => string | null;
  debounceMs?: number;
  maxRetries?: number;
  backoffMs?: (attempt: number) => number;
  onError?: (e: unknown) => void;
}

type Mutation = (s: ChannelSectionsStore) => ChannelSectionsStore;

export function createChannelSectionsWriter(deps: WriterDeps) {
  const debounceMs = deps.debounceMs ?? 1000;
  const maxRetries = deps.maxRetries ?? 3;
  const backoffMs = deps.backoffMs ?? ((a: number) => a * 10);

  let buffer: { fn: Mutation; owner: string | null }[] = [];
  let waiters: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;

  function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
  }

  async function flush(): Promise<void> {
    if (running) {
      await running;
    } // one flush at a time
    if (buffer.length === 0) return;
    const batch = buffer;
    buffer = []; // take the batch atomically
    const batchWaiters = waiters;
    waiters = [];
    const owner = batch[0]?.owner ?? null;

    running = (async () => {
      let attempt = 0;
      for (;;) {
        if (deps.currentUserId() !== owner) return; // session fence (live), each attempt
        try {
          const raw = await deps.read(); // read-modify-write: fresh read EVERY attempt
          let cur: unknown = raw;
          let content: Record<string, unknown> | null = null;
          for (const item of batch) {
            const res = applyMutation(cur, item.fn);
            if (res.readOnly) return; // newer schema → drop, never overwrite
            cur = res.content;
            content = res.content;
          }
          if (content === null) return;
          if (deps.currentUserId() !== owner) return; // account switched during the read
          await deps.write(content);
          return;
        } catch (e) {
          attempt += 1;
          if (attempt > maxRetries) throw e; // exhausted → propagate to onError/reject
          await new Promise((r) => setTimeout(r, backoffMs(attempt)));
        }
      }
    })();

    try {
      await running;
      for (const w of batchWaiters) w.resolve();
    } catch (e) {
      deps.onError?.(e);
      for (const w of batchWaiters) w.reject(e);
    } finally {
      running = null;
      if (buffer.length > 0) schedule(); // drain anything enqueued mid-flush
    }
  }

  return {
    enqueue(fn: Mutation): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        buffer.push({ fn, owner: deps.currentUserId() });
        waiters.push({ resolve, reject });
        schedule();
      });
    },
    flush,
    pending(): number {
      return buffer.length;
    },
  };
}
```

- [ ] **Step 4: Run — expect PASS.** Run: `npm run test -- src/lib/channelSectionsWriter.test.ts`. Expected: all 6 PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/lib/channelSectionsWriter.ts src/lib/channelSectionsWriter.test.ts
git commit -m "feat: session-fenced serialized channel-sections write coordinator"
```

---

## Phase 5 — Hook / query integration

### Task 7: `useChannelSections` hook

**Files:**

- Create: `src/hooks/channels/useChannelSections.ts`
- Test: `src/hooks/channels/useChannelSections.test.tsx`

**Interfaces:**

- Produces:
  ```ts
  useChannelSections(): {
    store: ChannelSectionsStore;
    readOnly: boolean;
    createCategory(name: string): void;
    renameCategory(id: string, name: string): void;
    deleteCategory(id: string): void;
    reorderCategories(orderedIds: string[]): void;
    assign(roomId: string, categoryId: string): void;
    unassign(roomId: string): void;
  }
  ```
- Consumes: `useDataLayer()` (`src/data/data-layer-context.ts`), `QUERY_KEYS.channelSections`, `CHANNEL_SECTIONS_TYPE`, `decodeStore`, `createChannelSectionsWriter`, the pure mutations. Category ids are generated with `crypto.randomUUID()`.
- Consumed by: `ChannelsNav` (Task 11) and `channelDragReducer` callers (Task 14).

- [ ] **Step 1: Write the failing hook test.** Create `src/hooks/channels/useChannelSections.test.tsx` — render the hook against the in-memory data layer (existing test harness/provider), then:

```ts
it("creates a category and reads it back (persisted to account data)", async () => {
  const { result, layer } = renderChannelSectionsHook(); // helper: wraps in DataLayerProvider + QueryClientProvider over in-memory layer
  await waitFor(() => expect(result.current.store.categories).toEqual([]));
  act(() => result.current.createCategory("Team"));
  await waitFor(() => expect(result.current.store.categories.map((c) => c.name)).toEqual(["Team"]));
  const raw = await layer.getGlobalAccountData("us.teambespin.chat.channel_sections", undefined);
  expect((raw as any).categories[0].name).toBe("Team");
});

it("reflects a second-device write live via account_data.updated", async () => {
  const { result, layer } = renderChannelSectionsHook();
  await act(async () => {
    await layer.setGlobalAccountData("us.teambespin.chat.channel_sections", {
      version: 1,
      categories: [{ id: "x", name: "Remote", order: 0 }],
      assignments: {},
    });
  });
  await waitFor(() =>
    expect(result.current.store.categories.map((c) => c.name)).toEqual(["Remote"]),
  );
});
```

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/hooks/channels/useChannelSections.test.tsx`. Expected: FAIL — module not found.

- [ ] **Step 3: Implement the hook.** Create `src/hooks/channels/useChannelSections.ts`:

```ts
import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";
import { useMyUserId } from "../auth/useSession";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";
import {
  CHANNEL_SECTIONS_TYPE,
  type ChannelSectionsStore,
  createCategory,
  renameCategory,
  deleteCategory,
  reorderCategories,
  assign,
  unassign,
} from "../../lib/channelSections";
import { decodeStore } from "../../lib/channelSectionsStore";
import { createChannelSectionsWriter } from "../../lib/channelSectionsWriter";

export function useChannelSections() {
  const layer = useDataLayer();
  const queryClient = useQueryClient();
  const userId = useMyUserId(); // sync, cached current-user id
  const [error, setError] = useState<unknown>(null);

  // ref so the writer fences against the LIVE account, not one captured at creation
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  // account-SCOPED query key (spec: category state must not bleed across accounts)
  const key = [...QUERY_KEYS.channelSections, userId ?? "anon"] as const;

  const query = useQuery({
    queryKey: key,
    queryFn: () => layer.getGlobalAccountData(CHANNEL_SECTIONS_TYPE, userId ?? undefined),
    enabled: Boolean(userId),
    staleTime: STALE_TIMES.list,
  });

  const decoded = useMemo(() => decodeStore(query.data ?? null), [query.data]);

  const writer = useMemo(
    () =>
      createChannelSectionsWriter({
        read: () =>
          layer.getGlobalAccountData(CHANNEL_SECTIONS_TYPE, userIdRef.current ?? undefined),
        write: (content) =>
          layer.setGlobalAccountData(
            CHANNEL_SECTIONS_TYPE,
            content,
            userIdRef.current ?? undefined,
          ),
        currentUserId: () => userIdRef.current ?? null,
        onError: (e) => setError(e),
      }),
    [layer],
  );

  function run(fn: (s: ChannelSectionsStore) => ChannelSectionsStore): void {
    if (decoded.readOnly || !userId) return;
    setError(null);
    // optimistic patch of the account-scoped cache; router invalidation reconciles with the server
    queryClient.setQueryData(key, (prev: unknown) => {
      const cur = decodeStore(prev ?? null);
      return { ...cur.unknown, ...fn(cur.store) };
    });
    void writer.enqueue(fn).catch(() => {
      /* surfaced via onError */
    });
  }

  return {
    store: decoded.store,
    readOnly: decoded.readOnly,
    error,
    // id generated ONCE, outside the closure, so the optimistic id === the persisted id
    createCategory: (name: string) => {
      const id = crypto.randomUUID();
      run((s) => createCategory(s, id, name));
    },
    renameCategory: (id: string, name: string) => run((s) => renameCategory(s, id, name)),
    deleteCategory: (id: string) => run((s) => deleteCategory(s, id)),
    reorderCategories: (orderedIds: string[]) => run((s) => reorderCategories(s, orderedIds)),
    assign: (roomId: string, categoryId: string) => run((s) => assign(s, roomId, categoryId)),
    unassign: (roomId: string) => run((s) => unassign(s, roomId)),
  };
}
```

**Implementer notes (verified against the codebase):**

- `useMyUserId()` lives at `src/hooks/auth/useSession.ts` and returns the synchronous cached id. Confirm its exact return type (`string | null` vs `string | undefined`) and adapt the `?? undefined` / `?? "anon"` coalescing. The async `currentSession(): Promise<SessionDTO | null>` (`data-layer.ts:109`) is NOT usable here — do not call it.
- `getGlobalAccountData(type, expectedUserId?)` and `setGlobalAccountData(type, content, expectedUserId?)` both accept `expectedUserId` — always pass the current user id (session-binding guarantee).
- `QUERY_KEYS.channelSections` stays the static prefix `["channelSections"]` (shipped in Task 2). The hook appends `userId`, and the Task-2 router invalidation on the bare prefix matches every `["channelSections", <userId>]` query — **no change to `query.ts` is needed.**

- [ ] **Step 4: Run — expect PASS.** Run: `npm run test -- src/hooks/channels/useChannelSections.test.tsx`. Expected: PASS. If the live-update test flakes, verify Task 2's router subscription is installed in the test harness's `installDataLayerEventHandlers`.

- [ ] **Step 5: Commit.**

```bash
git add src/hooks/channels/useChannelSections.ts src/hooks/channels/useChannelSections.test.tsx
git commit -m "feat: useChannelSections hook (account-data query + writer mutations)"
```

---

## Phase 6 — Sidebar rendering + terminology

### Task 8: `UnreadBadge` dot-only mode

**Files:**

- Modify: `src/components/primitives/UnreadBadge.tsx:19` (props) + render (`:51-64`)
- Test: `src/components/primitives/UnreadBadge.test.tsx`

**Interfaces:**

- Produces: new optional prop `variant?: "count" | "dot"` (default `"count"`). In `"dot"` mode: render a small dot (no number) when `total > 0 && (highlight ?? 0) === 0`; still render the numeric `@N` mention pill when `highlight > 0`; render nothing when `total <= 0`. `"count"` mode is unchanged.

- [ ] **Step 1: Write failing tests.** Add to `UnreadBadge.test.tsx`:

```ts
it("dot mode renders a dot (no count) for unread without mentions", () => {
  render(<UnreadBadge total={5} variant="dot" />);
  expect(screen.getByLabelText("Unread")).toBeInTheDocument();
  expect(screen.queryByText("5")).toBeNull();
});
it("dot mode still shows the mention pill when highlighted", () => {
  render(<UnreadBadge total={5} highlight={2} variant="dot" />);
  expect(screen.getByLabelText("2 mentions")).toBeInTheDocument();
});
```

(Use the exact aria-label the implementation adopts; keep `"Unread"` for the dot and reuse the existing mention label wording from the current file.)

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/components/primitives/UnreadBadge.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement.** Add `variant` to the props type and, near the top of the render (after the `rendered.total <= 0` guard), branch: when `variant === "dot"` and no highlight, return `<span aria-label="Unread" className="inline-block h-2 w-2 rounded-full bg-primary" />`. Otherwise fall through to the existing pill. Keep the mention branch shared.

- [ ] **Step 4: Run — expect PASS.** Run: `npm run test -- src/components/primitives/UnreadBadge.test.tsx`. Expected: PASS (existing count tests still pass).

- [ ] **Step 5: Commit.**

```bash
git add src/components/primitives/UnreadBadge.tsx src/components/primitives/UnreadBadge.test.tsx
git commit -m "feat(ui): add dot-only mode to UnreadBadge"
```

### Task 9: Row leading glyph (join rule) + active highlight

**Files:**

- Modify: `src/components/rooms/RoomListView.tsx` — `RoomRowShell` (`:75-105`) and `RoomRow` (`:107-138`)
- Test: `src/components/rooms/RoomListView.test.tsx` (create if absent)

**Interfaces:**

- Produces: `RoomRowShell` gains `selected?: boolean` → sets `aria-current="true"` + a selected background class. `RoomListView` gains `selectedRoomId?: string | null` and threads it to the default `RoomRow`; `RoomRow` renders a leading glyph: the **`LockIcon`** SVG (from `src/components/primitives/icons.tsx`) when `room.joinRule === "invite"`, else a `#` text glyph. **No emoji.** The glyph sits in an `aria-hidden` span carrying the meaning via a `title` (`"Invite-only channel"` vs `"Public channel"`). `RoomRow` accepts `selected?: boolean`.

- [ ] **Step 1: Write failing tests.** Create `RoomListView.test.tsx`:

```ts
it("renders a lock for invite-only channels and # otherwise", () => {
  render(<RoomRow room={roomFixture({ joinRule: "invite" })} onSelect={() => {}} />);
  expect(screen.getByTitle("Invite-only channel")).toBeInTheDocument();
  cleanup();
  render(<RoomRow room={roomFixture({ joinRule: "public" })} onSelect={() => {}} />);
  expect(screen.getByTitle("Public channel")).toBeInTheDocument();
});
it("marks the active row with aria-current", () => {
  render(<RoomListView items={[roomFixture({ id: "!a" })]} onSelect={() => {}} selectedRoomId="!a" />);
  expect(screen.getByRole("button")).toHaveAttribute("aria-current", "true");
});
```

(Export `RoomRow` for the test, or test through `RoomListView` with `renderRow`. `roomFixture` = a local factory returning a full `RoomDTO` incl. the new `joinRule`.)

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/components/rooms/RoomListView.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement.** Thread `selected` into `RoomRowShell` (add `aria-current={selected ? "true" : undefined}` and a `${selected ? "bg-surface-muted" : ""}` class on the button); add `selectedRoomId` to `RoomListView` props and pass `selected={room.id === selectedRoomId}` into the default `RoomRow`; in `RoomRow`, before the avatar, render the leading glyph span keyed on `room.joinRule === "invite"`.

- [ ] **Step 4: Run — expect PASS.** Run: `npm run test -- src/components/rooms/RoomListView.test.tsx`. Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/components/rooms/RoomListView.tsx src/components/rooms/RoomListView.test.tsx
git commit -m "feat(ui): join-rule leading glyph + active-row highlight on channel rows"
```

### Task 10: `CategorySection` component

**Files:**

- Create: `src/components/rooms/CategorySection.tsx`
- Test: `src/components/rooms/CategorySection.test.tsx`

**Interfaces:**

- Produces:

  ```ts
  interface CategorySectionProps {
    id: string; // category id, or "__uncategorized__" for the catch-all
    title: string;
    collapsed: boolean;
    onToggleCollapse: () => void;
    onAddChannel: () => void; // quick-add into THIS category
    onRename?: (name: string) => void; // absent on catch-all
    onDelete?: () => void; // absent on catch-all
    onMoveUp?: () => void; // keyboard reorder
    onMoveDown?: () => void;
    dragHandleProps?: React.HTMLAttributes<HTMLElement>; // supplied by dnd-kit in Task 14
    children: React.ReactNode;
  }
  ```

  Generalizes `ConversationSection` (`src/components/rooms/ConversationSection.tsx`): same header/collapse/action-button skeleton, plus a `⋮` menu (rename / delete / move up / move down) that only shows the handlers it's given. The catch-all passes no rename/delete/move handlers, so the menu collapses to just the quick-add "+".

- [ ] **Step 1: Write failing tests.** Create `CategorySection.test.tsx` — assert: renders title + children when expanded; hides children when collapsed; the `⋮` menu invokes `onRename`/`onDelete`/`onMoveUp`/`onMoveDown`; the `+` invokes `onAddChannel`; a catch-all instance (no rename/delete/move) shows no destructive menu items. Use `userEvent` per house style.

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/components/rooms/CategorySection.test.tsx`. Expected: FAIL — module not found.

- [ ] **Step 3: Implement `CategorySection`** using the existing `ConversationSection` markup as the base (copy its `<section>`/`<h2>`/collapse-button/action-button structure verbatim, then add the `dragHandleProps` spread on the header and a `⋮` menu built from whichever of `onRename/onDelete/onMoveUp/onMoveDown` are defined). Keep collapse controlled by the caller.

- [ ] **Step 4: Run — expect PASS.** Run: `npm run test -- src/components/rooms/CategorySection.test.tsx`. Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/components/rooms/CategorySection.tsx src/components/rooms/CategorySection.test.tsx
git commit -m "feat(ui): CategorySection (collapsible category with quick-add + menu)"
```

### Task 11: `ChannelsNav` — compose categories + catch-all + DMs; wire into Shell

**Files:**

- Create: `src/components/rooms/ChannelsNav.tsx`
- Modify: `src/components/Shell.tsx:296-335` (replace the Home block), thread `selectedRoomId` (`:63`, `openRoom` at `:138`)
- Test: `src/components/rooms/ChannelsNav.test.tsx`

**Interfaces:**

- Produces: `ChannelsNav({ onSelect, filter, selectedRoomId }: { onSelect: (id: string) => void; filter: string; selectedRoomId: string | null })`. Reads `useRooms({ isDm: false })` + `useChannelSections()`, calls `groupChannels(store, rooms, "recent")`, renders one `CategorySection` per category (collapse state local `useState<Record<string, boolean>>`), then the `"__uncategorized__"` catch-all titled **"Channels"**. Passes `selectedRoomId` into every `RoomListView`. (The DM section stays in `Shell` below `ChannelsNav`.)
- **Full category CRUD wiring (this is the executable part Codex flagged as missing):**
  - **Create:** ChannelsNav renders a "New category" control at the bottom of the category block — a button that reveals an inline `<input>` (same self-contained pattern as `CategorySection`'s rename); Enter calls `channels.createCategory(name)`; Escape cancels. No separate dialog.
  - **Rename / Delete / Move:** wire each `CategorySection`'s callbacks — `onRename={(name) => channels.renameCategory(cat.id, name)}`, `onDelete={() => channels.deleteCategory(cat.id)}`, `onMoveUp/onMoveDown={() => channels.reorderCategories(<orderedIds with cat.id swapped one slot>)}`. (CategorySection already hosts the inline rename UI from Task 10, so `onRename` receives a finished string.)
  - **Quick-add into a category:** ChannelsNav OWNS an add-channel dialog and a `pendingCategoryId` state. `CategorySection.onAddChannel` sets `pendingCategoryId = cat.id` (or `null` for the catch-all) and opens the dialog. Reuse the existing add-channel flow component (`RoomAddPanel`, `src/components/rooms/RoomAddPanel.tsx`, which resolves with a created/joined **roomId**) inside the app's `Dialog` primitive (mirror how `Shell.tsx:~409` renders its add dialog — read that usage for the exact `Dialog`/`RoomAddPanel` props and the `onCreated`/`onSelect` callback name). On resolve with `roomId`: if `pendingCategoryId` is a real category id, call `channels.assign(roomId, pendingCategoryId)`; then `onSelect(roomId)`; then close the dialog and clear `pendingCategoryId`. The catch-all add resolves with no `assign`.
- Consumes: `useChannelSections` (Task 7 — `createCategory`/`renameCategory`/`deleteCategory`/`reorderCategories`/`assign`), `groupChannels` (Task 4), `RoomListView` + `selectedRoomId` (Task 9), `CategorySection` (Task 10), `RoomAddPanel` + the `Dialog` primitive (existing).

- [ ] **Step 1: Write failing tests.** Create `ChannelsNav.test.tsx` against the in-memory layer with a seeded category + one assigned and one unassigned room: assert the assigned room renders under the category, the unassigned under "Channels", and the active row (matching `selectedRoomId`) has `aria-current`.

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/components/rooms/ChannelsNav.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement `ChannelsNav`** per the interface above (no DnD yet — Task 14 adds the context). Render categories via `groupChannels`; each `CategorySection`'s children = a `RoomListView` fed that category's rooms with `renderRow` producing `RoomRow`s (so leading glyph + active highlight apply).

- [ ] **Step 4: Wire into Shell.** In `src/components/Shell.tsx`, replace the `filteredRooms` `ConversationSection`/`RoomList` block (`:319-332`) with `<ChannelsNav onSelect={openRoom} filter={filter} selectedRoomId={selectedRoomId} />`. Keep the "Direct messages" section as-is (ChannelsNav renders DMs itself only if you move them in; to minimize churn, KEEP the existing DM `ConversationSection` in Shell and have `ChannelsNav` render categories + catch-all only). Decision: **ChannelsNav renders categories + catch-all; the DM section stays in Shell** — simpler diff, matches spec ("DMs kept below channels"). Update the test in Step 1 accordingly.

- [ ] **Step 5: Run — expect PASS + typecheck.** Run: `npm run test -- src/components/rooms/ChannelsNav.test.tsx` and `npm run typecheck`. Expected: PASS.

- [ ] **Step 6: Commit.**

```bash
git add src/components/rooms/ChannelsNav.tsx src/components/Shell.tsx src/components/rooms/ChannelsNav.test.tsx
git commit -m "feat(ui): ChannelsNav categorized channel list wired into Shell"
```

### Task 12: Terminology sweep — "Rooms" → "Channels" + `#`

**Files (exact strings from the exploration):**

- Modify: `src/components/Shell.tsx:259,260` (filter placeholder/aria for the space branch stays "rooms"? NO — the Home branch already says "conversations"; leave the space-scoped "Filter rooms…" since Spaces contain rooms — **do not change the space-branch strings**), `:321` (`title="Rooms"` → `"Channels"`), `:322` (`actionLabel="Add room"` → `"Add channel"`), `:409` (dialog title `"Add room"` → `"Add channel"`)
- Modify: `src/components/rooms/RoomList.tsx:34,35,38,39` ("rooms" → "channels")
- Modify: `src/components/rooms/NewRoomForm.tsx:24,25` ("Room name"→"Channel name", "Create room"→"Create channel")
- Modify: `src/components/rooms/RoomSearch.tsx:15` (`noun="room"` → `noun="channel"`) **and** `src/components/rooms/DirectorySearch.tsx` — the `Noun` type is `"room" | "space"` (`:39`); a bare `noun="channel"` is a TYPE ERROR. Widen `Noun` to include `"channel"` and handle it in every branch that maps `"room"` (`:103`, `:197`) plus the fallback copy (`:68,69,120`) so `"channel"` yields "Search channels…" / "Couldn't search channels".
- Modify: `src/components/rooms/InvitesList.tsx:70` (`"Room invite"` → `"Channel invite"`)
- Test: `src/components/rooms/terminology.test.tsx` (new guard)

**Interfaces:** copy-only. Do NOT touch identifiers, type names, event types, matrix API strings, `RoomDTO`, `isSpace`, the `<Badge>Space</Badge>`, or any "Direct messages"/"Spaces" string. Leave the **space-scoped** filter strings (`Shell.tsx:259-260` ternary's space branch) unchanged — those describe rooms inside a Space and are out of the Home rail's scope.

- [ ] **Step 1: Write the guard test.** Create `terminology.test.tsx`: render `ChannelsNav` (Home) and the add dialog, assert `screen.queryByText(/\bRooms?\b/)` is null within the Home rail, and assert "Channels" + "Direct messages" are present. Also assert the create form shows "Create channel".

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/components/rooms/terminology.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Apply the copy edits** at the exact lines above. For `DirectorySearch.tsx` the visible strings derive from `RoomSearch.tsx:15`'s `noun`, so changing `noun` to `"channel"` cascades to "Search channels…" etc. — verify no hardcoded "room" remains in `DirectorySearch.tsx:68,69,120`.

- [ ] **Step 4: Run — expect PASS + full suite.** Run: `npm run test -- src/components/rooms/terminology.test.tsx` (PASS), then `npm run test` (no regressions in other room tests — update any test asserting the old "Rooms"/"Add room" copy).

- [ ] **Step 5: Commit.**

```bash
git add src/components/Shell.tsx src/components/rooms/RoomList.tsx src/components/rooms/NewRoomForm.tsx src/components/rooms/RoomSearch.tsx src/components/rooms/InvitesList.tsx src/components/rooms/terminology.test.tsx
git commit -m "feat(ui): Rooms → Channels terminology sweep (copy only)"
```

---

## Phase 7 — Pointer + keyboard organization

### Task 13: dnd-kit deps + pure `handleDragEnd` reducer

**Files:**

- Modify: `package.json` (deps)
- Create: `src/components/rooms/channelDragReducer.ts`
- Test: `src/components/rooms/channelDragReducer.test.ts`

**Interfaces:**

- Produces:

  ```ts
  type DragIntent =
    | { kind: "assign"; roomId: string; categoryId: string }
    | { kind: "unassign"; roomId: string }
    | { kind: "reorderCategories"; orderedIds: string[] }
    | { kind: "noop" };
  // dnd-kit ids: rows = `room:<roomId>`, category droppables = `cat:<categoryId>`,
  // the catch-all droppable = `cat:__uncategorized__`, category headers (sortable) = `cathdr:<categoryId>`.
  interpretDragEnd(active: string, over: string | null, orderedCategoryIds: string[]): DragIntent
  ```

  Pure — maps a dnd-kit `{active.id, over.id}` pair to a `DragIntent`; the component (Task 14) translates the intent into `useChannelSections` calls. Reordering computes the new ordered id list via array move.

- [ ] **Step 1: Add deps.** Run: `npm install @dnd-kit/core @dnd-kit/sortable @dnd-kit/utilities`. Verify they land in `package.json` dependencies (not dev).

- [ ] **Step 2: Write failing reducer tests.** Create `channelDragReducer.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { interpretDragEnd } from "./channelDragReducer";

describe("interpretDragEnd", () => {
  it("row onto a category => assign", () => {
    expect(interpretDragEnd("room:!r1", "cat:c1", ["c1"])).toEqual({
      kind: "assign",
      roomId: "!r1",
      categoryId: "c1",
    });
  });
  it("row onto the catch-all => unassign", () => {
    expect(interpretDragEnd("room:!r1", "cat:__uncategorized__", [])).toEqual({
      kind: "unassign",
      roomId: "!r1",
    });
  });
  it("category header past another => reorderCategories", () => {
    expect(interpretDragEnd("cathdr:c2", "cathdr:c1", ["c1", "c2"])).toEqual({
      kind: "reorderCategories",
      orderedIds: ["c2", "c1"],
    });
  });
  it("no over target => noop", () => {
    expect(interpretDragEnd("room:!r1", null, [])).toEqual({ kind: "noop" });
  });
});
```

- [ ] **Step 3: Run — expect FAIL.** Run: `npm run test -- src/components/rooms/channelDragReducer.test.ts`. Expected: FAIL.

- [ ] **Step 4: Implement `interpretDragEnd`** — parse the `type:id` prefixes, branch on `active`/`over` kinds, and for header-over-header compute the moved order with an array-move on `orderedCategoryIds`.

- [ ] **Step 5: Run — expect PASS.** Run: `npm run test -- src/components/rooms/channelDragReducer.test.ts`. Expected: PASS.

- [ ] **Step 6: Commit.**

```bash
git add package.json package-lock.json src/components/rooms/channelDragReducer.ts src/components/rooms/channelDragReducer.test.ts
git commit -m "feat: dnd-kit deps + pure channel drag-intent reducer"
```

### Task 14: Wire the DnD context (Pointer + Keyboard sensors) into `ChannelsNav`

**Files:**

- Modify: `src/components/rooms/ChannelsNav.tsx`
- Test: `src/components/rooms/ChannelsNav.dnd.test.tsx`

**Interfaces:**

- Produces: `ChannelsNav` wraps its category block in a `DndContext` with:
  - **Sensors:** `useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }))`. The `sortableKeyboardCoordinates` (from `@dnd-kit/sortable`) is REQUIRED for the Space/Arrow/Space keyboard reorder to work — a bare `KeyboardSensor` will not move sortable items.
  - **Sortable category headers:** the category headers list is wrapped in a `SortableContext` (`items = orderedCategoryIds.map(id => \`cathdr:${id}\`)`, `strategy = verticalListSortingStrategy`). Each `CategorySection` header uses `useSortable({ id: \`cathdr:${cat.id}\` })`, feeding its `attributes`+`listeners`into`CategorySection.dragHandleProps`and applying`transform`/`transition`via`CSS.Transform.toString`from`@dnd-kit/utilities`.
  - **Row draggables + category droppables:** rows are `useDraggable` (`room:<id>`); each category body + the catch-all are `useDroppable` (`cat:<id>` / `cat:__uncategorized__`).
  - **Drag overlay:** a `<DragOverlay>` renders a preview of the item being dragged (the row or the category header) so the moved item is visible mid-drag (spec §3 requires it). Track the active drag item id in `onDragStart`, clear it in `onDragEnd`/`onDragCancel`.
  - **Dispatch:** `onDragEnd` calls `interpretDragEnd(String(active.id), over ? String(over.id) : null, orderedCategoryIds)` and dispatches the returned intent to `useChannelSections` (`assign` / `unassign` / `reorderCategories`); `noop` does nothing.
- Consumes: `interpretDragEnd` (Task 13), `useChannelSections` (Task 7), dnd-kit.

- [ ] **Step 1: Write the failing test (reducer-integration, not pointer sim).** Create `ChannelsNav.dnd.test.tsx` — because jsdom has no layout, do NOT simulate pointer drags. Instead render `ChannelsNav`, grab its `onDragEnd` via a test seam (export a small `dispatchDragIntent(intent, sections)` helper the component uses, and unit-test that a `{kind:"assign"}` intent calls `sections.assign`). Assert each intent maps to the right `useChannelSections` call by spying on the hook (mock `useChannelSections`).

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/components/rooms/ChannelsNav.dnd.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement** the `DndContext` + sensors + `useSortable`/`useDraggable`/`useDroppable` wiring and the `dispatchDragIntent` seam.

- [ ] **Step 4: Run — expect PASS + typecheck.** Run: `npm run test -- src/components/rooms/ChannelsNav.dnd.test.tsx`, `npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/components/rooms/ChannelsNav.tsx src/components/rooms/ChannelsNav.dnd.test.tsx
git commit -m "feat(ui): dnd-kit pointer+keyboard organization in ChannelsNav"
```

### Task 15: "Move to category" menu (keyboard/non-drag path)

**Files:**

- Modify: `src/components/rooms/RoomListView.tsx` (row gets an optional `onMoveToCategory` menu) or a small `ChannelRowMenu.tsx` (create) rendered by `ChannelsNav`'s `renderRow`
- Modify: `src/components/rooms/ChannelsNav.tsx` (supply the menu with the category list + `assign`/`unassign`)
- Test: `src/components/rooms/ChannelRowMenu.test.tsx`

**Interfaces:**

- Produces: a per-row `⋮` "Move to category ▸" submenu listing every category **plus "Channels"** (catch-all). Selecting a category calls `assign(roomId, categoryId)`; selecting "Channels" calls `unassign(roomId)`. Fully keyboard-operable (roving focus / `userEvent.keyboard`). This is the keyboard user's cross-category path (drag also works, but header move-up/down can't cross categories).
- Category headers' "Move up/down" (from Task 10's `CategorySection` menu) call `reorderCategories` with the adjacent-swapped id list.

- [ ] **Step 1: Write failing tests.** Create `ChannelRowMenu.test.tsx` — render the menu with two categories + a room, drive it with `userEvent.keyboard`, assert selecting "Ops" calls `assign(roomId, "ops")` and selecting "Channels" calls `unassign(roomId)`. Add a `CategorySection` test that "Move up" calls `reorderCategories` with swapped ids.

- [ ] **Step 2: Run — expect FAIL.** Run: `npm run test -- src/components/rooms/ChannelRowMenu.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement** the row menu component + wire `onMoveUp`/`onMoveDown` in `ChannelsNav` to compute swapped orders and call `reorderCategories`.

- [ ] **Step 4: Run — expect PASS.** Run: `npm run test -- src/components/rooms/ChannelRowMenu.test.tsx`. Expected: PASS.

- [ ] **Step 5: Commit.**

```bash
git add src/components/rooms/ChannelRowMenu.tsx src/components/rooms/RoomListView.tsx src/components/rooms/ChannelsNav.tsx src/components/rooms/ChannelRowMenu.test.tsx src/components/rooms/CategorySection.test.tsx
git commit -m "feat(ui): keyboard Move-to-category menu + category move up/down"
```

---

## Phase 8 — Browser-level accessibility + DnD verification

### Task 16: Playwright keyboard/a11y spec (seeded in-memory, backend-free)

**Files:**

- Create: `e2e/org-sidebar.spec.ts`
- Modify: `playwright.config.ts` — the `flows` project's file glob matches only `flows|admin|timeline` (~:40); add `org-sidebar` or the spec **silently never runs**. Confirm the exact `testMatch`/`grep` mechanism in the file and extend it.
- Modify: `src/data/e2e/e2e-data-layer.ts` (~:144) — the seed has only public rooms; add ONE **invite-only** room so the lock glyph is assertable. `InMemoryDataLayerSeed` has no account-data seed field, so categories are **created through the UI** in the test, not seeded.
- Reference: existing `e2e/flows.spec.ts` for the seeded-login/bootstrap pattern (`VITE_E2E=1` seeded InMemory at :5174, backend-free).

**Interfaces:**

- Verifies in a real browser: (a) the Home rail shows "Channels" + "Direct messages", not "Rooms"; (b) the invite-only seed row shows its lock affordance (`getByTitle("Invite-only channel")`); (c) **organization works end-to-end from the UI** — create a category via the "New category" control, then move a channel into it via the row's "Move to category" menu (keyboard-drivable), and assert it persisted (the row now renders under that category after a reload/re-query); (d) `aria-current` marks the open channel. A keyboard drag-reorder of category headers (Space/Arrow/Space via the dnd-kit keyboard sensor) is a **best-effort** step. This is the one place real-browser interaction is exercised (jsdom can't).

- [ ] **Step 1: Wire discovery + seed.** Add `org-sidebar` to the `flows` project's file glob in `playwright.config.ts` (~:40). Add one invite-only room to `src/data/e2e/e2e-data-layer.ts` (~:144). Create a stub `e2e/org-sidebar.spec.ts` with a single `test("collected", () => {})` and run `npm run e2e -- org-sidebar` — confirm it is COLLECTED (not "no tests found") before writing real assertions.

- [ ] **Step 2: Write the spec.** Flesh out `e2e/org-sidebar.spec.ts` following `flows.spec.ts`'s bootstrap; assert (a)–(d). Use `getByRole`/`getByTitle`. Drive category creation + the "Move to category" menu with keyboard/click. For the best-effort header reorder, focus the header and drive Space/Arrow/Space.

- [ ] **Step 3: Run.** Run: `npm run e2e -- org-sidebar`. Expected: PASS (Chromium). If the keyboard drag-reorder is environment-flaky, wrap it in a `test.step` and keep (a)/(b)/(c)/(d) as the hard assertions; `log`/comment any skipped sub-step (never silently drop coverage).

- [ ] **Step 4: Commit.**

```bash
git add e2e/org-sidebar.spec.ts
git commit -m "test(e2e): org-sidebar keyboard organization + a11y verification"
```

---

## Phase 9 — Full gates

### Task 17: Green the whole gate matrix

**Files:** none new — this task fixes fallout from the full gate run.

- [ ] **Step 1: TypeScript gates.** Run in order: `npm run lint`, `npm run typecheck`, `npm run test:coverage`, `npm run build`. Fix any lint/type/test/coverage-floor failures. (Coverage floor is 80% — the pure store/writer/reducer tests should carry the new code; add targeted tests for any file under the floor.)
- [ ] **Step 2: Parity + hygiene.** Run: `npm run test -- src/data/tauri/dto-parity.test.ts`, `npm run format:check`, `npm run deadcode`. Fix drift (e.g. run `npm run format` if `format:check` fails; resolve any knip dead-export report for the new files).
- [ ] **Step 3: Rust gates.** Run in `src-tauri/`: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`. Fix any fallout from Task 3.
- [ ] **Step 4: Final full run.** Re-run `npm run lint && npm run typecheck && npm run test:coverage && npm run build` and the three `cargo` gates once more — all green.
- [ ] **Step 5: Commit.**

```bash
git add -A
git commit -m "chore: green full TS + Rust + parity + hygiene gates for org sidebar"
```

---

## Self-Review

**Spec coverage:**

- Category model → Tasks 4, 5. Persistence (existing get/set, inline blob) → Task 7. Live cross-device (contract + web + Rust + in-memory) → Tasks 2, 3. Write protocol (§1a) → Tasks 5, 6. `#`/lock by join rule → Tasks 1, 9. Unread dot vs mention → Task 8. Active highlight → Task 9. Fixed `recent` sort (alpha helper, no UI) → Task 4. Category groups + catch-all + delete-unassigns + quick-add-into-category → Tasks 4, 10, 11. Drag (assign/unassign/reorder) → Tasks 13, 14. Keyboard sensor + Move-to-category → Tasks 14, 15. Terminology sweep → Task 12. Component boundaries → matches File Structure. Testing section → Tasks map 1:1 (pure store, write protocol at writer layer, hook live-update, drag+keyboard, iconography table, optional e2e). Deferred items (muted, sort toggle, top surfaces, per-Space) → explicitly excluded in Global Constraints. **No gaps.**

**Placeholder scan:** every code step carries real code; no TBD/TODO. The one flagged unknown (data-layer current-user-id accessor in Task 7) is called out explicitly with a grep instruction and the exact adaptation, not left vague.

**Type consistency:** `ChannelSectionsStore`/`ChannelCategory`/`CHANNEL_SECTIONS_TYPE` defined in Task 4, used identically in 5/6/7. `applyMutation`/`decodeStore` signatures defined in Task 5, consumed verbatim in 6/7. `WriterDeps`/`createChannelSectionsWriter` in Task 6, used in Task 7. `interpretDragEnd` id scheme (`room:`/`cat:`/`cathdr:`/`__uncategorized__`) consistent across Tasks 13/14/15. `RoomDTO.joinRule` union identical to the detail union in Task 1 and consumed in Task 9. `account_data.updated` variant shape identical across Tasks 2/3.
