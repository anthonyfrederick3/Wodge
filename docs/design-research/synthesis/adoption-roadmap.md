# Adoption roadmap — from research to a juiced Chat

**Status:** synthesis complete 2026-07-31 · Companion to
[design-direction.md](design-direction.md) (the *what/why*); this is the
*when/where*. Every target cites findings/07 file:line. Estimates are
[INFERENCE] engineering judgment, grounded in the surface inventory.

> **Amendment 2026-07-31 (org-first direction, see design-direction.md
> §0.5):** message surfaces are Mattermost/Slack-style rows, not bubbles;
> the phase-2b typing indicator ships as the status-line pattern
> (reserved-height line above the composer) at every room size — the
> member-count threshold and bubble variant are dropped. Delayed-stop +
> height reservation unchanged. Phase-2b row targets (receive pop, hover
> toolbar, failed send) apply to the row layout.

Dependency rule: phases are ordered by (value × independence). Phase 0 is
prerequisite for everything. Phases 1, 2, 4 are mutually independent after 0.
Phase 3 lands when the AI feature lands, but its primitives ship in phase 1.

---

## Phase 0 — Foundations (½–1 day)

**Scope:** tokens, guard, measurement, budget. No visible UI change.

| Task | Where | Notes |
|---|---|---|
| Add motion tokens to `@theme` | `src/styles/global.css:14-37` | `--duration-fast: 120ms`, `--duration: 200ms`, `--ease-out: cubic-bezier(0.23,1,0.32,1)` (Startpage-proven), press scale 0.97, entrance scale 0.93, stagger 60ms |
| Global reduced-motion guard | `global.css` base layer | The §2 media query (design-direction.md) — repo has zero RM handling today |
| Measure entry chunk | one-off `vite build` | Record current startup size; no measurement exists today (findings/07 §4) |
| Set byte budget | `scripts/startup-bundle.mjs:17-24` | Add a size assertion for entry chunks + `LAZY_ONLY` markers for `@paper-design/shaders` so a future eager import fails CI |
| `npm i tw-animate-css` + `@import "tw-animate-css"` | `package.json`, `global.css` | 1.1 kB gzip, MIT (verified) |

**Acceptance:** build green; RM guard verified via DevTools emulation; budget
number recorded in the script with a comment.

## Phase 1 — Core juice pass (2–4 days)

**Scope:** every existing surface gets the half-second-after-a-click
treatment. Pure Layer 0 (CSS) except where noted.

| Task | Where | Pattern |
|---|---|---|
| Button press + reserved-width states | `primitives/Button.tsx:46-52` | `active:scale-[0.97]`; loading prop slot centralizing the 4 ad-hoc "…" swaps (Composer, AccountMenu:88/103, InlineConfirm) |
| Radix enter/exit | `ReactionPicker.tsx:28-58`, `AccountMenu.tsx` dropdown, `Dialog.tsx:97-122` | `data-[state=open]:animate-in fade-in zoom-in-95` + origin-aware transform-origin; Dialog adds backdrop fade + panel scale-from-0.93 |
| Toast motion | `Toaster.tsx:17-55` + `lib/toast.ts` | Slide-in-right; **add exit-pending state to the store** (removal is synchronous today); error tone gets one-shot shake |
| AsyncStates → shimmer/skeleton slot | `primitives/AsyncStates.tsx:30-34` | Replace muted "Loading…" text with shimmer text (bg-clip recipe) — one primitive, upgrades every list; 500 ms show-delay |
| TabBar sliding pill | `primitives/TabBar.tsx:14-32` | transitions.dev tabs-sliding (CSS or Motion layout — first Motion consumer if CSS proves awkward) |
| Hover toolbar lift | `MessageBubble.tsx:246-262` | Existing `transition-opacity` + add translate-y 2px; tooltip instant-after-first rule |
| UnreadBadge pop + mention variant | `primitives/UnreadBadge.tsx:6-11` | Scale-pop keyframe on count change; `highlight` count (plumbed, unused — `rooms.ts:4-9`) gets danger-toned variant |
| Presence dot token-ization | `primitives/presence.ts:5-8` | Raw emerald/amber/slate → semantic tokens (unblocks dark mode); optional subtle online pulse, RM-gated |
| Connection banner slide | `ConnectionBanner.tsx:14-38` | Height+fade collapse/expand on state change |
| Space rail active pill | `SpaceRail.tsx:121-141` | Discord-style sliding indicator |
| Message row hover fade | `MessageBubble.tsx:155` | bg fade-in 120ms instead of instant |

