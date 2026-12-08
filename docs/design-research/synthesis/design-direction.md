# Design direction — motion, juice & AI presence for Chat

**Status:** synthesis complete 2026-07-31 · **Decision: ADOPT the layered stack +
pattern shortlist below** · Supersedes nothing; feeds the "design pass" the
[GPUI feasibility doc](../gpui-desktop-feasibility.md) parked the native
rewrite in favor of. Research basis: `docs/design-research/findings/01–07`
(7 specialists, ~250 sources incl. ~200 X posts via local grok CLI; key claims
wave-2-verified against npm/GitHub/react.dev/Tauri docs).

**Question:** Which modern motion/interaction patterns — transitions.dev /
interior.dev / animations.dev / Oat / paper-shaders school + the 2025–26 X
zeitgeist — should Chat adopt to feel vibrant, and on what stack?

**Short answer:** Adopt a **three-layer stack** — CSS-first transitions
(tw-animate-css + Tailwind v4 tokens), Motion (`motion/react`, LazyMotion,
~19.6 kB gzip) for springs/exits, and lazily-loaded paper-shaders for one
future AI orb — governed by the animations.dev/interior.dev motion laws as
review criteria. Spend the juice budget on five flagships: **typing indicator
(greenfield — none exists), AI shimmer/status presence, send/receive
choreography, feedback micro-interactions, and desktop shell polish.**

---

## 0. The decision

1. **Stack (verified 2026-07-31):**
   - **Layer 0 — CSS-first, ~1 kB:** `tw-animate-css@1.4.0` (MIT) + Tailwind v4
     `transition-*`/`data-[state=…]`/`starting:` utilities + new motion tokens
     in `@theme`. Covers hover/press/focus, Radix enter/exit, shimmer text,
     typing dots, badge pops.
   - **Layer 1 — Motion `12.43.0` (MIT, React 19 peer-verified):**
     `motion/react-m` + `<LazyMotion features={domAnimation}>` ≈ 19.6 kB gzip
     for velocity-preserving springs, `AnimatePresence` exits, gestures. Root
     wrapped in `<MotionConfig reducedMotion="user">`.
   - **Layer 2 — shaders, lazy-only:** `@paper-design/shaders@0.0.78`
     (Apache-2.0, zero-dep WebGL2, 75.6 kB gzip) behind dynamic `import()`,
     mounted only when an AI presence surface is visible. Pin the 0.0.x.
   - **Explicitly not:** GSAP (proprietary no-charge license — npm-verified,
     the X "now MIT" claim is false), react-spring (no built-in
     reduced-motion), View Transitions as primary (Safari 18+; React
     `<ViewTransition>` still Canary per react.dev), tailwindcss-animate
     (stale since 2023), Aceternity vendoring (no public license),
     auto-animate on the virtualized timeline (FLIP ghosts).
2. **Doctrine (review criteria for every future PR):** the animations.dev six
   laws + interior.dev invariants — §2. These are cheap, concrete, and the
   X counter-case ("stop animating everything", vestibular safety) is encoded
   in them.
3. **Five flagships** (§4): typing indicator, AI presence, send/receive juice,
   feedback micro-interactions, desktop polish — in that priority order,
   mapped file:line in [adoption-roadmap.md](adoption-roadmap.md).

## 0.5 Amendment — 2026-07-31: org-first direction (stakeholder)

Chat is an **organizational workspace** (Mattermost/Slack class), not a
texting app. Consequences, superseding the bubble-school choices below:

- **Message surfaces drop chat bubbles** for org-style rows: avatar ·
  author · timestamp, left-aligned for own and others' messages alike,
  consecutive-author grouping (continuation rows without a re-header),
  hover action toolbar. §4.3's "optimistic bubble enter" applies to the
  row unchanged (translateY+fade, event-id-keyed, enter-only).
- **Typing indicator (§4.1): contradiction C2 now resolves to the
  status-line school** (Slack / Discord / Element / Mattermost) at every
  room size — a reserved-height line above the composer with avatar stack
  + names. Element Web's 5 s delayed-stop and Element X's height
  reservation carry over unchanged; the FluffyChat bubble pattern is
  retired as the reference (kept in findings/04 as research record).
