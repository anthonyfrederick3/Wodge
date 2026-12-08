# Surface map — Chat codebase insertion points for motion/juice

**Status:** complete 2026-07-31 · **Owner:** SurfaceMap · **Sources:** 27 (X: 0, web: 0, repo: 27)

## TL;DR

- **There is no typing indicator.** Zero matches for `m.typing` / `sendTyping` / typing DTO in `src/` or `packages/contracts/`. The data layer doesn't even subscribe to ephemeral events — `sdk-event-bridge.ts:76-80` maps only Sync / Room / DeleteRoom / Timeline. The indicator is greenfield, not a restyle.
- **Almost nothing animates.** Total motion inventory: ~15 uses of `transition-colors`, three plain `transition`, and exactly one `transition-opacity`. Zero `@keyframes`, zero `animate-*`, zero `prefers-reduced-motion`, zero `backdrop-filter` in all of `src/` + `src/styles/`. No animation library in `package.json` (Radix dropdown-menu + popover are the only behavior libs).
- **The one real bundle budget is structural, not bytes.** `scripts/check-startup-bundle.mjs` gates that Excalidraw stays out of the statically-imported startup chunk graph (regex over Vite manifest); there is no kB budget recorded. Only size numbers in-repo: matrix-js-sdk ≈ **940 kB minified** in its own dynamic chunk; `chunkSizeWarningLimit: 1000` (kB) in `vite.config.ts:59`. Headroom for a small spring library exists but is unmeasured — no current startup size is recorded anywhere.
- **Design tokens are Tailwind v4 `@theme` oklch vars** (`src/styles/global.css:14-37`), light-only: `color-scheme: light` at `global.css:41`, dark mode explicitly deferred ("a later chunk", `global.css:12-13`). No `prefers-color-scheme` anywhere. Shimmer/orb work should add `--color-*` tokens, not hardcode.
- **Insertion points are clean:** every stakeholder target maps to a small, memo-isolated component — Composer send button (`Composer.tsx:127`), hover toolbar (`MessageBubble.tsx:248`), ReactionPill (`MessageBubble.tsx:347`), UnreadBadge (`UnreadBadge.tsx:6`), PresenceDot (`PresenceDot.tsx:16`), Toaster (`Toaster.tsx:17`), Dialog (`Dialog.tsx:97`), ConnectionBanner (`ConnectionBanner.tsx:14`).
- **`MessageBubble` is aggressively memoized** (`MessageBubble.tsx:276-280` custom `propsEqual` over rendered fields). Any receive-pop/entrance animation keyed off prop changes must respect this comparator or it will silently never fire.
- **Presence contract exists, typing contract doesn't.** `PresenceStatus = "online" | "unavailable" | "offline"` (`packages/contracts/src/dtos/admin.ts:17`), `MemberDTO.presence` + `lastActiveTs` (`admin.ts:34-36`). The `SendStatus` local-echo pattern (`timeline.ts:46`) is the model to copy for future AI "thinking" presence.

## Findings

### 1. Current motion inventory — complete (grep `transition|animate|@keyframes|animation|prefers-reduced-motion|backdrop-filter` over `src/`, `src/styles/`, run 2026-07-31)

**What animates today:**

| Class | Where | Effect |
|---|---|---|
| `transition-opacity` | `src/components/messages/MessageBubble.tsx:249` | The ONLY opacity/visibility animation: hover-toolbar fade on message rows |
| `transition` (all-props) | `src/components/AccountMenu.tsx:78`, `src/components/SettingsDialog.tsx:65` (avatar ring hover), `src/components/rooms/SpaceRail.tsx:134` (SpaceButton ring), `src/components/rooms/ManageConsole.tsx:120,134,149` | Unscoped transition; effectively bg/ring color fades |
| `transition-colors` | `src/components/primitives/Button.tsx:48`, `Input.tsx:21`, `TabBar.tsx:25`, `VisibilityToggle.tsx:26`, `src/components/rooms/ConversationSection.tsx:43,54`, `ManageConsole.tsx:260`, `ManageSpaceRooms.tsx:83`, `RoomInfoPanel.tsx:293`, `SpaceInfoForm.tsx:40`, `SpaceRail.tsx:108`, `src/components/rooms/entity-settings.ts:7` | 150ms-default color fades on hover/active states |

**What does NOT exist (zero hits):** `@keyframes`, `animation`, `animate-*` (Tailwind), `prefers-reduced-motion`, `backdrop-filter`. No `data-state` Radix enter/exit animations are wired (Radix Popover/DropdownMenu render unanimated). Mount/unmount everywhere is instant (Toaster, Dialog, ConnectionBanner, InlineConfirm).

