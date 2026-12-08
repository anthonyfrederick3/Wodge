# AstroNote style guide

The working design system — what to reach for when building UI, and the rules a
change has to pass. This is the actionable distillation; the _why_ and the
research behind it live in [`docs/design-research/`](../design-research/) (the
motion & juice campaign, 7 findings + synthesis).

**One-line doctrine:** motion models a state change, runs fast (ease-out,
< 300 ms), moves only `transform`/`opacity`, never shifts layout, and always
delivers the same _information_ under reduced motion.

---

## 1. The six laws (binding review criteria)

Every UI change is reviewed against these. They come from animations.dev +
interior.dev and are deliberately cheap and concrete.

1. **Purpose** — motion models a real state change or physical process, or it
   does not run. No idle loops. (The typing dots survive as a learned idiom.)
2. **Fast** — ease-out, usually `< 300 ms`; faster reads as more responsive.
   Never animate a keyboard-initiated or high-frequency action.
3. **Transform/opacity only** — no animating layout properties (width, height,
   top, margin). Use CSS/WAAPI when the main thread is busy.
4. **Interruptible** — a re-triggerable effect must resume mid-flight; prefer
   CSS transitions over keyframes for anything that can re-fire.
5. **Reduced-motion parity** — the information still arrives; only the trip is
   skipped. **Never hide the element** under `prefers-reduced-motion`.
6. **Zero layout shift** — every reachable state reserves its space before it
   arrives (both labels share one grid cell; only opacity moves).

If a change can't satisfy all six, it doesn't ship the motion.

---

## 2. Tokens (`src/styles/global.css` `@theme`)

Style at the token level; don't hand-roll durations/easings at the call site.

| Token                                          | Value                            | Use                                  |
| ---------------------------------------------- | -------------------------------- | ------------------------------------ |
| `--ease-out`                                   | `cubic-bezier(0.23, 1, 0.32, 1)` | the one easing; every entrance/press |
| `--transition-duration-fast` → `duration-fast` | `120 ms`                         | hover, press, row bg fade            |
| `--default-transition-duration`                | `200 ms`                         | default for `transition-*` utilities |
| press scale                                    | `scale(0.97)`                    | `active:scale-[0.97]` on pressables  |
| entrance scale                                 | from `scale(0.93)` (never `0`)   | overlays/dialog panels               |

**Named animations** (use the `animate-*` utility, don't re-declare keyframes):

`animate-msg-in` · `animate-toast-in` / `animate-toast-error` (adds a one-shot
shake) · `animate-badge-pop` · `animate-pill-pop` · `animate-count-bump` ·
`animate-shimmer` / `animate-shimmer-rest` · `animate-typing-dot` ·
`animate-caret` · `animate-skeleton` · `animate-spin-arc` · `animate-dialog-in`
(panel from `scale 0.93` over 180 ms) · `animate-shake`.

Loading signals obey the anti-flicker contract: **500 ms show-delay, ≥ 1 s
min-dwell** — see `primitives/AsyncStates.tsx`.

The global reduced-motion guard already lives in `global.css` (the
`@media (prefers-reduced-motion: reduce)` block collapses durations to ~0). New
motion inherits it for free; don't re-implement it, and don't defeat it with
inline styles.

---

## 3. The three-layer stack

Reach for the lowest layer that does the job.

| Layer                       | Tool                                                                                 | When                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| **L0 — CSS-first**          | `tw-animate-css` + Tailwind v4 `transition-*` / `data-[state=…]` / the tokens above  | the default: hover/press/focus, Radix enter/exit, shimmer, typing dots, badge pops                   |
| **L1 — springs**            | `motion` (`motion/react-m` + `<LazyMotion>` + `<MotionConfig reducedMotion="user">`) | velocity-preserving springs, `AnimatePresence` exits, gestures — only where CSS is genuinely awkward |
| **L2 — shaders, lazy-only** | `@paper-design/shaders` behind a dynamic `import()`                                  | one ambient surface at a time (the login backdrop; a future AI orb). **Never eager** — see §5        |

**Rejected, and why** (don't reintroduce): GSAP (proprietary "no-charge"
license, imperative model fights our state-first Radix code) · react-spring (no
built-in reduced motion) · tailwindcss-animate (stale, superseded by
tw-animate-css) · View Transitions as a primary mechanism (Safari-gated, React
API still Canary) · `@formkit/auto-animate` on the virtualized timeline (FLIP
ghosts). Pin `@paper-design/shaders` to `0.0.x` (README warns of breaking
changes).

---

## 4. Component patterns (as built)

The five flagships, in priority order, and where they live:

- **Typing indicator** — `components/rooms/TypingIndicator.tsx` (+ `animate-typing-dot`). Ephemeral `m.typing` over the data layer; gated by the `broadcastTyping` setting.
- **Send / receive choreography** — message rows enter with `animate-msg-in`; the composer + send path carry the press/scale juice.
- **Feedback micro-interactions** — reactions pop with `animate-pill-pop` / `animate-count-bump`; double-tap / double-click quick-reacts 👍 (`touch-action:manipulation` to kill the 300 ms tap delay); toasts slide in, errors add `animate-shake`; badges use `animate-badge-pop`.
- **Login backdrop** — `components/auth/LoginBackdrop.tsx`: the lazy paper-shaders dithering field, scoped to the signed-out screen only (the shell stays calm). Reduced-motion → static frame; no WebGL2 → the CSS radial-dot fallback.
- **Desktop / shell polish** — dialog panels use `animate-dialog-in`; overlays fade + scale from `0.93`.

Building a new surface: pick the token/utility that already exists before adding
a keyframe; reserve the space for every state up front (law 6); confirm reduced
motion still conveys the state.

---

## 5. Hard rules

- **Virtualized timeline** — rows mount/unmount on scroll, so **enter-only CSS
  animations on row mount; no exit or layout animation inside the timeline**.
  Springs live in the non-virtualized chrome (composer, popovers, toasts, typing
  indicator), never on the `@tanstack/react-virtual` rows.
- **Bundle governance** — the startup gate (`scripts/startup-bundle.mjs`,
  `npm run verify:bundle`) enforces two things: eager JS stays under budget, and
  the `LAZY_ONLY` set (Excalidraw, `@paper-design/shaders`, Penpot, matrix-js-sdk)
  never appears in the startup chunk. Keep eager motion code small; load shaders
  and any heavy surface through a dynamic `import()`.
- **WKWebView floor (Tailwind → Safari 16.4)** — WebGL2 ✓, `prefers-reduced-motion`
  ✓. `linear()` easings need 17.2 (pair with a `cubic-bezier()` fallback),
  `@starting-style` needs 17.5, unprefixed `backdrop-filter` needs 18 (Tailwind
  v4 emits no prefixes — add `-webkit-` manually), View Transitions absent.
- **No emoji glyphs in product UI** — use the SVG icon set
  (`components/primitives/icons.tsx`). Emoji are content (messages, reactions),
  not chrome.

---

## 6. Review checklist

Before a UI change merges:

- [ ] Passes the six laws (§1) — especially: no layout shift, reduced-motion parity.
- [ ] Uses existing tokens/`animate-*` utilities; no ad-hoc durations/easings.
- [ ] Nothing `LAZY_ONLY` pulled into startup; `npm run verify:bundle` green.
- [ ] No exit/layout animation inside the virtualized timeline.
- [ ] Loading states honor the 500 ms show-delay / ≥ 1 s dwell contract.