- Stack, doctrine, flagship priorities, privacy toggles: unchanged.
- findings/01–07 remain the unedited research record; this amendment is
  direction, not evidence.

## 1. Why this, why now

- The GPUI doc's core argument: **"aesthetics don't need a new renderer"** —
  a design pass on the Tauri shell buys the modern feeling "for weeks, not a
  quarter." This document is that pass's blueprint.
- The app today is a blank canvas: grep-verified, **almost nothing animates**
  (~15 `transition-colors`, exactly 1 `transition-opacity`, zero keyframes,
  zero reduced-motion handling, no animation library). There is **no typing
  indicator at all** — no component, no DTO, no ephemeral-event subscription
  (`sdk-event-bridge.ts:76-80` maps only Sync/Room/DeleteRoom/Timeline).
  Findings/07 has the full inventory.
- The stakeholder's Startpage build validated the school locally:
  paper-shaders dithering backdrop, Oat-token discipline, 60 ms stagger
  entrances, `prefers-reduced-motion` honored throughout. X data confirms the
  same meta (Paper Shaders OSS launch: 5.5k likes; dither-kit: 4.4k).
- The 2026 zeitgeist has converged on exactly our needs: shimmer text is
  settled craft (@jh3yy canonical CSS recipe, ~920–1,235 likes); AI thinking
  = status text + brand-colored restraint (Claude's loader wins every
  head-to-head on X; rainbow sparkle gradients are now mocked as cliché);
  typing-indicator craft frontier = bubble→message morph.

## 2. The doctrine (binding review criteria)

From findings/01 (animations.dev laws, interior.dev DESIGN.md) — adopt as-is:

1. **Purpose test** — motion models a state change or physical process, or it
   doesn't run. No idle loops (typing dots survive as a "learned idiom").
2. **Fast** — ease-out, usually < 300 ms; faster reads as more responsive.
   Never animate keyboard-initiated or high-frequency actions.
3. **transform/opacity only** — no layout-property animation; CSS/WAAPI when
   the main thread is busy (Vercel dashboard lesson).
4. **Interruptible** — springs resume mid-flight; prefer CSS transitions over
   keyframes for anything re-triggerable.
5. **Reduced-motion parity** — the *information* still arrives, only the trip
   is skipped. Never hide the element.
6. **Zero layout shift** — every reachable state reserves its space before it
   arrives (the interior.dev "button jumps" law: both labels in one grid
   cell, only opacity moves).

Concrete token values (proven across all three schools, become `@theme`
tokens): press `scale(0.97)`; entrances from `scale 0.93` (never 0);
blur-bridge `2px` on state swaps; stagger 60–70 ms/item, capped ≤ 1.6 s
total; caret blink = square wave 1.06 s; overlays 125–180 ms; fields
`duration-150` (the one place CSS beats springs); loading signals obey the
**500 ms show-delay / ≥1 s min-dwell** anti-flicker contract.