### 2. Typing indicator — precisely: nothing

- No component, hook, DTO, or SDK wiring. Grep for `typing` in `src/` returns only unrelated comments (`useServerInfo.ts:5` debounce comment; search UI copy). Grep for `m\.typing|sendTyping|TypingNotification` repo-wide: **no matches**.
- Bridge gap: `src/data/web/sdk-event-bridge.ts:76-80` documents the only mapped SDK events (`ClientEvent.Sync`, `Room`, `DeleteRoom`, `RoomEvent.Timeline`). Ephemeral events (`m.typing`, `m.receipt`) are not subscribed — a typing indicator needs data-layer work before UI work.
- **Mount point when built:** `src/components/rooms/RoomView.tsx` — between the timeline scroll container (`:418-442`, `data-testid="timeline-scroll"`) and `<Composer>` (`:496`). That's the classic "X is typing…" strip position; it's a flex column so insertion reflows nothing above it.
- **Outbound typing notifications** would hook the textarea `onChange` at `src/components/messages/Composer.tsx:108-112`.

### 3. Design tokens & dark-mode hooks

`src/styles/global.css` (read in full, 66 lines):
- `@theme` block (`:14-37`): `--color-bg` oklch(98% 0 0), `--color-surface` oklch(100% 0 0), `--color-surface-muted` oklch(96% 0 0), `--color-fg` oklch(18% 0 0), `--color-fg-muted` oklch(45% 0 0), `--color-border` oklch(90% 0 0), `--color-border-strong` oklch(80% 0 0), `--color-primary` oklch(55% 0.18 250), `--color-primary-hover` oklch(50% 0.18 250), `--color-primary-fg`, `--color-danger` oklch(58% 0.22 25) + `-bg`/`-border`; `--radius-sm/md/lg` (0.25/0.5/0.75rem); `--font-sans` system stack.
- Base layer: `color-scheme: light` (`:41`), global `:focus-visible` ring in `--color-primary` (`:57-61`).
- Dark mode: **none built**. Comment at `:12-13`: "Dark mode is a later chunk — the variables make adding it cheap." No `prefers-color-scheme`, no `.dark` selector, no token indirection layer for themes.
- Only off-token colors in the app: presence dots use raw Tailwind palette classes `bg-emerald-500 / bg-amber-500 / bg-slate-300` (`src/components/primitives/presence.ts:5-8`) — a dark-mode and theming edge case to fix when adding pulse animation.

`src/styles/boards.css` (read in full): plain CSS against board-kit's `bk-*` classes using `var(--color-*)` tokens; hover rules only (`bk-board-open:hover`, `bk-menu-item:hover`, `bk-button:hover`, `bk-button--primary:hover`); **no transitions, animations, or dark hooks**.

### 4. Bundle budget — quoted exactly

`scripts/check-startup-bundle.mjs` + `scripts/startup-bundle.mjs` (both read in full):
- It is a **presence gate, not a byte budget**. It parses `dist/.vite/manifest.json`, walks **static imports only** from entry chunks (`eagerFiles`, `startup-bundle.mjs:37-56`), and fails (exit 1) if any eagerly-fetched file contains Excalidraw markers: `LAZY_ONLY = [{ name: "Excalidraw", pattern: /excalidraw-container|excalidraw-wysiwyg|excalidraw-textEditorContainer/i }]` (`startup-bundle.mjs:17-24`). Run via `npm run verify:bundle` (`package.json:21`).
- **No kB/MB threshold exists in the check.** The only size figures in the repo are in `vite.config.ts:52-59`: matrix-js-sdk "lands in its own dynamically-imported chunk (**~940 kB minified**)" and `chunkSizeWarningLimit: 1000` (kB) — "Tuned just above that chunk so the build still flags anything that unexpectedly balloons past ~1 MB".
- **No current measured startup size is recorded** in scripts, docs, or CI config [checked: `scripts/`, `package.json`, `vite.config.ts`]. Implication for the motion stack: any animation library added to the entry chunk is currently ungated — recommend the campaign propose a byte budget as part of adoption.

### 5. Button / Toaster / AsyncStates — current states & micro-interaction attach points