**Motion library decision point:** if TabBar pill or toast reorder wants
springs, install `motion` here (`motion/react-m` + `LazyMotion` +
`MotionConfig reducedMotion="user"` at root). Otherwise defer to phase 2.

**Acceptance:** every Radix overlay animates in/out; toasts enter/exit
smoothly; loading lines shimmer; badges pop; RM emulation shows information
parity; `npm run verify:bundle` green; entry-chunk delta ≤ +5 kB gzip.

## Phase 2 — Chat juice: typing indicator + send choreography (1–2 weeks)

The flagship. Two workstreams: **data layer first** (contract), then UI.

### 2a. Data layer — ephemeral events (3–5 days)

| Task | Where | Notes |
|---|---|---|
| Contract DTOs | `packages/contracts/src/dtos/` | `TypingDTO { roomId, userIds[], updatedTs }`; contract methods `getTyping(roomId)`, `setTyping(roomId, typing)`; settings flags `broadcastTyping`, `privateReadReceipts` |
| WebDataLayer bridge | `src/data/web/sdk-event-bridge.ts:76-80` | Subscribe `RoomEvent.Typing`/`m.typing` (REPLACE semantics, spec §findings/04); emit throttled invalidations |
| TauriDataLayer | `src-tauri/src/bridge.rs` + commands | matrix-sdk `typing` stream → event; `set_typing` command |
| InMemoryDataLayer | `src/data/` | Test double implements the same DTOs |
| Outbound typing | `Composer.tsx:108-112` `onChange` | Throttled `setTyping(true)` (≤1 per 4 s; spec re-send 20–30 s with 5 s margin); false on send/blur; **gated by `broadcastTyping` setting** |

### 2b. UI — indicator + send/receive juice (3–6 days)

| Task | Where | Pattern |
|---|---|---|
| `TypingIndicator` component | mount `RoomView.tsx:442-443` | FluffyChat pattern: in-timeline bubble (pill + 3 staggered dots + avatar stack ≤2 + "+N") for 1:1/small rooms; status line for large rooms (member-count threshold ~20, tune) |
| Anti-jank | same | Element Web's 5 s delayed-stop timer (abort on timeline event from that user) + Element X's height reservation |
| Send press + morph | `Composer.tsx:127-131` | Phase-1 Button does the press; add plane→check icon swap on optimistic success (blur-bridge 2px) |
| Bubble receive pop | `MessageBubble.tsx` | Enter-only translateY(8px)+fade, **keyed on event id** — memo comparator at `:276-280` blocks prop-keyed animation |
| Failed-send shake | `MessageBubble.tsx:398-423` | One-shot X-shake on transition to failed; inline retry spinner |
| Reaction pill pop | `MessageBubble.tsx:347-374` | Spring scale 0.5→1.1→1 (~200ms) on add/toggle; count in-place |
| New-message pill + FAB | `RoomView.tsx`, `useTimelineScroll.ts:112-139` | Slide-up "↓ New messages" pill when scrolled up; auto-dismiss at bottom |
| Mention flash | `MessageBubble.tsx` | Accent bg flash fading ~2 s + persistent left bar |
| Privacy settings UI | `SettingsDialog.tsx` | "Broadcast typing" + "Send read receipts" (off → `m.read.private`) toggles |

