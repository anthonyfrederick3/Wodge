# Org-style sidebar (Buzz-style navigation) — design

**Status:** design · 2026-08-03 · sub-project #1 of the "make Chat feel like a
work/org chat app" effort (#2 is the PIN-based encryption setup, separate spec).

**Goal:** Restructure Chat's conversation rail so it reads like a workspace
(Slack/Mattermost/**Buzz** class) rather than a personal messenger — the driving
complaint being that a flat "Direct messages / Rooms" list feels like a texting
app. We mirror **Buzz** (Block's `block/buzz`; local clone at
`~/Documents/projects/buzz`, Tauri 2 + React 19 — our exact stack), whose desktop
sidebar is the reference.

**Reference:** Buzz's `desktop/src/features/sidebar/ui/AppSidebar.tsx` and
`features/sidebar/lib/useChannelSections.ts` are the models. Its category store
is an encrypted per-user Nostr account-data blob (kind 30078, whole-blob LWW);
we build the Matrix analog.

## Decisions (locked with stakeholder)

1. **Terminology: "Channels" only.** Rename user-facing "Rooms" → **"Channels"**
   with a `#` prefix. Keep "Spaces" (Matrix-standard; already our SpaceRail =
   Buzz's community rail). "Direct messages" stays.
2. **Categories organize Home.** Categories group the whole channel list at
   **Home** (across all joined non-DM rooms). A selected Space still scopes to
   that space's rooms (categories are a Home-level concern in v1). No "you're
   always inside a community" restructure — Chat's Home aggregate stays.
3. **Client-side categories via Matrix account data.** A per-user account-data
   blob holds category definitions + order + channel→category assignments. Drag
   writes it; it syncs across the user's devices. **No backend/relay change.**

## What we are building

Chat is already Buzz-shaped at the top level: **SpaceRail** (far-left icon rail,
Home + spaces + add) = Buzz's community rail; the **conversation `<nav>`** =
Buzz's sidebar body; **AccountMenu** (bottom) = Buzz's identity block. The gap is
organization + terminology inside the conversation rail. This spec changes only
the conversation rail's Home view; SpaceRail, AccountMenu, and the room pane are
untouched (beyond terminology).

### 1. Category model (the core new unit)

A self-contained store, mirroring Buzz's `ChannelSectionStore`:

```ts
interface ChannelCategory {
  id: string;
  name: string;
  order: number;
}
interface ChannelSectionsStore {
  version: 1; // schema version — drives the forward-compat gate (see Write protocol)
  categories: ChannelCategory[]; // user's named groups, each with an order
  assignments: Record<string /*roomId*/, string /*categoryId*/>; // a channel is in ≤1 category
}
```

- A channel is in **exactly one** category or none (→ the catch-all "Channels"
  group). Flat assignment map, exactly like Buzz.
- **Within a category, no manual per-channel order.** v1 sorts every category by
  a single fixed **`recent`** order (`lastActivityTs` desc) — **no per-category
  mode field on `ChannelCategory`, and no toggle UI** (deferred, see Scope). The
  pure sort helper also implements `alpha` (by `name`) so the deferred toggle is
  a UI-only follow-up, but nothing about sort is persisted in the store in v1.
- **Categories themselves have a manual `order`** (drag-reorderable).

**Persistence:** a Matrix account-data event, type
`us.teambespin.chat.channel_sections` (namespaced), content = the store JSON.
The generic per-user account-data get/set **already exists** across all three
data layers (`getGlobalAccountData` / `setGlobalAccountData`, added for the board
asset library — `src/board/asset-library.ts` is the template); the small blob is
stored **inline** (no media-pointer indirection). So reads/writes need **no
contract change**. Read on load, written (debounced ~1–2s) on every mutation via
the write protocol below.

**Live cross-device updates require a contract change** — the only new
data-layer plumbing in v1. Today `DataLayerEvent`
(`packages/contracts/src/events.ts`) has **no account-data variant**, and the
native (Tauri) bridge syncs only _room_ account data, not _global_ account data.
So a naive "the sync event invalidates the query" is **web-only**: on desktop a
second device would refresh only on remount/refetch. v1 closes this by adding an
`account_data.updated { eventType }` variant emitted from **all three** layers —
web (`ClientEvent.AccountData` in the SDK bridge), native (a Rust-side global
account-data sync + emit), and in-memory (`setGlobalAccountData` write) — and a
router subscription (`src/lib/query.ts`) that invalidates the `channelSections`
query when `eventType` matches. The native emit is a real Rust addition and is in
scope precisely because without it desktop live-update silently degrades.

This is the Matrix analog of Buzz's kind-30078 blob; unlike Buzz we do **not**
encrypt the blob in v1 (category names are low-sensitivity; revisit if needed).

### 1a. Write protocol & concurrency

Account data has **no server-side merge or compare-and-swap**, so a naive
debounced whole-blob write races a local edit, an incoming remote update, and an
in-flight PUT against one another. The store follows the asset library's
read-before-write discipline (`asset-library.ts:159-212`):

- **Serialized, fenced writes.** One in-flight write at a time (a single write
  queue); each write is fenced to the current account/session — a write that
  resolves _after_ an account switch is dropped, never applied to the new account
  (query key already includes the user id).
- **Read-modify-write, not blind overwrite.** Each mutation re-reads the latest
  stored blob, applies the pure store transform onto it, then writes. A remote
  `account_data.updated` arriving while a write is pending **re-bases** the
  pending mutation onto the freshly-read blob before it goes out.
- **Preserve unknown fields.** The transform copies through keys it doesn't
  recognize, so a newer client's additions survive an older client's write.
- **Version gate = read-only on the future.** If the stored `version` is greater
  than the client knows, it renders read-only and **does not write** — an older
  client can never erase a newer client's data.
- **Bounded retry.** A failed write retries with backoff a small fixed number of
  times, then surfaces a non-destructive error and keeps the optimistic local
  state; it never re-pushes a known-stale blob.

So "last write wins" applies **only** at the whole-request tiebreak between two
genuinely-simultaneous devices; within a device every write is read-modify-write
and field-preserving — not a blind LWW blob replace. (This resolves the earlier
LWW-vs-merge ambiguity: the "merge" is the read-modify-write step; LWW is just the
final tiebreak.)

### 2. Conversation rail — Home view

Replace the two flat sections (Direct messages, Rooms) with, top to bottom:

1. **(later) top surfaces** — deferred (see Scope). No Inbox/Agents in v1.
2. **Category groups** — one collapsible `CategorySection` per category (in
   `order`), each listing its assigned channels; a per-section "+" that adds a
   channel **into this category** (new/added channels are assigned to it on
   create) and a `⋮` menu (rename / delete / move up-down as the non-drag reorder
   fallback). **Deleting a category unassigns its channels** — they fall back to
   the "Channels" catch-all; a category delete never deletes a channel. Collapse
   state is **local UI state**, not persisted (matches Buzz).
3. **"Channels" catch-all** — a `CategorySection` for unassigned channels;
   quick action = "Add channel". Always present.
4. **Direct messages** — unchanged section (`DmList`), kept below channels.

Rows keep the existing room-row component (`RoomRow`/`DmRow` in
`RoomListView.tsx`/`DmList.tsx`) but adopt **Buzz iconography** — grounded in the
current code (none of this exists yet; room type shows only as trailing
"Space"/"E2EE" text badges):

- **`#` / lock leading glyph** — add a leading `#` for open channels and a
  **lock** for **invite-only** ones. Privacy here means the room's **join rule**,
  not encryption: the two are independent (a public room can be encrypted; an
  invite-only room can be plaintext), so the lock is driven off the **join rule**,
  **not** `encryption.kind`. `RoomDTO` carries no join rule today (it's only on
  `RoomDetailDTO`) — v1 adds a `joinRule` (or derived `visibility`) field to the
  **list** DTO, populated from room state in all three data layers. Lock **only**
  for `invite`; `public`, `restricted`, and `knock` stay neutral (`#`, no lock) —
  we never mislabel a knock/restricted room "private". Encryption keeps its
  existing separate trailing "E2EE" badge. (No leading icon exists today.)