**`src/components/primitives/Button.tsx`** (read in full, 57 lines):
- Variants (`VARIANT_CLASSES:11-17`): `primary` (bg-primary, hover:bg-primary-hover), `secondary` (bordered, hover:bg-surface-muted), `ghost` (hover:bg-surface-muted), `danger` (bg-danger, **hover:opacity-90**). Sizes sm/md/lg = 32/40/48px heights (`:20-24`).
- States today: hover (color fade via `transition-colors:48`), disabled (`disabled:opacity-60 disabled:cursor-not-allowed:49`), focus (global `:focus-visible` ring). **No `:active`/pressed state, no loading state, no success state.** Loading is done by callers swapping label text (e.g. Composer "Sending…", `Composer.tsx:130`).
- Attach points: `active:scale-[0.97]` press compression on the base class array (`:46-52`); a `loading` prop slot for spinner/label crossfade would centralize the four ad-hoc "…" label swaps (Composer, AccountMenu:88/103, InlineConfirm).

**`src/components/Toaster.tsx`** (read in full) + store `src/lib/toast.ts`:
- Fixed bottom-right stack, `w-80`, `z-50` (`Toaster.tsx:19-25`); TTL `TOAST_TTL_MS = 6000` (`:6`); error vs info tone by border/bg tokens (`:37-39`).
- **Instant mount/unmount** — `toasts.map` with no enter/exit animation; `dismissToast` filters the array (`toast.ts:33-38`). Fed by QueryClient `MutationCache.onError`, so most toasts are errors.
- Attach points: slide-in-from-right + fade on mount, exit animation before removal (needs an exit-pending state in the store — today removal is synchronous), swipe-to-dismiss.

**`src/components/primitives/AsyncStates.tsx`** (read in full, 52 lines):
- Loading = plain muted text line ("Loading rooms…") with `aria-live="polite"` (`:30-34`); error = red text `role="alert"`; empty = muted text; then children. **No spinner, no skeleton, no shimmer.**
- Attach point: this is the natural **shimmer-text / skeleton slot** — one primitive used by RoomListView (`RoomListView.tsx:53-62`) and every list; upgrading it upgrades all async surfaces at once. Also the future home of AI "thinking" shimmer if scoped per-instance.

### 6. Data contracts relevant to typing / AI presence

- **No typing DTO.** Closest existing patterns:
- `PresenceStatus = "online" | "unavailable" | "offline"` — `packages/contracts/src/dtos/admin.ts:17`; carried on `MemberDTO.presence` + optional `lastActiveTs` (`admin.ts:34-36`). Rendered by `PresenceDot` (`src/components/primitives/PresenceDot.tsx:16-23`) with label map `presence.ts:11-15`. An AI "thinking" presence could extend this union (e.g. `"thinking"`) and reuse the dot+label pipeline — but note the raw Tailwind palette classes (`presence.ts:5-8`) would need token-izing first.
- `SendStatus = "pending" | "sent" | "failed"` — `packages/contracts/src/dtos/timeline.ts:46`; local echoes carry `txnId` for reconciliation (`timeline.ts:51-53` comment). The echo lifecycle (pending UI → server ack → canonical swap, `sdk-event-bridge.ts:376-380`) is the exact state machine an AI streaming message ("thinking" → streaming → final) would mirror.
- `UnreadDTO { total, highlight }` — `packages/contracts/src/dtos/rooms.ts:4-9`; `highlight` (mentions) is already plumbed but **UnreadBadge renders only `total`** (`UnreadBadge.tsx:6-11`) — a mention-differentiated badge pop is free data-wise.

## Surface map

