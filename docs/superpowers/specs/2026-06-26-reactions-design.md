# Reactions — Design Spec (M2 chunk)

**Status:** Approved (brainstorming, rev 5)
**Date:** 2026-06-26
**Author:** Tomas Pinal (via collaborative brainstorming)
**Parent spec:** `docs/superpowers/specs/2026-06-25-matrix-client-design.md` (§6 Data Layer Contract, §7 Data Flow)

This chunk closes part of **M2 — Room view + send/receive**: emoji **reactions**
(add / remove / display). Edits, redactions, read receipts, and the offline
outbound queue are separate M2 chunks and out of scope here.

**Rev 2 changes (review follow-up):** server bundled-aggregation merge for
reload-correct counts (§3.3); toggle-off redacts _all_ matching self
reactions (§3.2); concrete SDK relation-lifecycle event source for the
add/remove/redaction/failed-echo paths (§4); reaction controls disabled on
non-canonical (pending) messages and per-pill during in-flight mutations (§7);
InMemory mock and a Web contract harness added to the work (§9, §11); exact
self-hosted Emojibase asset paths and native-popover behavior requirements
(§7, §8).

**Rev 3 changes (review follow-up):** a data-layer-owned **hydrated-relation
cache** with full `/relations` pagination, async hydration in `getTimeline`, and
synchronous aggregation over the cache — `room.relations` is no longer assumed
complete (§3.3); `reactionTargets` initialized from already-loaded reactions and
updated via the SDK's local-id-replacement signal (`oldEventId`) (§4); per-pill
pending via a reaction `mutationKey` + `useIsMutating` instead of per-variable
`isPending` (§6, §7); removed the duplicate Escape bullet (§7).

**Rev 4 changes (review follow-up):** the hydrated cache is also **seeded from
existing loaded SDK relations at attach** as `incomplete` entries, so a message
with a loaded reaction but no bundled count still renders its pill (§3.3, test in
§9); the reaction contract cases are extracted into a reusable
`describeReactionContract(makeHarness)` block run by InMemory (plus the unchanged
full suite) and Web — Web is **not** added to the full-suite `IMPLEMENTATIONS`
list, so the reaction-scoped Web harness can't fail unrelated unsupported-method
cases (§9, §11); de-duplicated the §4 map-deletion wording.

**Rev 5 changes (review follow-up):** corrected the keyed-pending lookup — a
`mutationKey` is static at `useMutation` creation and can't carry per-call
`(eventId, emoji)`, so the mutations use a static `["reaction"]` key and the
bubble selects the in-flight pill with a `useIsMutating` **variables predicate**
(§6, §7).

## 1. Scope

**In scope**

- Add and remove emoji reactions on any `m.room.message` event.
- A full Unicode emoji picker, behind a local `EmojiPicker` primitive boundary.
- Aggregated reaction pills on message bubbles, with toggle interaction.
- Live reaction updates (local echo, remote users, redaction, failed echo) via
  the sync → bridge → central-router → cache pipeline.

**Out of scope (explicit)**

- An emoji-insertion button in the message **composer**. The `EmojiPicker`
  primitive is built so this is a small follow-on, but it is not part of this
  chunk.
- **Custom (image) emoji** and **stickers**. Matrix supports both and we expect
  to add them later; the `EmojiPicker` boundary and the `m.reaction` data path
  are designed so they extend without a rewrite. Not built now.
- Reactions on non-message events.
- Optimistic cache patching (the codebase deliberately uses invalidate-then-
  refetch; see §5).

## 2. Acceptance criteria

Reaction **counts** and **"reacted by me"** state remain correct after every one
of these, with no stale pills and no duplicate counts:

1. **Reload** — on a cold load, `getTimeline` fully hydrates each reacted
   message's relations (paginating `/relations` to completion) into a
   data-layer-owned cache, merged with the server bundled `m.annotation`
   aggregation (§3.3), so both **counts and `reactedByMe`** are exact — not
   dependent on whatever children `room.relations` happens to hold.
2. **Remote update** — another user reacts/unreacts; arrives via sync.
3. **Local echo** — my reaction shows immediately (SDK local echo), before the
   server ack; pending reaction echoes are counted.