- **Unread dot vs mention badge** — `UnreadBadge` is always a count pill today;
  add a **dot-only mode**: a small dot when `unread.total > 0 &&
unread.highlight === 0`, keeping the numeric `@N` mention pill when
  `highlight > 0`.
- **Active-channel highlight** — rows have **no selected state today**
  (selection lives only in `Shell.selectedRoomId`, never threaded down). Pass
  `selectedRoomId` into the rows and highlight the active one (Buzz's `isActive`).
- **Unread rows** `font-semibold` (non-active).
- **Sort within a category**: v1 uses a single fixed **`recent`** order
  (`lastActivityTs` desc) — a new client-side sort (the Home lists are unsorted
  today). The pure helper also implements `alpha` (by `name`) for the deferred
  per-category toggle, but v1 exposes no sort UI and persists no sort mode.

**Muted dimming is DEFERRED** — `RoomDTO` has **no `muted` field**; surfacing
mute needs a data-layer read (Matrix push rules / `m.tag`) plus a DTO field.
Out of v1 (see Deferred).

### 3. Drag-to-organize (dnd-kit)

Add **dnd-kit** (`@dnd-kit/core` + `@dnd-kit/sortable` + `@dnd-kit/utilities`) —
no DnD lib exists in Chat today. One DnD context over the category block:

- **Drag a channel row → onto a category body** ⇒ `assign(roomId, categoryId)`.
- **Drag a channel row → onto the "Channels" catch-all** ⇒ `unassign(roomId)`.
- **Drag a category header → past another** ⇒ reorder categories (`arrayMove` on
  ids → renumber `order`).
- **PointerSensor** (~6px activation distance so a click still selects the
  channel) **and `KeyboardSensor`**, so the whole reorder/assign flow is operable
  from the keyboard; drag overlay for the moved item.
- **Keyboard/non-drag organization path.** Category headers keep "Move up/down"
  menu items (reorder categories without a drag). Every **channel row** gets a
  **"Move to category ▸"** submenu listing all categories **plus "Channels"** (the
  catch-all) — this is how a keyboard-only user reassigns a channel, since header
  move-up/down can't cross categories. Both routes call the same store mutations.

Each drop calls a store mutation → account-data write (debounced) → optimistic
local update. Exactly Buzz's `SidebarDnd.tsx` `handleDragEnd` shape.

### 4. Terminology sweep

User-facing "Room(s)" → "Channel(s)" in the conversation rail, add/create flows,
headers, and empty states (grep-driven, scoped to copy — not identifiers, event
types, or the Matrix data layer). `#` prefix on channel rows/headers. "Spaces"
and "Direct messages" unchanged.

## Component boundaries

- `lib/channelSections.ts` — the store type + pure helpers (create/rename/delete/
  reorder category, assign/unassign, group-rooms-by-category, sort-within). Pure,
  unit-testable, no React/Matrix.
- `hooks/useChannelSections.ts` — reads the account-data blob (query), exposes
  the mutations (each writes the blob, debounced), subscribes to live updates.
- data-layer: account-data get/set **already exist** (reuse as-is). New: the
  `account_data.updated` event variant in `packages/contracts/src/events.ts`,
  emitted from the web SDK bridge, the native (Rust) global account-data sync, and
  the in-memory `setGlobalAccountData`; plus a `joinRule`/`visibility` field added
  to the **list** `RoomDTO` (`packages/contracts/src/dtos/rooms.ts`), populated
  from room state in all three layers.
- `components/rooms/CategorySection.tsx` — one collapsible category (header +
  rows + quick-add-into-this-category + ⋮ menu). Generalizes today's
  `ConversationSection`. Rows expose the **"Move to category ▸"** submenu.
- `components/rooms/ChannelsNav.tsx` — the DnD context (`PointerSensor` +
  `KeyboardSensor`) + the ordered list of `CategorySection`s + the catch-all +
  DMs; replaces the inline Home block in `Shell.tsx`.
- Reuse the existing room-row + unread-badge components; extend for `#`/lock
  (join-rule-driven) + mention-vs-dot + active-highlight only.

Each unit has one job and a clear interface; the pure store logic is isolated
from React and Matrix so it's testable in isolation.

## Scope

**In (v1):** account-data category store + hook (reusing the existing get/set) +
the `account_data.updated` cross-layer live-update wiring (web + native + memory);
`joinRule` on the list DTO; `CategorySection` + `ChannelsNav`; dnd-kit drag **and
keyboard** (assign/unassign/reorder-categories) + the "Move to category" menu;
category create/rename/delete via header `⋮` (delete unassigns its channels); Buzz
iconography (`#` / lock-by-join-rule / mention-vs-dot / active-highlight /
unread-weight); fixed `recent` sort; "Channels" terminology + `#`. Categories
apply to the **Home** view.

**Deferred (later passes / their own specs):**

- Top surfaces (Inbox / Pulse / Projects / **Agents**) — Agents ties to the
  future agent-in-chat work.
- Forums, huddles, the profile-popover community switcher (SpaceRail already
  switches).
- **Per-category sort-mode toggle** — v1 ships fixed `recent`; the `alpha` helper
  exists but has no UI and no persisted per-category mode yet.
- **Muted-channel styling** — needs a `muted` DTO field + a data-layer read of
  Matrix push rules / room tags. Out of v1.
- Per-Space categories (v1 categories are Home-level only).
- "Spaces → Communities" rename (declined).

## Testing

- **Pure store** (`channelSections.ts`): unit tests — create/rename/delete
  (delete unassigns its channels), reorder categories, assign/unassign (move a
  channel between categories and to the catch-all), quick-add assigns into the
  target category, grouping, and the `recent`/`alpha` sort helper. Plus the
  **read-modify-write transform**: unknown fields are preserved through a write;
  a greater-`version` blob is treated read-only (the transform refuses to write).
  No infra.
- **Write protocol** (write-queue / hook, against the in-memory layer):
  serialized writes; a remote `account_data.updated` arriving mid-write re-bases
  the pending mutation; an account switch drops an in-flight write; a failed
  write retries with backoff then keeps optimistic state; malformed stored
  content is handled without throwing.
- **Hook** (`useChannelSections`): the account-data read → mutate → re-read
  cycle; a second "device" (second query client) sees a write **live** via the
  `account_data.updated` invalidation (the in-memory layer emits the variant).
- **Organize — drag _and_ keyboard** (component test): simulate a channel drop
  onto a category and onto the catch-all, and a category reorder → assert the
  correct store mutation fires and the row moves; and drive the **"Move to
  category" menu** → assert the same mutation. Prefer testing the `handleDragEnd`
  reducer directly for determinism (dnd-kit is testable via its keyboard sensor).
- **Iconography** (table-driven over the row): an `invite` channel renders a lock;
  `public`/`restricted`/`knock` render `#` with no lock; a channel with a mention
  count renders the numeric badge, one without renders the dot; the active channel
  is highlighted.
- No E2E required for v1; the browser harness pattern used for the design engine
  is available if a visual check is wanted.

## Risks & open questions

| Risk                                          | Mitigation                                                                                                                                                                                            |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account-data write storms during a drag       | Debounce writes (~1–2s), optimistic local state, serialized single-in-flight write queue (see Write protocol)                                                                                         |
| Two devices editing categories concurrently   | Read-modify-write with unknown-field preservation on every write; whole-request LWW only as the final tiebreak between simultaneous devices (see Write protocol) — acceptable for a personal ordering |
| An older client meets a newer blob schema     | Version gate: a greater-`version` blob renders read-only and is never overwritten                                                                                                                     |
| dnd-kit adds eager bundle weight              | Small + tree-shakeable; scope it to the sidebar; measure entry chunk after                                                                                                                            |
| Terminology rename churn / missed strings     | grep-driven, copy-only; a test asserting no user-facing "Rooms" remains in the rail                                                                                                                   |
| Category state must not bleed across accounts | Account-data is per-user by construction; query key includes the user id                                                                                                                              |

## Non-goals

Changing the Matrix room/space model; server/relay changes; per-channel manual
ordering; encrypting the category blob (v1); redesigning the SpaceRail, room
pane, or message timeline (message rows already dropped bubbles per the
`design-direction.md` org-first amendment).