| # | Surface | File:line | Current behavior | Motion opportunity |
|---|---|---|---|---|
| 1 | Composer send button | `src/components/messages/Composer.tsx:127-131` | `Button size="sm"`, label swaps to "Sending…"; disabled unless non-empty draft | Send juice: press scale, optimistic check-morph on send, label crossfade |
| 2 | Composer textarea | `Composer.tsx:103-115` | Plain bordered textarea, focus ring; grows 1→~6 rows (`min-h-10 max-h-40`) | Focus glow, outbound-typing hook on `onChange` (`:108-112`) |
| 3 | Message row hover | `src/components/messages/MessageBubble.tsx:155` | `group relative hover:bg-surface-muted/40` — instant bg change | Subtle bg fade-in; stagger for toolbar reveal |
| 4 | Hover action toolbar | `MessageBubble.tsx:246-262` | Absolute `-top-3 right-2`; `transition-opacity` fade via group-hover/focus-within/tap | Already the one animated surface; add translate-y spring + pop per button |
| 5 | Quick-reaction buttons | `src/components/messages/MessageActions.tsx:126-140` | 5 emoji buttons, `hover:bg-surface-muted`, disabled while add pending | Reaction pop: scale-bounce on click, emoji burst |
| 6 | Reaction pills | `MessageBubble.tsx:347-374` (`ReactionPill`) | Rounded-full border pill; mine = `border-primary bg-primary/10`; count text; instant toggle | Pill pop + count tick-up animation on toggle; pop on inbound reaction |
| 7 | Reaction picker popover | `src/components/messages/ReactionPicker.tsx:28-58` | Radix Popover, `side="top"`, instant open/close | Radix `data-state` enter/exit: scale+fade origin-bottom |
| 8 | New message arrival | `MessageBubble.tsx:276-280` (memo), timeline list `RoomView.tsx:418-442` | Bubbles appear instantly; memo comparator blocks prop-change-driven anims | Receive pop: entrance translate+fade on new tail event (key on event id, not props) |
| 9 | Sending indicator | `MessageBubble.tsx:10` (`SENDING_INDICATOR_DELAY_MS=2000`), `:232-236` | "Sending…" muted text appears after 2s if still pending | Subtle pulse; progress→sent state morph |
| 10 | Failed send row | `MessageBubble.tsx:398-423` (`FailedActions`) | Red "Not delivered" + Retry/Cancel text buttons, `role="alert"` | Shake-on-fail, retry spinner inline |
| 11 | Timeline scroll container | `src/components/rooms/RoomView.tsx:418-421`; scroll logic `src/hooks/timeline/useTimelineScroll.ts:112-139`; jumps `RoomView.tsx:182-194` | `virtualizer.scrollToIndex` — instant jumps, no smooth behavior; anchored prepend restore | Timeline scroll juice: smooth scrollToIndex for jump-to-event, follow-bottom easing |
| 12 | Jump-to-unread pill | `RoomView.tsx:443-452` | Absolute top pill "↑ N new messages since you left", instant mount/dismiss | Slide-down spring entrance, count tick |
| 13 | "New messages" divider | `RoomView.tsx:641-647` | Static hairline + label in `--color-primary` | One-shot draw-in on first render |
| 14 | **Typing indicator — MISSING** | mount slot: `RoomView.tsx:442-443` (above Composer `:496`) | Nothing. No DTO, no ephemeral-event bridge (`sdk-event-bridge.ts:76-80`) | Typing indicator v2: greenfield — bouncing dots / shimmer "Alice is typing" |
| 15 | **AI thinking orb — MISSING** | candidate: `MessageBubble` content area (`MessageBubble.tsx:203-215`) or header strip | Nothing | Orb slot: AI presence as special sender row reusing bubble chrome + PresenceDot pipeline |
| 16 | **Shimmer text — MISSING** | candidate: `AsyncStates.tsx:30-34` loading lines; pending AI message content | Plain muted text | Shimmer slot: gradient-sweep text for loading/AI-thinking |
| 17 | Connection banner | `src/components/rooms/ConnectionBanner.tsx:14-38`; mounted `RoomView.tsx:392` | Static `<p role="status">` below header; offline=muted, error=danger; "connecting" suppressed; instant mount | Banner slide: height+fade collapse/expand on state change; pulsing retry ellipsis |
| 18 | Dialog | `src/components/primitives/Dialog.tsx:97-122` | Portal, `bg-black/40` backdrop, centered card / mobile full-sheet; **instant open/close** | Dialog transition: backdrop fade + panel scale/slide-up spring |
| 19 | Toaster | `src/components/Toaster.tsx:17-55`; store `src/lib/toast.ts` | Bottom-right stack, 6s TTL, instant mount/unmount, mostly errors | Toast motion: slide-in-right, exit fade (needs exit state in store), error shake |
| 20 | Presence dot | `src/components/primitives/PresenceDot.tsx:16-23`; colors `presence.ts:4-8`; avatar overlay `Avatar.tsx:40-48` | Static colored dot (emerald/amber/slate raw palette) | Presence pulse: soft ring pulse on online→, crossfade on state change; token-ize colors |
| 21 | Unread badge | `src/components/primitives/UnreadBadge.tsx:6-11`; mount `RoomListView.tsx:126`; DTO `rooms.ts:4-9` | Static primary pill, count text; `highlight` count unused | Badge pop: scale-bounce on increment; mention variant using `highlight` |
| 22 | Room list rows | `src/components/rooms/RoomListView.tsx:88-95` (RoomRowShell), `:106-127` (RoomRow) | Full-width button rows, `hover:bg-surface-muted`; `content-visibility:auto` | Row press feedback; unread-badge pop propagates here; list stagger on first load |
| 23 | Space rail buttons | `src/components/rooms/SpaceRail.tsx:121-141` (SpaceButton), add `＋` `:105-111` | Round icon buttons, ring on active/hover, plain `transition` | Active-indicator slide (Discord-style pill), icon hover scale |
| 24 | Account avatar chip | `src/components/AccountMenu.tsx:73-82` | Round avatar button, `transition hover:ring-2`; "Uploading image…" text swap | Avatar hover ring spring; upload progress ring around avatar |
| 25 | TabBar | `src/components/primitives/TabBar.tsx:14-32` | Segmented control; active tab gets `bg-surface shadow-sm`, `transition-colors` | Sliding active-pill indicator (layoutId-style) |
| 26 | Badge chips (Space/E2EE) | `src/components/primitives/Badge.tsx:4-13`; mounts `RoomListView.tsx:119-120` | Static uppercase chip | Low priority; shimmer candidate for E2EE verification states |
| 27 | Loading shell (boot) | `src/data/data-layer-boot.tsx:29-33` (comment) | Centered token-colored shell while data-layer chunk loads | First-paint shimmer/orb — cheapest high-visibility win |