4. **Duplicate rejection** — reacting again with an emoji I already used is a
   no-op (no double count); the homeserver also rejects duplicate annotations.
   Toggle-off removes **every** non-redacted self reaction for that emoji, so
   stray duplicate self-annotations from older clients can't leave a pill stuck
   on (§3.2).
5. **Redaction** — a reaction is withdrawn (mine or others'); count decrements,
   reaching 0 removes the pill.
6. **Reaction-send failure** — a failed reaction send (`NOT_SENT` / `CANCELLED`
   local echo) leaves **no** stale "reacted by me" and does **not** inflate the
   count (failed reaction echoes are excluded from aggregation, §3.3), and it
   drives a `timeline.reaction` refresh through the failed-echo path (§4).

Additionally, reaction controls are **inert on non-canonical messages**: a
pending bubble (`status !== "sent"`, id `local:<txnId>`) renders no usable
reaction affordance, and an individual pill/selection is disabled while its
matching mutation is in flight (§7).

## 3. Data layer (`WebDataLayer`) — the engine

### 3.1 `addReaction(eventId, emoji)`

- Validate `emoji` is a non-empty string → else `InvalidInput`.
- Require `client` + `session` → else `NotAuthenticated`.
- Resolve the room: scan `client.getRooms()` for the room whose
  `room.findEventById(eventId)` returns the target. None → `NotFound`
  (`context: { eventId }`).
- Duplicate guard: if the current aggregation already shows `reactedByMe` for
  `(eventId, emoji)`, return without sending (acceptance #4).
- Send: `client.sendEvent(roomId, "m.reaction", { "m.relates_to": { rel_type:
"m.annotation", event_id: eventId, key: emoji } })`.
- Awaited (reactions do not use the message optimistic-send contract). Returns
  `void`. A rejected send surfaces through the hook's mutation error; the SDK's
  failed local echo is excluded from aggregation (acceptance #6).

### 3.2 `removeReaction(eventId, emoji)`

- Resolve room as in §3.1 (→ `NotFound` if the target is gone).
- Find **all** of my `m.reaction` events for `(eventId, emoji)` via the target's
  annotation relations (sender === my user id, key === emoji, not already
  redacted). The `ReactionDTO.count` counts distinct users, but a client can
  encounter **duplicate self-annotations** (older clients, races); toggle-off
  must clear them all or the pill stays stuck "on."
- `client.redactEvent(roomId, id)` for **each** such reaction event. None found
  → no-op return. Returns `void`.

### 3.3 Hydrated-relation cache + aggregation

`eventToDto` is **synchronous** and `room.relations` is **not guaranteed
complete** (the SDK only holds the child reaction events it happened to receive;
a cold-loaded message can have a server-known count with zero local children, or
only the first `/relations` page). Reading `room.relations` directly therefore
cannot satisfy acceptance #1 (exact counts + `reactedByMe` after reload). The
design splits the work into an **async hydration step** and a **synchronous
aggregation step** over a cache the data layer owns.

**Hydrated-relation cache** (owned by `WebDataLayer` / the reaction adapter, in
`src/data/web/adapters/reactions.ts`):

- Keyed by target event id. Value: the set of known annotation reaction events
  for that target (sender id, key, redaction state, local-echo status) plus a
  `complete` flag.
- **Seeded at attach/initialization from existing loaded SDK relations:** import
  all already-loaded `m.annotation` / `m.reaction` events from each room's
  unfiltered timeline set into the cache as **`incomplete`** entries. Without
  this, a message that has a loaded local reaction but **no bundled annotation
  count** (so `getTimeline` skips its hydration) would render no pill — the
  cache would only know reactions it fetched or saw live. Seeding as `incomplete`
  (not `complete`) keeps the door open for a later full `/relations` hydration.
- Populated/completed by **fully paginating `/relations`**: `client.relations(
roomId, eventId, "m.annotation", "m.reaction")` and following `nextBatch` until
  exhausted. The cache entry is marked `complete` only after the **last** page
  is fetched — a single page is not treated as complete.
- Kept current by **live SDK relation events** (the bridge, §4) — adds, the
  local-echo id swap, redactions — which patch the corresponding cache entry so
  it stays exact without a re-fetch.

**Async hydration in `getTimeline`** (the chosen exact mechanism): after reading
the page's events, `getTimeline` awaits hydration of the reaction cache for each
event whose **bundled** `m.annotation` aggregation reports a non-zero count
(messages the server says have no reactions are skipped, bounding the N+1).
Only then does it map events to DTOs. This is the "await in `getTimeline`
(N+1 requests, but exact)" option; the alternative (an explicit `unknown`
reaction state with controls disabled until hydration) is **not** taken because
the acceptance criterion requires exactness.

**Synchronous aggregation — `aggregateReactions(target, cacheEntry, myUserId):
ReactionDTO[]`**, called by `eventToDto`, merging three inputs without assuming
`room.relations` is complete:

1. Seed `key → { count: bundledCount, userIds: ∅, reactedByMe: false }` from the
   target's bundled chunk (`event.getServerAggregatedRelation("m.annotation")
?.chunk`, entries with `type === "m.reaction"`).
2. From the **cache entry** (not `room.relations`), drop reactions that are
   redacted **or** whose local-echo status is `NOT_SENT` / `CANCELLED`
   (acceptance #6). Keep pending (`SENDING`/`QUEUED`) echoes (acceptance #3).
   Group survivors by `key` into sets of distinct sender ids.
3. For each key the cache covers (`complete`, or has live children for that key),
   **cache wins**: `count = distinct users`, `userIds = those ids`,
   `reactedByMe = myUserId ∈ those ids`. This is what makes redaction (#5) and
   failed echoes (#6) exact rather than `max()`-ing a stale bundled count.
4. Keys present only in the bundled chunk (cache not yet complete for them) keep
   their bundled count with empty `userIds` / `reactedByMe: false`; they
   converge once hydration completes and the page re-aggregates.
5. Emit only entries with `count > 0`, sorted by `count` descending then
   first-seen for stability.

`eventToDto` gains the cache entry + `myUserId` as inputs (resolved by its
callers — `getTimeline` post-hydration, the bridge from the live cache); the
cache lookup keeps it synchronous.

## 4. Event bridge (`sdk-event-bridge.ts`)

`eventToDto` returns `null` for `m.reaction` (not a message), so reactions
currently trigger no timeline refresh. The bridge gains an explicit
**reaction relation-lifecycle** path that emits `timeline.reaction` for every
add, remove, redaction, and failed local echo, always resolving the **target
message id** so the central router can invalidate that room's timeline.

A bridge-local map `reactionTargets: Map<reactionEventId, { targetId, key }>`
records each reaction's target so it is recoverable even after the reaction event
is redacted (redaction clears `m.relates_to` from content). To avoid missing the
target for reactions seen before the listener attached, or whose id changed:

- **Initialized at attach** by scanning the already-loaded annotation relations
  of rooms in the client store and seeding an entry per known reaction event.
  This is the same scan that seeds the hydrated-relation cache as `incomplete`
  entries (§3.3) — one pass populates both.
- **Updated on the SDK's local-id-replacement signal**, not merely "on ack":
  `RoomEvent.LocalEchoUpdated`'s handler receives the **`oldEventId`** argument
  (and `MatrixEventEvent.LocalEventIdReplaced` is the per-event equivalent), so
  the entry is moved from the old local id to the new canonical id. Without this,
  a redaction/failure of a reaction whose local id changed could not find its
  target.
- **Deleted** when its reaction is redacted — see the Redaction path below.

- **Add / remote** — in the existing `RoomEvent.Timeline` handler, when
  `event.getType() === "m.reaction"`: read `{ event_id: targetId, key }` from
  `event.getRelation()`, record it in `reactionTargets`, re-aggregate the
  target via §3.3, and `emit({ type: "timeline.reaction", roomId, eventId:
targetId, reaction })`. Covers local echo (#3) and remote reactions (#2).
- **Local-echo transition (ack / failure)** — in the existing
  `RoomEvent.LocalEchoUpdated` handler, when the event is an `m.reaction`:
  resolve `targetId` from `event.getRelation()` (fallback: the map), re-key the
  map using the handler's `oldEventId` → `event.getId()` (the SDK's
  local-id-replacement signal), re-aggregate, emit
  `timeline.reaction`. The `NOT_SENT`/`CANCELLED` case is the failed
  local-reaction path (acceptance #6) — aggregation excludes it (§3.3) and the
  emit forces the page to re-aggregate.
- **Redaction / withdraw** — add a `RoomEvent.Redaction` handler: take
  `redactionEvent.event.redacts`, look it up in `reactionTargets`; on hit,
  re-aggregate that target, emit `timeline.reaction`, then delete the map entry
  (#5). This also covers redaction of a _failed_ reaction echo through the same
  path.

The router (§5) only needs `roomId` to invalidate, so even if a target id is
momentarily unresolvable the emit still refreshes correctly; carrying the
re-aggregated `reaction` keeps the `timeline.reaction` payload contract-faithful.
The bridge keeps its existing over-emit posture: a slightly noisy
`timeline.reaction` is harmless because the router coalesces to one timeline
invalidation. All added listeners are registered in `cleanups` and the
`reactionTargets` map is cleared on detach.

## 5. Central router (`lib/query.ts`)

- Add a `timeline.reaction` subscription →
  `invalidateQueries({ queryKey: QUERY_KEYS.timeline(event.roomId) })`. Same
  invalidate-don't-patch model as `timeline.event`; `getTimeline` re-aggregates
  current state (§3.3), which is what keeps every acceptance case correct after
  a single refetch.
- Update the `QUERY_KEYS.timeline` doc comment to note reactions also drive it.

## 6. Hooks (`src/hooks/timeline/useReactions.ts`)

- `useAddReaction()` and `useRemoveReaction()` — TanStack `useMutation` wrappers
  over the data-layer methods (input `{ eventId, emoji }`). No optimistic cache
  patch; the bridge drives the refresh (house style, matching `useSendMessage`).
  Each mutation sets a **static** `mutationKey: ["reaction"]` (a `mutationKey`
  is fixed when `useMutation` is created — it cannot be derived from each
  `mutate({ eventId, emoji })` call, so it can't carry the pair). `useMutation`
  exposes no per-variable pending state, so the bubble identifies an in-flight
  pill with a **predicate over the mutation's variables**:

  ```ts
  useIsMutating({
    mutationKey: ["reaction"],
    predicate: (m) => m.state.variables?.eventId === eventId && m.state.variables?.emoji === emoji,
  });
  ```

  This is what prevents two simultaneous reactions from disabling the wrong pill
  (§7). (Equivalently, the hook API could be reshaped so each hook instance is
  bound to a fixed `(eventId, emoji)` pair; the predicate form is preferred since
  the bubble renders one hook over many pills.) Mutation `error` is surfaced for
  the send-failure UX.

- File lives under `hooks/timeline/` to match the existing timeline hooks
  (`useTimeline`, `useSendMessage`), not the older inventory path
  `hooks/rooms/useReactions.ts`. The implementation inventory is updated to
  reflect the actual location.

## 7. UI

- **`EmojiPicker` primitive** (`src/components/primitives/EmojiPicker.tsx`): the
  **only** file that imports `frimousse`. Styled with our Tailwind design tokens;
  exposes `onSelect(emoji: string)`. Configured with `emojibaseUrl` pointing at a
  **self-hosted, English** Emojibase dataset (§8) — no runtime CDN request
  (frimousse defaults to jsDelivr; the override is documented at
  <https://frimousse.liveblocks.io/>). This is the extension point for custom
  emoji / stickers and a future composer emoji button.
- **`ReactionPicker`** (`src/components/messages/ReactionPicker.tsx`): an "add
  reaction" trigger that opens `EmojiPicker` in a popover and calls the add
  mutation with the chosen emoji. Anchoring uses the native **Popover API**
  (`popover="auto"`, zero-dependency, CSP-safe). The Popover API gives top-layer
  rendering and native light-dismiss; positioning and focus are separate, so the
  component must explicitly satisfy:
  - **Focus return** — focus returns to the trigger when the popover closes.
  - **Escape dismissal** — Escape closes it (native for `auto`; asserted).
  - **Outside-click dismissal** — clicking outside closes it (native
    light-dismiss; asserted).
  - **Viewport-aware placement** — positioned against the trigger and flipped /
    clamped to stay within the viewport (CSS anchor positioning where available,
    else a small positioning calc).

  Radix Popover (`@radix-ui/react-popover`) is the documented fallback if the
  native API cannot meet all four on target browsers; it provides them
  out of the box.

- **`MessageBubble`** (`src/components/messages/MessageBubble.tsx`): render
  reaction pills beneath the message content. Each pill is a toggle button
  (emoji + count, `aria-pressed` = `reactedByMe`); clicking calls add or remove
  per `reactedByMe`. An add affordance opens `ReactionPicker`. **Reaction
  controls render only when `event.status === "sent"`** — a pending echo has a
  `local:<txnId>` id, not a usable Matrix event id. Each pill (and the picker
  selection) is **disabled while its matching mutation is pending**, determined
  by `useIsMutating` with the static `["reaction"]` key and a variables predicate
  matching `(eventId, emoji)` (§6) so simultaneous reactions disable only their
  own pill, not the wrong one.

## 8. Self-hosted Emoji data & CSP

- frimousse fetches Emojibase data from jsDelivr by default. Our CSP
  (`connect-src 'self' <homeserver-origin> <sygnal-origin>`) blocks that.
- A build step copies the English Emojibase dataset from the `emojibase-data`
  package into the static bundle at fixed paths:
  - `public/emojibase/en/data.json`
  - `public/emojibase/en/messages.json`
- `EmojiPicker` sets `emojibaseUrl="/emojibase"`; frimousse then fetches
  `"/emojibase/en/data.json"` and `"/emojibase/en/messages.json"` — same-origin,
  satisfying `connect-src 'self'` with no CSP change. Document the asset paths so
  the deploy guide (M7) and SBOM account for them. (`emojibase-data` is a data
  package, not a runtime dep of the app bundle; it supplies the copied JSON.)

## 9. Testing

- **Contract tests** — reaction behavioral parity asserted against **both**
  implementations, without breaking the existing full suite:
  - Extract the reaction cases into a reusable
    `describeReactionContract(makeHarness)` block — aggregate increment,
    self-dedupe no-op, toggle-off removes pill (including the
    duplicate-self-annotation case), `NotFound` on unknown event, `InvalidInput`
    on empty emoji.
  - **Do not** add Web to the existing `IMPLEMENTATIONS` list: that list drives
    the _full_ `MatrixDataLayer` contract suite and `WebDataLayer` still has many
    `Unsupported` methods, so a reaction-scoped Web harness there would fail
    unrelated cases. Instead run:
    - **InMemory** through the current full contract suite (unchanged) **and**
      through `describeReactionContract`.
    - **Web** through `describeReactionContract` only.
  - Add a reaction-scoped **Web harness** (`src/data/__contract__/web-harness.ts`)
    that constructs a `WebDataLayer` over a fake `matrix-js-sdk` `MatrixClient`
    (rooms, `findEventById`, relations + pagination, `sendEvent`, `redactEvent`,
    bundled aggregations) — sufficient for the reaction block, growing only as
    later chunks add Web to more of the contract.
- **Adapter tests** (`src/data/web/adapters/reactions.test.ts`): the cache +
  §3.3 merge — full `/relations` pagination (entry marked `complete` only after
  the last `nextBatch` page; a single page is **not** complete), bundled-only
  (cold load) counts, cache-overrides-bundled, distinct-user counting,
  `reactedByMe`, exclusion of redacted reactions, exclusion of
  `NOT_SENT`/`CANCELLED` echoes, inclusion of pending echoes, sort order, empty
  case.
- **`getTimeline` hydration test** (`src/data/web/WebDataLayer.test.ts`): events
  with a bundled annotation count trigger relation hydration before mapping;
  events with no annotations are skipped (N+1 bound); DTOs reflect exact counts.
- **Seed-from-loaded test** (bridge/adapter): a message with an
  already-loaded local reaction **and no bundled annotation count** still renders
  its pill — i.e. the attach scan seeded the cache as `incomplete` so the loaded
  reaction is aggregated even though hydration was skipped.
- **Bridge tests** (`src/data/web/sdk-event-bridge.test.ts`): `m.reaction` add →
  `timeline.reaction`; local-echo ack and **failure** → `timeline.reaction`;
  reaction redaction → `timeline.reaction` with target resolved from the
  `reactionTargets` map; `reactionTargets` seeded at attach and re-keyed on
  `oldEventId`; the hydrated-relation cache is patched by live events; listener
  cleanup on detach.
- **Router test** (`src/lib/query.test.ts`): `timeline.reaction` invalidates the
  room's timeline key.
- **Hook tests** (`src/hooks/timeline/useReactions.test.ts`): add/remove
  mutation wiring; error and pending state surfaced.
- **Component tests**: `MessageBubble` pill render + toggle + `aria-pressed`;
  controls hidden when `status !== "sent"`; pill disabled while mutation
  pending; `ReactionPicker` opens, forwards `onSelect`, and meets the four
  popover behaviors (focus return, Escape, outside-click, placement);
  `EmojiPicker` `onSelect` callback. frimousse internals are mocked at the
  `EmojiPicker` boundary so tests don't load the emoji dataset.
- **Gates**: `npm run typecheck`, `npm run lint`, `npm run format:check`,
  `npm run test` all green; ≥85% new-code coverage per the parent spec.

## 10. New dependencies

- **`frimousse`** (MIT — on the parent spec's license allowlist) — emoji picker.
  Self-hosted Emojibase data; no CDN fetch under CSP. No native modules.
- **`emojibase-data`** — supplies the English dataset JSON copied into
  `public/emojibase/en/` at build time (data, not app runtime code).
- Lockfile committed; CI installs with **`npm ci`** (the repo's npm equivalent of
  a frozen-lockfile install). SBOM updated at release time.

## 11. Files touched

| File                                                                 | Change                                                                                                                                                                                               |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/data/web/WebDataLayer.ts`                                       | implement `addReaction` / `removeReaction` (replace `Unsupported` stubs); `getTimeline` awaits reaction hydration for events with bundled annotation counts                                          |
| `src/data/web/adapters/reactions.ts`                                 | **new** — hydrated-relation cache (full `/relations` pagination), `aggregateReactions` (bundled + cache merge)                                                                                       |
| `src/data/web/adapters/events.ts`                                    | `eventToDto` takes cache entry + `myUserId`, calls `aggregateReactions`                                                                                                                              |
| `src/data/web/sdk-event-bridge.ts`                                   | reaction relation-lifecycle → `timeline.reaction` (add / ack / failure / redaction); `reactionTargets` map (init from loaded reactions, re-key on `oldEventId`); patches the hydrated-relation cache |
| `src/data/in-memory-data-layer.ts`                                   | add empty-emoji `InvalidInput` validation; **emit `timeline.reaction`** on add/remove so the shared mock drives the same cache refresh                                                               |
| `src/lib/query.ts`                                                   | route `timeline.reaction` → invalidate timeline key                                                                                                                                                  |
| `src/hooks/timeline/useReactions.ts`                                 | **new** — `useAddReaction` / `useRemoveReaction`                                                                                                                                                     |
| `src/components/primitives/EmojiPicker.tsx`                          | **new** — frimousse boundary, self-hosted `emojibaseUrl`                                                                                                                                             |
| `src/components/messages/ReactionPicker.tsx`                         | **new** — add-reaction popover (focus return / Escape / outside-click / placement)                                                                                                                   |
| `src/components/messages/MessageBubble.tsx`                          | render + toggle reaction pills; controls gated on `status === "sent"`; pending-pill disable                                                                                                          |
| `src/data/__contract__/reaction-contract.ts`                         | **new** — reusable `describeReactionContract(makeHarness)` block                                                                                                                                     |
| `src/data/__contract__/contract.test.ts`                             | run `describeReactionContract` for InMemory **and** Web; full suite's `IMPLEMENTATIONS` unchanged                                                                                                    |
| `src/data/__contract__/web-harness.ts`                               | **new** — fake `matrix-js-sdk` client builder; reaction-scoped Web harness                                                                                                                           |
| `public/emojibase/en/data.json`, `public/emojibase/en/messages.json` | bundled English Emojibase dataset (copied at build)                                                                                                                                                  |
| `docs/implementation-inventory.md`                                   | correct `useReactions` location; note `EmojiPicker` / `ReactionPicker`                                                                                                                               |
| `package.json` / lockfile                                            | add `frimousse`, `emojibase-data`                                                                                                                                                                    |