**Acceptance:** e2e on throwaway Synapse: A types → B sees bubble within a
sync tick; B's message arrival clears A's indicator without jump; privacy
toggle stops outbound `PUT …/typing` (network-asserted); receipts switch to
`m.read.private`; RM users get a static "Alice is typing" label; entry-chunk
delta ≤ +25 kB gzip total (incl. Motion if installed).

## Phase 3 — AI presence primitives (3–5 days, lands with the AI feature)

Ships when AI integration starts; primitives (shimmer, caret) built in
phase 1/2 make this mostly composition.

| Task | Where | Pattern |
|---|---|---|
| Shimmer status line | strip under `Composer` / AI bubble header | bg-clip shimmer in `--color-primary` tints + rotating status verbs ("Thinking… / Reading #room…"); pause-rhythm for long waits |
| Streaming caret | AI `MessageBubble` variant | Square-wave caret (1.06 s) at stream head; token append, no typewriter theatrics |
| "Thought for Xs" block | AI `MessageBubble` variant | Collapsible reasoning w/ timer (Granola pattern); lifecycle mirrors `SendStatus` echo (`timeline.ts:46`): thinking→streaming→final |
| Ambient assistant dot/orb | room header + room-list row | Tier-A CSS breathing orb, `--color-primary`; states idle/thinking/streaming/error |
| WebGL orb (optional upgrade) | same mount, `React.lazy` | paper-shaders MeshGradient/NeuroNoise; dynamic import (CI-gated lazy); `speed=0` static frame under RM; pause on `visibilitychange`; **spike WKWebView GPU cost first** |

**Acceptance:** shimmer RM-degrades to static muted label; only one loading
signal per surface; orb canvas never runs hidden; lazy chunk verified absent
from eager graph.

## Phase 4 — Desktop shell (2–4 days, macOS first)

| Task | Where | Notes |
|---|---|---|
| Overlay titlebar | new `src-tauri/tauri.macos.conf.json` | `titleBarStyle: "Overlay"` + `hiddenTitle` + `trafficLightPosition`; rail reserves ~78px light clearance; `data-tauri-drag-region` strip + double-click toggleMaximize; capabilities: `core:window:allow-start-dragging`, `allow-toggle-maximize` |
| Vibrancy | same file | Config-only `windowEffects`: `sidebar` material (macOS rail), `mica` (Win11); NOT Acrylic/Blur (documented perf); surfaces stay ≥85% opaque; `prefers-reduced-transparency` fallback paints opaque |
| Dark mode | `global.css` + `SettingsDialog.tsx` + new `public/theme-init.js` | `.dark` token layer (values in findings/06 §4) + `@custom-variant dark`; 3-way setting; desktop sync via `onThemeChanged`; **external** boot script (CSP `script-src 'self'` blocks inline — repo-verified); flip `color-scheme` at `global.css:41` |
| Selection discipline | `global.css` + chrome components | `user-select: none` on rail/headers/buttons/titlebar; selectable: message bodies, composer, code blocks |
| Overscroll | `global.css` | `overscroll-behavior` per surface (taste call: allow rubber-band on vibrancy builds) |

**Acceptance:** `tauri:dev` shows traffic lights inset over the rail,
vibrant rail with legible opaque timeline, dark mode flips live with OS,
zero theme flash on cold start (both web + desktop), Mica on Win11.

## Suggested sequencing

```
Phase 0 ─┬─ Phase 1 (core juice) ── Phase 3 (AI presence, when AI lands)
         ├─ Phase 2 (typing + send)          (independent)
         └─ Phase 4 (desktop shell)          (independent)
```

Highest value-per-day order if serialized: **0 → 1 → 2 → 4 → 3**. Phase 2's
typing indicator is the single biggest perceived-aliveness win (every
competitor has one; we have none — findings/04 §1).

## What this roadmap deliberately excludes

Boards animation (board-kit's markup); mobile haptics (mobile un-parked
first); View Transitions (revisit trigger in design-direction.md §8);
frameless Windows titlebar (separable later chunk); animated/custom-emoji
reaction packs (a later differentiator — MSC2677 makes them crypto-free).