## Sources

All repo-local, accessed 2026-07-31 (READ-ONLY, no files modified):

1. `src/components/messages/Composer.tsx` (full)
2. `src/components/messages/MessageBubble.tsx` (full, 497 lines)
3. `src/components/messages/MessageActions.tsx` (full)
4. `src/components/messages/ReactionPicker.tsx` (full)
5. `src/components/primitives/Button.tsx` (full)
6. `src/components/primitives/PresenceDot.tsx` + `presence.ts` (full)
7. `src/components/primitives/UnreadBadge.tsx`, `Badge.tsx`, `TabBar.tsx`, `Avatar.tsx`, `Input.tsx`, `VisibilityToggle.tsx` (full)
8. `src/components/primitives/Dialog.tsx` (full)
9. `src/components/primitives/AsyncStates.tsx` (full)
10. `src/components/Toaster.tsx` + `src/lib/toast.ts` (full)
11. `src/components/rooms/ConnectionBanner.tsx` (full)
12. `src/components/rooms/RoomView.tsx:182-265, 379-463, 525-649`
13. `src/components/rooms/RoomList.tsx`, `RoomListView.tsx` (full)
14. `src/components/rooms/SpaceRail.tsx` (full)
15. `src/components/Shell.tsx` (full)
16. `src/components/AccountMenu.tsx` (full)
17. `src/hooks/timeline/useTimelineScroll.ts` (full)
18. `src/hooks/timeline/useConnectionStatus.ts:1-15`
19. `src/data/web/sdk-event-bridge.ts:76-80, 376-380`
20. `src/styles/global.css` (full), `src/styles/boards.css` (full)
21. `scripts/check-startup-bundle.mjs` + `scripts/startup-bundle.mjs` (full)
22. `vite.config.ts:39-73`
23. `package.json:21, 42-43`
24. `packages/contracts/src/dtos/admin.ts:13-37`
25. `packages/contracts/src/dtos/timeline.ts` (full)
26. `packages/contracts/src/dtos/rooms.ts:1-51`
27. Repo-wide greps (2026-07-31): `typing|Typing`, `m\.typing|sendTyping|TypingNotification`, `transition|animate|@keyframes|animation|prefers-reduced-motion|backdrop-filter`, `prefers-color-scheme|dark`, `budget|kB`

## Gaps & inference

- **No startup-bundle byte measurement exists to quote** — the check is structural (Excalidraw stays lazy). The "~940 kB minified" SDK figure and the 1000 kB warning limit are comments/config in `vite.config.ts:52-59`, not measurements of the current build. [INFERENCE] Actual entry-chunk size is unknown; recommend measuring before fixing a motion-library budget.
- **`transition` duration/easing are Tailwind defaults** (150ms cubic-bezier(0.4,0,0.2,1)) — no custom timing tokens exist. [INFERENCE] The design pass should add `--duration-*`/`--ease-*` tokens to `@theme`.
- **Board surfaces (`bk-*`) excluded from the juice map** — they're board-kit's markup styled by `boards.css`; motion there is a board-kit concern (host can add transitions in `boards.css` since it owns the look).
- **Tauri-specific shell files** (titlebar, vibrancy) are DesktopPolish's beat; nothing in `src/` references WKWebView backdrop/vibrancy today (zero `backdrop-filter` hits confirm).
- Whether `unread.highlight` reaching `UnreadBadge` is intentionally unused or an oversight was not determined — flagged for ChatJuice/synthesis.