One global guard, added to `global.css` in phase 0:

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
```

## 3. Stack decision detail

| Candidate | Verdict | Why (verified) |
|---|---|---|
| **tw-animate-css 1.4.0** | **Adopt (L0)** | MIT, 1.1 kB gzip tree-shaken, the shadcn/Tailwind-v4-native enter-exit layer; rides Radix `data-state` |
| **motion 12.43.0** | **Adopt (L1)** | MIT; peer `^18‖^19` (npm-verified); `m`+LazyMotion ≈19.6 kB; best-in-class `MotionConfig reducedMotion="user"`; X consensus de-facto React stack |
| **@paper-design/shaders 0.0.78** | **Adopt (L2, lazy)** | Apache-2.0, zero-dep WebGL2 (dist-verified `getContext("webgl2")`); 75.6 kB gzip → dynamic import only; pin 0.0.x (README warns of breaking changes); no reduced-motion handling → gate manually |
| @formkit/auto-animate 0.10.0 | Fallback | 3.2 kB, 0 deps — if Motion is rejected; never on the react-virtual timeline |
| GSAP 3.15.0 | **Reject** | License "Standard 'no charge'" (npm-verified proprietary, not OSI); imperative model fights our state-first Radix architecture |
| react-spring 10.1.2 | Reject | No built-in reduced-motion; overlaps Motion with no payoff |
| View Transitions | Enhance-only | Safari 18+/macOS 15+; React `<ViewTransition>` Canary-only (react.dev-verified); revisit in 12–18 months |
| tailwindcss-animate | Reject | Stale since 2023-08; superseded by tw-animate-css |
| Oat (knadh/oat) | Philosophy, not code | MIT, 7 kB — redundant beside Tailwind v4; its token discipline (two durations, `light-dark()`) informs our tokens |

**Runtime envelope (WKWebView, Tailwind floor Safari 16.4):** WebGL2 ✓,
`prefers-reduced-motion` ✓, OffscreenCanvas ✓ (edge); `linear()` easings need
17.2 (always pair with `cubic-bezier()` fallback), `@starting-style` needs
17.5, unprefixed `backdrop-filter` needs 18 (Tailwind v4 emits no prefixes —
add `-webkit-` manually where used), View Transitions absent.

**Virtualized-timeline rule:** rows mount/unmount on scroll → **enter-only
CSS animations on row mount; no exit/layout animations inside the timeline**.
Motion springs live in non-virtualized chrome (composer, popovers, toasts,
typing indicator).

**Bundle governance:** the repo's gate is structural, not bytes
(`scripts/startup-bundle.mjs:17-24` keeps Excalidraw out of eager chunks;
only number is `chunkSizeWarningLimit: 1000` kB vs the ~940 kB SDK lazy
chunk). Phase 0 therefore: measure the current entry chunk, then set a byte
budget — **eager motion code ≤ ~20 kB gzip; shaders lazy-only** (add
paper-shaders markers to the `LAZY_ONLY` gate so CI enforces it).

## 4. The five flagships

### 4.1 Typing indicator — the flagship (greenfield)

Evidence (findings/04): two schools — in-timeline bubble (iMessage, WhatsApp
2024, **FluffyChat**) vs status line (Slack, Discord, Element Web/X). The
**FluffyChat bubble + avatar stack** is the best pattern in the Matrix
ecosystem and the only one that renders typing as a timeline object.

**Design:** in-timeline bubble (rounded pill, 3 bouncing dots, typer avatar
stack ≤2 + "+N") mounted at `RoomView.tsx:442-443` (above Composer) for 1:1
and small rooms; degrade to a single status line ("Alice, Bob +2 are
typing…") in large rooms (Element-iOS #4134's lesson: bubbles don't scale to
big rooms). Steal Element Web's **5 s delayed-stop timer** (label vanishes
coincident with the arriving message — no jumpiness) and Element X's
**height reservation** (no layout shift). m.typing is REPLACE-semantics with
20–30 s re-send + 5 s margin (spec-verified).

**Privacy (X sentiment is loud):** typing dots are loved as presence, hated
as surveillance ("everyone can see me overthink"). Ship a **"don't broadcast
my typing" setting** (the spec itself anticipates it) and a **read-receipts
toggle using `m.read.private`** — free in Matrix, the most-requested privacy
feature across chat apps.

**Cost:** the biggest chunk — data-layer work (ephemeral-event subscription
in the bridge + contract DTO + both data layers + InMemory) before any UI.

### 4.2 AI presence — shimmer first, orb later

Evidence (findings/03, 11-product survey + X): the industry idiom is
**shimmer text + status words** ("Thinking… / Reading #room… / Drafting…")
and an **animated brand glyph**; orbs are for voice/ambient presence, and an
orb that just bobs gets mocked. Sparkle + purple gradient = cliché. A pretty
loop that *replaces* visible process is a regression (Anthropic backlash) —
shimmer labels the work, never hides it.

**Design (future AI integration, surfaces from findings/07):**
- **Status line** (under Composer / in AI bubble header): shimmer text —
  `background-clip: text` + 300% gradient sweep in oklch `--color-primary`
  tints (~10 lines CSS, zero JS), pause-rhythm variant for long waits
  (MagicUI pattern), reduced-motion → static muted label.
- **Streaming**: token-by-token append + square-wave caret at stream head;
  markdown-safe DOM-patching renderer (re-parse source, patch changed
  nodes); **"Thought for Xs" collapsible reasoning block** (Granola/ChatGPT
  pattern — the transparency X demands). The `SendStatus` echo state machine
  (`timeline.ts:46`) is the exact lifecycle model: thinking → streaming →
  final.
- **Ambient orb (room-level "assistant active")**: tier-A pure-CSS
  radial-gradient orb first; paper-shaders WebGL orb (tier D) as the later
  delight upgrade — multi-state (idle/thinking/streaming/error), never one
  loop, dynamic-imported, paused when hidden, static frame under
  reduced-motion.
- **Banned:** rainbow/purple gradients, sparkle cliché, gooey SVG filters on
  WKWebView (spotty WebKit support), one-signal-per-surface violations.

### 4.3 Send/receive choreography

Evidence (findings/04, 01): juice that *delays* the message reads as a bug
(WhatsApp backlash); the wins are press feel + honest state vocabulary.

- **Composer send** (`Composer.tsx:127`): press `scale(0.97)`; reserved-width
  label swap ("Send"/"Sending…" in one grid cell) with 2 px blur-bridge;
  500 ms show-delay before any sending affordance (already effectively true —
  `SENDING_INDICATOR_DELAY_MS=2000`).
- **Optimistic bubble enter** (`MessageBubble.tsx`): translateY(8px)+fade
  entrance keyed on **event id, not props** — the custom memo comparator
  (`MessageBubble.tsx:276-280`) silently blocks prop-change-driven animation.
  Enter-only (virtualized-timeline rule).
- **Failed send**: inline shake-on-fail + retry spinner (`FailedActions`,
  `MessageBubble.tsx:398-423`) — never a toast.
- **Outbound typing hook**: textarea `onChange` (`Composer.tsx:108-112`) →
  throttled m.typing PUT, gated by the privacy setting.

### 4.4 Feedback micro-interactions (the half-second after a click)

From findings/01/07, all Layer-0/1-cheap:
- **Radix enter/exit everywhere** (popover, dropdown, dialog, context menu):
  `data-[state=open]:animate-in fade-in zoom-in-95` + origin-aware
  `transform-origin: var(--radix-…-transform-origin)`; exit needs
  `animate-out` + Radix force-mount pattern.
- **Toasts** (`Toaster.tsx` + `lib/toast.ts`): slide-in-right entrance; exit
  animation requires an exit-pending state in the store (removal is
  synchronous today); swipe-to-dismiss later.
- **Unread badge** (`UnreadBadge.tsx`): scale-pop on increment; **mention
  variant** — `UnreadDTO.highlight` is plumbed but unused today.
- **Presence dots** (`presence.ts:5-8`): token-ize off raw
  emerald/amber/slate palette (dark-mode blocker); subtle only — X calls
  green-dot culture "presence theater."
- **Reaction pills** (`MessageBubble.tsx:347`): spring pop on add/toggle,
  count bumps in place; double-tap quick-react (Telegram grammar) later.
- **Connection banner** (`ConnectionBanner.tsx`): height+fade slide on state
  change; Linear doctrine — silent optimistic success, slim banner only when
  degraded.
- **TabBar sliding pill**, **dialog backdrop fade + panel scale**, **scroll
  FAB / new-message pill**, **mention flash** (accent bg fade ~2 s).

### 4.5 Desktop shell polish (the GPUI consolation prize, delivered)

Evidence (findings/06): the shell is bone-stock (no
`decorations`/`transparent`/`titleBarStyle` keys). Levers:
- **Titlebar:** `titleBarStyle: "Overlay"` + `hiddenTitle` +
  `trafficLightPosition` via a `tauri.macos.conf.json` platform merge —
  keeps native traffic lights (`decorations: false` loses macOS window
  management per Tauri's own docs). Windows/Linux keep native chrome v1.
- **Vibrancy:** config-only `windowEffects` (Tauri-docs-verified) — `sidebar`
  material for the rail on macOS, **Mica on Win11** (Acrylic/Blur have
  documented resize/drag perf problems). Crate path
  (`tauri-plugin-vibrancy` 0.8.0, Liquid Glass) only if we need per-material
  control later; it requires `macOSPrivateApi: true` (no App Store — fine,
  we ship dmg). **Chat text never sits on glass** — surfaces stay ≥85%
  opaque; honor `prefers-reduced-transparency`.
- **Dark mode:** `.dark` token override layer + `@custom-variant dark` +
  3-way setting (light/dark/system) synced via `getCurrentWindow().theme()`/
  `onThemeChanged` on desktop, `matchMedia` on web. Desktop FOUC is already
  solved (`visible: false` + `show_main_window` handshake). **Web boot
  script must be an external file** — our CSP `script-src 'self'` blocks
  inline scripts (repo-verified gotcha).
- **Native feel:** `user-select: none` on chrome (only message bodies,
  composer, code blocks selectable); keep the system font stack (SF Pro on
  macOS = free native feel; Inter variable = +344 kB for zero gain); keep
  inline-SVG icons; context menus via Radix or native Tauri menus.

## 5. Non-negotiables (encoded in every phase)

1. Global `prefers-reduced-motion` guard (§2) + `MotionConfig
   reducedMotion="user"`; information parity for RM users.
2. transform/opacity only; enter-only inside the virtualized timeline.
3. One loading signal per surface; 500 ms delay / ≥1 s dwell.
4. Typing broadcast + read receipts are user-toggleable (`m.read.private`).
5. Shimmer/orb colors derive from oklch tokens — no hardcoded hex, no
   rainbow-purple.
6. Eager motion code ≤ ~20 kB gzip; shaders lazy-only and CI-gated.
7. No animation that delays message appearance.

## 6. Non-goals

Scroll-driven cinematic/landing-page motion (highest X volume, zero chat
fit); full-screen send effects and particle systems; gooey SVG filters
(untested on WKWebView); View Transitions as a mechanism (12–18-month
revisit); bundling Inter; Oat/GSAP/react-spring as dependencies; vendoring
Aceternity (no license); animating boards (board-kit's markup — separate
concern); exit/layout animation in the timeline.

## 7. Risks & open questions

| Risk | Mitigation |
|---|---|
| Ephemeral-event bridge work (typing) is the largest chunk and touches the data-layer contract | Roadmap phase 2 isolates it; contract-first, both data layers + InMemory in lockstep |
| `motion` 19.6 kB sets a precedent for eager-bundle growth | Phase 0 measures + fixes a byte budget; LazyMotion keeps it bounded |
| WKWebView shader perf unmeasured | Orb is phase 4, tier-A CSS first; paper-shaders spike before adopting tier D |
| `transparent: true` + `macOSPrivateApi` for crate vibrancy | Start with config-only `windowEffects` (no private API); crate only if needed |
| Juice drift (everyone adds their favorite animation) | Doctrine §2 as PR review criteria; motion tokens centralize values |
| X-sentiment evidence is volatile | All X claims labeled sentiment; every load-bearing claim wave-2-verified against registries/docs (see evidence-ledger.md) |

## 8. Revisit triggers

- React stable ships `<ViewTransition>` AND our Safari floor reaches 18 →
  re-evaluate View Transitions for room-switch/lightbox morphs.
- AI integration lands a brand glyph → animate the mark as the loader
  (Claude/Gemini/Perplexity pattern).
- Mobile (Tauri iOS/Android) un-parks → haptics + platform-specific typing
  indicator behavior enter scope.
- paper-shaders hits 1.0 → unpin; reconsider eager use (still unlikely).

## 9. Sources

Findings: [01](`../findings/01-reference-schools.md`) reference schools ·
[02](`../findings/02-x-pulse.md`) X zeitgeist (~200 posts) ·
[03](`../findings/03-ai-presence.md`) AI presence (11 products) ·
[04](`../findings/04-chat-juice.md`) chat juice (12 products + Matrix spec) ·
[05](`../findings/05-motion-stack.md`) stack evaluation ·
[06](`../findings/06-desktop-polish.md`) desktop polish ·
[07](`../findings/07-surface-map.md`) codebase surfaces (27, file:line) ·
[evidence-ledger.md](evidence-ledger.md) — claim-by-claim verification.
