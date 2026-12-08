# Motion stack evaluation — implementation library decision for Chat (React 19 + Tailwind v4 + Tauri/WKWebView)

**Status:** complete 2026-07-31 · **Owner:** MotionStack · **Sources:** 24 (X: 1 grok batch, web: 20, repo: 3)

## TL;DR

- **This repo has no byte-size startup budget.** `verify:bundle` is a *structural* gate: only Excalidraw markers must stay out of eager chunks (`scripts/startup-bundle.mjs:20-25`); the only size number in the build is `chunkSizeWarningLimit: 1000` kB per chunk, tuned just above the ~940 kB minified matrix-js-sdk lazy chunk (`vite.config.ts:52-57`). An animation lib in the entry chunk would pass CI — the real ceiling is discipline, not enforcement.
- **Recommendation (primary): hybrid CSS-first + Motion.** Tailwind v4 utilities + `tw-animate-css` (1.1 kB gzip) for state transitions; `motion` v12.43.0 via `m` + `LazyMotion` (≈4.6 kB initial + 15 kB `domAnimation` feature pack, per motion.dev) for velocity-preserving springs, exits, gestures. `<MotionConfig reducedMotion="user">` gives the best built-in a11y story of any candidate.
- **Fallback: CSS-only + `@formkit/auto-animate`** (3.2 kB gzip) — zero-risk, near-zero cost, but no true springs/exits.
- **Do NOT pick:** GSAP (proprietary no-charge license, imperative model fights React, wrong layer for app chrome), react-spring (no built-in reduced-motion, ceded mindshare to Motion), tailwindcss-animate (stale since 2023, v3 plugin API), View Transitions as a *primary* mechanism (Safari 18+/macOS 15+ only; React `<ViewTransition>` still **Canary-only** per react.dev, accessed 2026-07-31 — React 19.2 shipped without it).
- **Paper shaders:** zero-dep vanilla **WebGL2** (confirmed `getContext("webgl2")` in dist, no three.js), but `@paper-design/shaders-react` costs **75.6 kB gzip** and has **no reduced-motion handling** (0 hits in dist). Dynamic-import only when AI presence UI is visible; pin the 0.0.x version.
- **WKWebView = system WebKit** (updated with macOS; Tauri docs). Our effective floor is **Safari 16.4** (Tailwind v4's own baseline). At that floor: WebGL2 ✓, OffscreenCanvas ✓, `prefers-reduced-motion` ✓, `linear()` ✗ (17.2+), View Transitions ✗ (18+), `@starting-style` ✗ (17.5+), unprefixed `backdrop-filter` ✗ (18+; needs `-webkit-` below — Tailwind v4 emits no prefixes).
- **react-virtual timeline constraint:** rows mount/unmount on scroll → enter-only CSS animations on row mount; exit/layout animations are impossible for scrolled-out rows. Reserve Motion springs for non-virtualized chrome (composer, popovers, toasts, typing indicator).

## Findings

### 1. Repo runtime constraints — the actual "budget"

The startup gate is structural, not a byte budget. Exact quotes:

- `package.json:21` — `"verify:bundle": "node scripts/check-startup-bundle.mjs"`.
- `scripts/startup-bundle.mjs:20-25` — the complete `LAZY_ONLY` list is **one entry**:
  ```js
  export const LAZY_ONLY = [
    {
      name: "Excalidraw",
      pattern: /excalidraw-container|excalidraw-wysiwyg|excalidraw-textEditorContainer/i,
    },
  ];
  ```
- `scripts/check-startup-bundle.mjs:17-18` — reads `dist/.vite/manifest.json`; `:49-56` — any offender in an eager chunk → `process.exit(1)`. The eager walk follows **static imports only** (`scripts/startup-bundle.mjs:32-57`); a dynamic `import()` is the sanctioned escape hatch (script message points at `packages/engine-jam/src/load-surface.ts`).
- `vite.config.ts:46` — `manifest: true` (emitted precisely so this check can walk the graph). `vite.config.ts:52-57`:
  > "matrix-js-sdk lands in its own dynamically-imported chunk (~940 kB minified…) Tuned just above that chunk so the build still flags anything that unexpectedly balloons past ~1 MB" — `chunkSizeWarningLimit: 1000` (kB, per-chunk *warning*, not failure).
- `vite.config.ts:43` — `build.target: "es2022"`.

**Consequence for the pick:** nothing stops a 45 kB-gzip library landing in the entry chunk today. Adopt the repo's own philosophy anyway: keep the eager motion footprint ≤ ~20 kB gzip (`m` + `LazyMotion(domAnimation)`), and treat shader code as a dynamic import exactly like matrix-js-sdk/Excalidraw surfaces.

### 2. Candidate evaluations

#### motion (`npm: motion`, framer-motion successor) — v12.43.0
- **Version/pulse:** 12.43.0 released **2026-07-28** (3 days before access) — extremely active. MIT.
- **React 19:** peer deps `^18.0.0 || ^19.0.0` (npm registry). Package wraps `framer-motion@^12.43.0` + `tslib` (dependencyCount 2).
- **Bundle cost:** bundlephobia `motion@12.43.0`: **135.6 kB min / 45.3 kB gzip** (un-treeshaken ceiling). motion.dev's own guide: `motion` component ~34 kB gzip floor; `m` + `LazyMotion` ≈ **4.6 kB initial**, feature packs `domAnimation` **+15 kB**, `domMax` **+25 kB**; `useAnimate` mini **2.3 kB** (pure WAAPI) / hybrid **17 kB**. Sizes are Rollup-measured per motion.dev.
- **Reduced motion (best in class):** `<MotionConfig reducedMotion="user">` auto-disables transform/layout animations while preserving opacity; `useReducedMotion()` hook for bespoke logic (motion.dev accessibility guide).
- **WKWebView notes:** mini/useAnimate path uses WAAPI → compositor-friendly in WebKit; springs run on rAF in JS but only animate transforms/opacity. No known WKWebView-specific blockers. [INFERENCE — no vendor doc found; based on engine architecture described in motion.dev docs.]
- **SSR/RSC:** works in RSC trees as client components; irrelevant here (Vite SPA, no SSR).

#### react-spring (`@react-spring/web`) — v10.1.2
- **Version/pulse:** 10.1.2 released 2026-06-24 — maintained. MIT.
- **React 19:** peer `^16.8 || ^17 || ^18 || ^19` ✓.
- **Bundle cost:** bundlephobia `@react-spring/web@10.1.2`: **52.4 kB min / 20.1 kB gzip** (5 deps: animated/core/shared/types + csstype).
- **Reduced motion:** **no built-in media-query handling.** Only a global kill switch: `Globals.assign({ skipAnimation: true })` (verified `skipAnimation` in `@react-spring/shared@10.1.2` dist). Wiring `matchMedia('(prefers-reduced-motion)')` is manual.
- **Fit:** physics springs are good, but the API overlaps ~100% with Motion for our targets while lacking a11y and exit-animation ergonomics (`Transition` exists but AnimatePresence is more idiomatic in 2026). X design-engineer mindshare has moved to Motion (see §6).

#### @formkit/auto-animate — v0.10.0
- **Version/pulse:** 0.10.0 released 2026-07-10 — alive but 0.x. MIT.
- **Bundle cost:** bundlephobia: **8.3 kB min / 3.2 kB gzip**, **0 deps**. One line: `useAutoAnimate()` ref parent → child add/remove/reorder transitions.
- **Reduced motion:** **none.** Zero hits for `reduced`/`prefers` in the README (accessed 2026-07-31) — you'd gate it yourself.
- **Fit:** lovely for non-virtualized lists (room list, member list). **Do not apply to the react-virtual timeline** — auto-animate FLIP-measures DOM children; virtualization constantly inserts/removes off-screen rows, producing phantom animations. [INFERENCE from FLIP mechanics + virtualizer behavior.]

#### GSAP — v3.15.0 (+ `@gsap/react` v2.1.2)
- **License (verified):** npm license field = *"Standard 'no charge' license: https://gsap.com/standard-license"* — **proprietary-but-free, not OSI-approved**. Since 3.13 (2025-04-29, gsap.com blog) the entire toolset incl. former Club plugins (SplitText, MorphSVG…) is **free even for commercial use**, thanks to Webflow; still actively developed by the original team. (One X post in the grok scan claimed "now MIT" — **false per npm registry**; X ≠ spec.)
- **Version/pulse:** 3.15.0 released 2026-04-13 — active. `@gsap/react` 2.1.2 (2025-01-15, 551 B gzip) provides `useGSAP()` (context-safe cleanup).
- **Bundle cost:** bundlephobia `gsap@3.15.0`: **70.6 kB min / 27.4 kB gzip** core, 0 deps; plugins add more (tree-shakeable).
- **React 19:** framework-agnostic DOM tweens; `useGSAP` handles effect cleanup. Compatible but **imperative-by-design**: you animate selectors/refs, not state — an impedance mismatch for Radix-driven, state-first UI.
- **Reduced motion:** `gsap.matchMedia()` (added 3.11) has first-class `prefers-reduced-motion` condition support with auto-revert (gsap.com docs). Manual but well-tooled.
- **Fit:** right tool for scroll theater/marketing; overkill and wrong paradigm for chat chrome. SplitText is tempting for shimmer text, but shimmer is a pure-CSS gradient-mask job.

#### @paper-design/shaders-react — v0.0.78
- **What it pulls in:** `@paper-design/shaders` (same version) and nothing else — **zero transitive deps, no three.js**. README: "Zero-dependency HTML canvas shaders." Dist confirmed: `getContext("webgl2", …)` in `shader-mount.js` → **requires WebGL2** (Safari 15+, fine at our 16.4 floor). Apache-2.0.
- **Version/pulse:** 0.0.78 released 2026-07-27 — very active, but **0.0.x: README says "Please pin your dependency – we will ship breaking changes."**
- **Bundle cost:** bundlephobia `@paper-design/shaders-react@0.0.78`: **251.3 kB min / 75.6 kB gzip** (dependencyCount 1). Too heavy for eager startup in this repo's culture → dynamic import on AI-panel mount.
- **Reduced motion:** **none in code** (0 hits for `prefers-reduced-motion`/`reducedMotion` across dist). Gate manually: don't mount, or set `speed={0}` + a static frame, under `useReducedMotion`.
- **Perf:** always-on rAF WebGL loop; fine for a small orb canvas, wasteful as an app-wide backdrop on battery. [INFERENCE from architecture; vendor claims "very lightweight, maximum performance" without numbers.]

#### View Transitions API (native)
- **Browser support (MDN BCD, accessed 2026-07-31):** `document.startViewTransition` — Chrome 111 (2023-03), **Safari 18 (2024-09, macOS Sequoia)**, **Firefox 144 (2025-10-14)**. Firefox 144 made same-document VT **Baseline Newly available** (web.dev, 2025-10-16); Firefox lacks cross-document VT and (initially) view-transition types.
- **React 19 `<ViewTransition>` status:** **Canary/Experimental only** — react.dev reference page header says `version: canary` (accessed 2026-07-31); the React 19.2 release blog (2025-10-01) does *not* ship it (only "prepares apps for supporting `<ViewTransition>` for Suspense"); npm `react` latest stable is 19.2.8. So: no ergonomic React wrapper in stable React 19. You can call `startViewTransition` manually, but it fights React's commit timing without the canary coordination.
- **WKWebView:** requires macOS 15+ WebKit. On our Safari 16.4 floor: **absent**. Progressive enhancement at best (e.g., room-switch crossfade with `'startViewTransition' in document` guard). React's own docs also remind: it does **not** auto-honor `prefers-reduced-motion` — you must gate with the CSS media query.
- **Cost:** 0 kB. Verdict: revisit in 12–18 months; not the primary mechanism in 2026.

#### Pure CSS (Tailwind v4 + tw-animate-css + `linear()` springs)
- **Tailwind v4 built-ins:** `transition-*`, `duration-*`, `ease-*`, `delay-*`, `animate-{spin,ping,pulse,bounce}` + arbitrary `animate-[…]`, `starting:` variant (`@starting-style` enter transitions), `data-[state=…]` variants that pair directly with Radix's `data-state` attributes (popover/dropdown open/close) — zero JS.
- **tw-animate-css v1.4.0** (MIT, 2025-09-24): the Tailwind-v4-native, CSS-first successor to `tailwindcss-animate` (which is **stale: v1.0.7, 2023-08-28**, legacy v3 JS plugin). bundlephobia: **8.2 kB min / 1.1 kB gzip**; provides `animate-in/out`, `fade-*`, `zoom-*`, `slide-*`, `blur-in`, `spin-in`, plus Radix-height-aware `accordion-down/up` & `collapsible-down/up`. Unused animations are tree-shaken out of the emitted CSS. Warning in README: v2.0.0 will have breaking changes.
- **`linear()` spring easings:** MDN BCD — Chrome 113, **Safari 17.2**, Firefox 112. Below our 16.4 floor → always pair `ease-[linear(…)]` with a `cubic-bezier()` fallback via `@supports` or a fallback class (CSS ignores an unparseable timing function only if the whole declaration is invalid — so declare fallback first, override second).
- **`@starting-style`** (Tailwind `starting:`): Chrome 117, **Safari 17.5**, Firefox 129 — also below floor; treat as enhancement, not baseline.
- **Reduced motion:** `@media (prefers-reduced-motion: reduce)` — Safari 10.1+, universal in WKWebView. Convention to adopt: one `@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; } }` guard in `global.css` (repo currently has **zero** motion/reduced-motion CSS — grep of `src/styles/global.css` for `prefers-reduced-motion|@keyframes|animation|transition` returned no matches).

### 3. WKWebView specifics (Tauri v2, macOS)

Tauri uses **system WKWebView**, a core macOS component updated only with OS updates (v2.tauri.app webview-versions; its table maps macOS → Safari/WebKit, e.g. Monterey 12.5 → Safari 15.6.1/WebKit 613.3.9). The repo's effective floor is set by **Tailwind v4's baseline: Chrome 111 / Safari 16.4 / Firefox 128** (tailwindcss.com/docs/compatibility).

| Feature | First Safari | OK at floor (16.4)? | Note |
|---|---|---|---|
| `prefers-reduced-motion` | 10.1 | ✓ | universal in WKWebView |
| WebGL2 | 15 | ✓ | paper shaders viable |
| OffscreenCanvas | 16.4 | ✓ (edge of floor) | shader worker offload possible |
| `backdrop-filter` | 9 **with `-webkit-` prefix; unprefixed only 18** | ⚠ | Tailwind v4 emits **no vendor prefixes** → `backdrop-blur-*` silently no-ops on WebKit < 18 unless you add `-webkit-backdrop-filter` manually. Perf: WebKit's own blog: "forces the engine to perform more rendering passes… impact on performance"; web.dev: "may harm performance. Test it before deploying." Keep blur radii small, surfaces few. |
| `linear()` easing | 17.2 | ✗ | fallback `cubic-bezier()` required |
| `@starting-style` | 17.5 | ✗ | enhancement only |
| View Transitions | 18 (macOS 15+) | ✗ | enhancement only |

### 4. Accessibility comparison (prefers-reduced-motion)

| Candidate | Built-in? | Mechanism |
|---|---|---|
| motion | **Yes, best-in-class** | `<MotionConfig reducedMotion="user">` auto-swaps transforms→opacity; `useReducedMotion()` hook |
| react-spring | No | manual; only global `Globals.assign({skipAnimation: true})` kill switch |
| auto-animate | No | manual gating |
| GSAP | Partial | `gsap.matchMedia()` conditions `{ reduceMotion: "(prefers-reduced-motion: reduce)" }` with auto-revert — manual but first-class |
| paper shaders | No | manual (don't mount / `speed=0`) |
| View Transitions | No | react.dev: "React doesn't automatically disable animations" — CSS media query gate required |
| Pure CSS | Platform-native | `@media (prefers-reduced-motion: reduce)` — the idiomatic, zero-JS solution |

### 5. Decision matrix

| Candidate | Version (accessed 2026-07-31) | License | gzip cost (+ source) | React 19 OK? | Reduced-motion story | Maintenance (last release) | WKWebView risk |
|---|---|---|---|---|---|---|---|
| **motion** | 12.43.0 | MIT | 45.3 kB ceiling; 4.6+15 kB with `m`+LazyMotion ([bundlephobia](https://bundlephobia.com/package/motion@12.43.0), [motion.dev](https://motion.dev/docs/react-reduce-bundle-size)) | ✓ (peer ^18‖^19) | Built-in (`MotionConfig`, `useReducedMotion`) | 2026-07-28 — very active | Low (WAAPI mini path) |
| **react-spring** | 10.1.2 | MIT | 20.1 kB ([bundlephobia](https://bundlephobia.com/package/@react-spring/web@10.1.2)) | ✓ | Manual only | 2026-06-24 — active | Low |
| **auto-animate** | 0.10.0 | MIT | 3.2 kB, 0 deps ([bundlephobia](https://bundlephobia.com/package/@formkit/auto-animate@0.10.0)) | ✓ (hook) | None | 2026-07-10 — active, 0.x | Low |
| **GSAP** | 3.15.0 | **Proprietary "no charge"** (free incl. commercial; not OSI) | 27.4 kB core ([bundlephobia](https://bundlephobia.com/package/gsap@3.15.0)); @gsap/react 551 B | ✓ via `useGSAP` | `gsap.matchMedia()` conditions | 2026-04-13 — active | Low |
| **paper shaders** | 0.0.78 | Apache-2.0 | **75.6 kB** ([bundlephobia](https://bundlephobia.com/package/@paper-design/shaders-react@0.0.78)) | ✓ (peer ^18‖^19) | None | 2026-07-27 — very active, **pin 0.0.x** | Needs WebGL2 (✓ floor 16.4); GPU/battery cost |
| **View Transitions** | n/a (platform) | n/a | 0 kB | ⚠ `<ViewTransition>` **Canary-only**; manual `startViewTransition` only | Manual (CSS gate) | Baseline since Firefox 144 (2025-10) | **Absent below Safari 18/macOS 15** |
| **Pure CSS** (TW v4 + tw-animate-css) | TW 4.x / 1.4.0 | MIT | 1.1 kB (tree-shaken) ([bundlephobia](https://bundlephobia.com/package/tw-animate-css@1.4.0)) | ✓ | Native media query | tw-animate-css 2025-09-24; tailwindcss-animate **dead (2023-08)** | `linear()` 17.2+, `starting:` 17.5+ — below floor, need fallbacks |

### 6. X zeitgeist cross-check (grok headless, 2026-07-31 — sentiment, not spec)

Design-engineer consensus on X in 2025–2026 matches this matrix: **Motion is the de-facto React product-UI stack** (@emilkowalski shipping `useSpring` work and a `/motion-react` debugging skill, 2026-03/07; @motiondotdev Motion UI components via shadcn CLI, 2026-07-23); **CSS/`linear()` is the rising default for discrete micro-interactions** (@argyleink, @jh3yy, @jakubkrehel "CSS transitions for interruptible intent; keyframes for one-shots", 2026-03-05); **GSAP = cinematic/scroll/marketing** (@codrops, @betawaxx) with some "everything is flying" backlash (@0xOrkward, 2026-07-29); **react-spring is nearly absent** from high-engagement threads ("de facto = Motion, react-spring = niche physics", @kevinbrown201, 2026-07-20). Nuance recorded: `linear()` gives spring-*looking* fixed-duration curves; true velocity-preserving interruptible springs still need JS (@ozzyxs1a, @gabriell_lab, 2026-07). Representative URLs in Sources #24.

## Recommendation

**Primary — hybrid, layered by job:**

1. **Layer 0 — CSS-only (cost ~1 kB):** `tw-animate-css` + Tailwind v4 `transition-*`/`data-[state=…]` utilities for hover/press/focus, Radix dropdown/popover enter-exit, toast fades, typing-indicator dot keyframes, shimmer text (gradient mask + `background-position` keyframe). Add the global `prefers-reduced-motion` guard to `src/styles/global.css`. Use `ease-[linear(…)]` springs **with cubic-bezier fallback** until we drop < Safari 17.2.
2. **Layer 1 — Motion (`motion/react`), budgeted:** `import * as m from "motion/react-m"` + `<LazyMotion features={domAnimation}>` (≈19.6 kB gzip total, ≤ the repo's informal tolerance; optionally dynamic-import the feature pack like `load-surface.ts` does for boards). Use for: send-button press spring, message-send/receive pop with velocity, toast stack reorder, typing-indicator bounce, `AnimatePresence` exits, future drag gestures. Wrap the app in `<MotionConfig reducedMotion="user">`.
3. **Layer 2 — shaders, lazy (AI presence):** `@paper-design/shaders-react` behind `React.lazy`/dynamic `import()`, mounted only when the AI panel/orb is visible; pin `0.0.78`; gate on `useReducedMotion()` (static frame when reduced) and hide on battery-saver. WebGL2 is safe at our floor.
4. **View Transitions:** progressive enhancement only, feature-detected (`'startViewTransition' in document`), e.g. room-switch crossfade on macOS 15+; never the only path.

**Fallback — if Motion's 20 kB or API churn is rejected:** CSS-only Layer 0 **+ `@formkit/auto-animate` (3.2 kB)** for non-virtualized list add/remove (room list, members), accepting no true springs and manual reduced-motion gating. This covers ~80% of the juice targets at ~4 kB total.

**Explicitly NOT picked, and why:**
- **GSAP** — proprietary no-charge license (compliance friction vs MIT stack), imperative tween model fights our declarative Radix/state architecture, and its strengths (timelines, scroll) aren't our surfaces. SplitText shimmer is replaceable by a CSS mask.
- **react-spring** — same physics job as Motion but no built-in reduced-motion, weaker ecosystem momentum; adopting it would be a second convention beside Motion with no payoff.
- **View Transitions as primary** — absent below Safari 18 (macOS 15) and React's `<ViewTransition>` is Canary-only as of 2026-07-31.
- **`@paper-design/shaders-react` in the eager bundle** — 75.6 kB gzip eager violates this repo's dynamic-import discipline; 0.0.x breakage risk; no a11y handling. Lazy-mount only.
- **tailwindcss-animate** — unmaintained since 2023-08, legacy v3 plugin system; superseded by tw-animate-css.
- **Layout/exit animation inside the react-virtual timeline** — rows unmount on scroll; FLIP/layout animations there produce ghosts and thrash the virtualizer's measurements. Enter-only CSS on row mount.

## Pattern catalog

| Pattern | What it is | Seen at | Implementation sketch | Cost (bundle/perf) | Chat applicability (1–5) + where |
|---|---|---|---|---|---|
| `m` + LazyMotion budgeting | Motion tree-shaken entry with feature pack | motion.dev docs | `import * as m from "motion/react-m"`; `<LazyMotion features={domAnimation}>` | ~4.6+15 kB gzip | 5 — every JS spring surface |
| `MotionConfig reducedMotion="user"` | auto transform→opacity swap for RM users | motion.dev a11y guide | one wrapper at root | 0 | 5 — app root |
| Radix `data-state` + tw-animate-css | CSS enter/exit driven by Radix attributes | tw-animate-css README, shadcn school | `data-[state=open]:animate-in data-[state=closed]:animate-out fade-in zoom-in-95` | ~1 kB CSS | 5 — dropdown, popover, context menus |
| CSS `linear()` spring easing | spring-feel fixed-duration easing in pure CSS | @k_grajeda generator, @argyleink | `ease-[linear(0,0.34,…,1)]` + cubic-bezier fallback | 0 | 4 — buttons, toggles (needs ≥17.2 or fallback) |
| `starting:` enter transitions | `@starting-style` initial frame for enter | Tailwind v4 docs | `starting:opacity-0 transition-opacity` | 0 | 3 — non-Radix enters (≥17.5 only) |
| AnimatePresence exits | deferred unmount for exit animations | Motion idiom | `<AnimatePresence>{open && <m.div exit=…/>}` | in domAnimation pack | 4 — toasts, modals (NOT virtualized rows) |
| Spring press feedback | scale-on-press with velocity handoff | @emilkowalski / animations.dev school | `<m.button whileTap={{scale:0.96}} transition={{type:"spring",bounce:0.3}}>` | in pack | 5 — send button, reaction chips |
| Typing indicator (CSS) | 3-dot stagger keyframes | 04-chat-juice brief | `@keyframes` dot bounce, `animation-delay` stagger, RM → static dots | 0 | 5 — typing indicator |
| Shimmer text (CSS mask) | moving gradient clipped to text | AI chat UIs | `bg-clip-text` + animated `background-position`, RM → static | 0 | 5 — AI "thinking" states |
| Thinking orb (WebGL2 shader) | animated mesh-gradient/dither orb | paper-design Startpage reference | `React.lazy(() => import("@paper-design/shaders-react"))`, small canvas, `speed` gated by RM | 75.6 kB **lazy only**; GPU loop | 3 — AI presence, behind dynamic import |
| auto-animate list FLIP | one-line add/remove/reorder transitions | formkit docs | `useAutoAnimate()` on room-list `<ul>` | 3.2 kB | 3 — room/member lists (never the timeline) |
| Manual View Transition | `document.startViewTransition` crossfade | Baseline 2025 | feature-detect + `::view-transition-old/new` CSS; RM-gated | 0 | 2 — room switch, macOS 15+ only |
| backdrop-blur surfaces | frosted panels | iOS/macOS idiom | `backdrop-blur-sm` **+ manual `-webkit-backdrop-filter`**; keep radius ≤ sm | perf: extra render passes (WebKit blog) | 3 — titlebar, composer overlay; test on WebKit |
| gsap.matchMedia RM pattern | media-query-scoped animation setup | gsap docs | `mm.add({reduceMotion:"(prefers-reduced-motion: reduce)"}, …)` | 27.4 kB core | 1 — only if GSAP ever adopted |

## Sources

Access date for all: 2026-07-31.

1. npm registry — `motion` (12.43.0, MIT, released 2026-07-28, peer `^18‖^19`): https://registry.npmjs.org/motion
2. Bundlephobia — `motion@12.43.0` (135.6 kB min / 45.3 kB gzip, 2 deps): https://bundlephobia.com/package/motion@12.43.0
3. Motion docs — "Reduce bundle size" (m+LazyMotion 4.6 kB, domAnimation +15 kB, useAnimate mini 2.3 kB): https://motion.dev/docs/react-reduce-bundle-size
4. Motion docs — "Create accessible animations in React" (`MotionConfig reducedMotion="user"`, `useReducedMotion`): https://motion.dev/docs/react-accessibility
5. npm registry — `@react-spring/web` (10.1.2, MIT, 2026-06-24, peer incl. ^19): https://registry.npmjs.org/@react-spring/web · Bundlephobia: https://bundlephobia.com/package/@react-spring/web@10.1.2
6. `@react-spring/shared@10.1.2` dist tarball — `skipAnimation` global verified in `react-spring_shared.modern.mjs`: https://registry.npmjs.org/@react-spring/shared/-/shared-10.1.2.tgz
7. Bundlephobia — `@formkit/auto-animate@0.10.0` (8.3 kB min / 3.2 kB gzip, 0 deps): https://bundlephobia.com/package/@formkit/auto-animate@0.10.0 · README (no reduced-motion mention): https://github.com/formkit/auto-animate
8. GSAP blog — "3.13 release" (2025-04-29): GSAP 100% free incl. all bonus plugins, even commercial, via Webflow: https://gsap.com/blog/3-13
9. npm registry — `gsap` (3.15.0, 2026-04-13; license "Standard 'no charge' license"): https://registry.npmjs.org/gsap · License text: https://gsap.com/standard-license/ · Bundlephobia: https://bundlephobia.com/package/gsap@3.15.0
10. GSAP docs — `gsap.matchMedia()` (prefers-reduced-motion conditions, added 3.11): https://gsap.com/docs/v3/GSAP/gsap.matchMedia() · `@gsap/react` npm (2.1.2, 551 B gzip): https://bundlephobia.com/package/@gsap/react@2.1.2
11. paper-design/shaders README ("zero-dependency HTML canvas shaders", pin 0.0.x): https://github.com/paper-design/shaders · Bundlephobia `@paper-design/shaders-react@0.0.78` (251.3 kB min / 75.6 kB gzip): https://bundlephobia.com/package/@paper-design/shaders-react@0.0.78 · dist tarball (getContext("webgl2"), 0 reduced-motion hits): https://registry.npmjs.org/@paper-design/shaders/-/shaders-0.0.78.tgz
12. react.dev — `<ViewTransition>` reference (header: `version: canary`, "only available in React's Canary and Experimental channels"; no auto reduced-motion): https://react.dev/reference/react/ViewTransition
13. react.dev — React 19.2 blog (2025-10-01; ships Activity/useEffectEvent, only *prepares* for ViewTransition): https://react.dev/blog/2025/10/01/react-19-2 · npm `react` dist-tags (latest 19.2.8): https://registry.npmjs.org/react
14. MDN browser-compat-data — `api/Document.startViewTransition` (chrome 111 / safari 18 / firefox 144): https://github.com/mdn/browser-compat-data/blob/main/api/Document.json
15. web.dev — "Same-document view transitions are now Baseline Newly available" (2025-10-16, Firefox 144): https://web.dev/blog/same-document-view-transitions-are-now-baseline-newly-available · MDN Firefox 144 release notes: https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/144
16. MDN browser-compat-data — `css.types.easing-function.linear-function` (chrome 113 / safari 17.2 / firefox 112); `css/at-rules/starting-style` (chrome 117 / safari 17.5 / firefox 129): https://github.com/mdn/browser-compat-data/tree/main/css
17. MDN browser-compat-data — `css/properties/backdrop-filter` (safari 9 prefixed `-webkit-`, unprefixed 18); `api/OffscreenCanvas` (safari 16.4); `api/WebGL2RenderingContext` (safari 15); `css/at-rules/media/prefers-reduced-motion` (safari 10.1): https://github.com/mdn/browser-compat-data
18. Tauri v2 docs — "Webview Versions" (WKWebView = system component, updated with macOS; macOS↔WebKit table): https://v2.tauri.app/reference/webview-versions/
19. Tailwind CSS v4 docs — Compatibility (baseline Chrome 111 / Safari 16.4 / Firefox 128): https://tailwindcss.com/docs/compatibility
20. WebKit blog — "Introducing Backdrop Filters" ("forces the engine to perform more rendering passes… impact on performance"): https://webkit.org/blog/3632/introducing-backdrop-filters/ · web.dev backdrop-filter ("may harm performance"): https://web.dev/articles/backdrop-filter
21. tw-animate-css README (CSS-first v4 replacement; tree-shaken; v2 breaking-change warning): https://github.com/Wombosvideo/tw-animate-css · Bundlephobia (1.1 kB gzip): https://bundlephobia.com/package/tw-animate-css@1.4.0 · tailwindcss-animate npm (1.0.7, 2023-08-28, stale): https://registry.npmjs.org/tailwindcss-animate
22. grok CLI headless X scan, 2026-07-31 (one bounded question; sentiment only): Motion de-facto — https://x.com/emilkowalski/status/2028843378582991203 , https://x.com/motiondotdev/status/2080281564659831187 ; CSS-first — https://x.com/jakubkrehel/status/2029606353841311865 , https://x.com/argyleink/status/1876735240967782429 , https://x.com/artur_bien/status/2081867740181086512 ; springs-vs-CSS — https://x.com/ozzyxs1a/status/2083168039462195248 ; react-spring niche — https://x.com/kevinbrown201/status/2079206117863784593 ; GSAP backlash — https://x.com/0xOrkward/status/2082493664035848514
23. Repo — `scripts/startup-bundle.mjs` (:20-25 LAZY_ONLY), `scripts/check-startup-bundle.mjs` (:17-18, :49-56), `package.json` (:21), `vite.config.ts` (:43, :46, :52-57)
24. Repo — `src/styles/global.css` (grep: zero existing animation/reduced-motion CSS), `package.json` deps (React ^19, @tailwindcss/vite ^4, Radix dropdown ^2.1.18 / popover ^1.1.17, @tanstack/react-virtual ^3.14.5)

## Gaps & inference

- **No enforced byte budget exists.** The "budget" reported in §1 is the full extent of the gate; the ≤20 kB eager-motion target is my derived recommendation from repo culture (dynamic-import discipline), not a rule found in code. [INFERENCE]
- Motion WKWebView performance claims are architectural inference from motion.dev's WAAPI-mini description; no vendor Safari benchmarks found. [INFERENCE]
- auto-animate-on-virtualizer hazard is inferred from FLIP + windowing mechanics; not tested in-repo. [INFERENCE]
- Tailwind v4 emitting no `-webkit-` prefixes (so `backdrop-blur-*` no-ops on WebKit < 18) follows from the v4 compatibility docs' modern-browser stance; the exact emitted CSS was not built and inspected here. [INFERENCE — cheap to verify with one `vite build` + grep of dist CSS.]
- Paper-shaders real-world GPU/battery cost on WKWebView unmeasured; vendor's "maximum performance" claim carries no numbers. Needs a spike when the AI orb is built. [INFERENCE]
- The grok X scan is one bounded pass; handles/URLs are leads the orchestrator may re-verify in wave 2. One X claim ("GSAP now MIT") was verified **false** against the npm registry license field — recorded as an example of why X ≠ spec.
- Whether chat targets Linux/Windows Tauri builds (WebKitGTK/WebView2 matrices differ — WebKitGTK ~Safari 15-16 equivalents on older distros) was out of scope; macOS WKWebView was the brief.
