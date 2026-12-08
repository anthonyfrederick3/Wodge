# Reference schools & the copy-paste UI ecosystem

**Status:** complete 2026-07-31 · **Owner:** ReferenceSchools · **Sources:** 27 (X: 0, web: 12, repo: 13, local vendor files: 2)

## TL;DR

- **transitions.dev** (Jakub Antalik) — 27 free + 36+ Pro copy-paste transitions; each snippet is self-contained CSS (`:root` custom properties, namespaced `t-*` classes, `prefers-reduced-motion` guard). Ships as an agent **skill** (`npx skills add Jakubantalik/transitions.dev`) and CLI (`npx transitions-pro add`). Includes **Shimmer text** and **Organic shimmer** — direct hits for our AI-thinking target.
- **interior.dev** — 69 single-file React micro-interactions, MIT, one dep (`motion`). Headless hook (`useX`) + styled example per file. Its DESIGN.md is a distilled motion lawbook: reserve width for every state, springs must resume mid-flight, quantize progress to discrete cells, cap staggers. Ships **typing-indicator**, **streaming-text**, **presence-avatars**, **new-items-pill** — almost a chat-juice starter kit.
- **animations.dev** (Emil Kowalski) — the theory school: springs over durations, interruptibility, transform/opacity-only, ease-out + <300ms, don't animate high-frequency/keyboard-initiated actions, reduced-motion = opacity-only. Free posts (7 Practical Tips, Great Animations) carry the same concrete values (scale 0.97 press, initial scale 0.93, 2px blur crossfade, 180ms select).
- **Oat** (knadh) — classless zero-dep UI lib, MIT, **7KB CSS + 2.9KB JS gz**. Themes via CSS vars using `light-dark()`; motion tokens `--transition-fast: 120ms`, `--transition: 200ms`. Vendored in Startpage at 7.0KB gz — the restraint baseline.
- **paper-design/shaders** — Apache-2.0, 24 WebGL shaders (dithering, mesh gradient, grain gradient, dot orbit…). React via `@paper-design/shaders-react`; Startpage vendors the IIFE build (198KB raw / 59.8KB gz). Texture-over-color school; use sparingly behind capability checks in WKWebView.
- **Ecosystem** — everything orbits the shadcn copy-paste registry model (you own the source). Best chat fits: **motion-primitives** (Text Shimmer, Text Effect, Animated Group, Morphing Dialog — MIT), **Magic UI** (Animated Shiny Text, Border Beam, Typing Animation — MIT, 21.7k★), **kokonut UI** (AI Text Loading, Particle Button — MIT). Aceternity: richest effects but **no public repo/license** — legal review before vendoring.
- The schools converge on one stack for us: **Motion (motion.dev) for springs/gestures + CSS transitions/tw-animate-css for enter-exit + copy-paste recipes**, not a component-package dependency.

## Findings

### 1. transitions.dev — "essential transitions," copy-paste essentialism

Site, repo `Jakubantalik/transitions.dev` (2,446★, accessed 2026-07-31). Creator Jakub Antalik (@jakubantalik). **No LICENSE file observed in the repo** — free snippets are published for copy-paste and the README frames them as reusable; Pro is commercial. Flag before vendoring verbatim. [INFERENCE: free-set copying is intended-use, per the site's own "copy and paste into any project" framing.]

**Format per snippet (README-verified):** semantic CSS custom properties on `:root`, transition rules namespaced under `t-*` classes, and a `@media (prefers-reduced-motion: reduce)` guard — pasteable into any project without demo markup. Each card on the site has a copy button; tabs offer **CSS** and **React** variants.

**Free set (27, from `cli/free/*.md` in repo):** accordion, avatar-group-hover, card-resize, card-tilt, checkbox-check, error-state-shake, icon-swap, input-clear-dissolve, learn-more-hover, like-button, menu-dropdown, modal, notification-badge, number-pop-in, page-side-by-side, panel-reveal, plus-menu-morph, shimmer-text, skeleton-reveal, spinning-counter, success-check, tabs-sliding, text-states-swap, texts-reveal, toast, toggle, tooltip.

**Techniques observed on the site (names + behavior):**

| Transition | Behavior / technique |
|---|---|
| Card resize | Smooth height/width resize |
| Number pop-in | Digit flip with blur + stagger |
| Notification badge | Diagonal slide with **spring pop-in** (cubic-bezier overshoot) |
| Text states swap | Cross-fade + blur swap between labels |
| Menu dropdown | **Origin-aware** open/close (transform-origin from trigger) |
| Modal / Panel reveal | Scale + fade open/close |
| Gooey plus menu | **Gooey SVG filter** (`feGaussianBlur` + `feColorMatrix` alpha contrast) — plus splits into a fan of action circles |
| Page side-by-side | Forward/back horizontal page transition |
| Icon swap | Scale + blur swap (hamburger ↔ X) |
| Success check | Fade + rotate + blur + Y-bob + **SVG path draw** |
| Avatar group hover | Hovered avatar springs up; neighbours lift with **distance falloff**, bouncy return |
| Card stack hover | Stack fans out with a spring |
| Error state shake | Cubic-bezier shake, auto-revert |
| Input clear dissolve | Per-word dissolve |
| Skeleton reveal | Pulse → content cross-fade |
| Texts reveal | Lines rise with offset stagger |
| Tabs sliding | Pill indicator follows active tab (layout animation) |
| Drag & drop physics | Drop zone morphs into image; **feTurbulence + feDisplacementMap** warp |
| Shimmer text | **Masked gradient sweep across text** (background-clip: text + animated gradient) |
| Organic shimmer | Wavy shimmer with edge glow — SVG turbulence-displaced shimmer band |
| Tooltip | **Appear-only delay, instant exit** |
| 3D tilt | Pointer-driven rotateX/Y + cursor glare |
| Dropdown menu morph | Button morphs into menu surface (shared-layout) |
| Toast | Rise + fade + blur + scale |
| Like button | Heart fills + particle burst |
| Checkbox check | **Stroke-dashoffset path draw** |
| Spinner→check morph | Spinner pops into drawn check |
| Spinning counter | Reel-style digit spin |
| Toggle | Thumb slides with **double bounce** |

**Pro:** 36+ transitions (adds confetti burst with physics, delete with smoky dissolve, pro gradient text, image open tilt…). Pricing (accessed 2026-07-31): Solo $9/mo, Team $39/mo (5 seats, +$9/extra), Lifetime $149 solo / $499 team; commercial license, unlimited projects.

**Skill/CLI format (this is the novel part):**
- `npx skills add Jakubantalik/transitions.dev` — installs SKILL.md + 18 per-transition reference files + `_root.css` into agent context (Claude Code, Cursor, Copilot, Codex, Gemini CLI). Generated from `index.html` by `build/extract.mjs` so snippets can't drift from the showcase.
- Add-on "Polish" skill: aligns existing motion to the transitions.dev **motion-token scale**.
- CLI: `npx transitions-pro add <name>` (free, no account), `list`, `login` (device flow). Refine tool: `npx transitions-refine live` injects a timeline + refine panel onto a running app.
- Agent commands: `transitions reveal | review | apply | refine | polish` (review/refine are read-only audits for ad-hoc durations and hardcoded keyframes).

**Chat fit:** shimmer-text, text-states-swap (send → sending → sent), notification-badge, toast, skeleton-reveal, tabs-sliding are 1:1 chat surfaces. Skill could drive our own implementation pass. Rating: **5**.

### 2. interior.dev — "the half-second after a click"

Repo `ddoemonn/interior` (253★, **MIT**, TypeScript/Next.js docs site, accessed 2026-07-31). Tagline: "micro-interactions for react, built for the half-second after a click." **Install model: no package** — copy one file from `components/interior/`; each file exports a headless hook (`useX`, zero class names) + a styled component built on it. **Only dependency: `motion`** (motion.dev). DESIGN.md is the real deliverable: 23 sections of law.

**The three failures it exists to fix** (docs): (1) *the button jumps* — every reachable state must **reserve its width** before it arrives (Save→Saving: both labels in one grid cell, only opacity moves); (2) *the animation cannot be interrupted* — a spring must resume from current position; (3) *motion is the only channel* — under `prefers-reduced-motion` the information still arrives, only the trip is skipped; never hide the element.

**Component set (69 files, organized by "ten moments" not widget type):** Action Feedback, Input, Async, Notification, Overlay, Navigation, Scroll, Data, Gesture, Content. Chat-relevant roster: `typing-indicator` (!), `streaming-text` (AI output), `presence-avatars`, `new-items-pill`, `like-burst`, `loading-button`, `copy-button`, `ripple`, `reorder-list`, `hold-to-confirm` (destructive actions), `long-press`, `icon-morph`, `skeleton-swap`, `value-flash` (number changed), `text-reveal`, `command-palette`, `context-menu`, `drawer`, `lightbox`, `blur-up-image` (media messages), `hide-on-scroll`, `sticky-header`, `scroll-spy`, `swipe-deck`, `slider-detents`, `live-activity`, `progress-bar`, `inline-validation`, `otp-input` (device verification!), `password-strength`, `segmented-control`, `tabs`, `tooltip-group`, `tree-view`, `wizard-steps`, `poll-results`, `sortable-table`, `tag-input`, `accordion`, `collapsible-banner`, `dropdown`, `popover`, `modal`, `expanding-search`, `filter-grid`, `load-more`, `pagination`, `show-more`, `snap-carousel`, `logo-marquee`, `reading-progress`.

**Motion laws worth stealing (DESIGN.md §5–6, §11):**
- **Invariants per component:** zero layout shift; interruptible; reduced-motion → info arrives, trip skipped; full keyboard/ARIA (screen reader gets the final value once, not 60 updates/s); one dep (`motion`); RSC-compatible; **write the DOM directly when a value changes every frame** — React must not re-render at 60fps to move a number.
- **Stagger discipline:** stagger is capped — `text-reveal` compresses per-unit stagger so total ≤ `maxDuration` (1.6s); preview delay 0.07s, body 0.14s; default entrance `0.34s, {opacity: 0, y: 10, filter: blur(5px)}`.
- **Discrete cells beat continuous bars:** long-press = 12 steps/550ms; hold-to-confirm = 20 steps/1800ms **plus** a continuous clipPath sweep ("cells are the information; the sweep is the material"); reading-progress = 24 steps on a transform. `setStep(prev => prev === s ? prev : s)` guards renders.
- **Deterministic randomness:** Knuth hash `(((i+1)*2654435761) % 997)/997` — never `Math.random` (server/client markup must agree).
- **Idle-loop bans:** no `animate-pulse`-style meaningless loops; caret blink is a **square wave** (1.06s, opacity [1,1,0,0], linear) — "a sine-fading cursor is the tell of a component that reached for animate-pulse." Typing dots survive as a "published, learned idiom."
- **Fields:** `transition-[background-color,border-color,box-shadow] duration-150` — "the one place a CSS transition beats a spring, because nothing is being dragged."
- **Color/material:** bezel/panel/well materials, radii nest (outer = inner + padding), accent `#4568FF`/`#93B0FF` reserved for *"the system is responding right now"* (focus, drop marker, progress, live drag) — persistent selection uses ink, not blue. Ink shadows `rgba(28,25,23,·)` never pure black on light.
- **Demos are replayable** — "a micro-interaction you can only watch once is a screenshot with extra steps."

**Chat fit:** highest-density source of directly applicable behavior (typing indicator, streaming text, presence avatars, hold-to-confirm leave-room, OTP device verification, copy button for code blocks). The hook/styled split matches our oklch token system — restyle is "classes only." Rating: **5**.

### 3. animations.dev (Emil Kowalski) — the theory school

Course "Animations on the Web" by Emil Kowalski (design engineer at Linear, ex-Vercel; author of Sonner and Vaul). Site (accessed 2026-07-31): **11,632 students**, enrollment closed, next window **Aug 25 for 10 days**; waitlist gets two free preview lessons. Custom platform; practice in **CSS Animations + Framer Motion**; chapters incl. "Spring animations" under "Making it feel right." shadcn: "I say this every time, but this is the course you want" (site testimonial). Price not visible pre-enrollment [not captured].

**Free public principles** (emilkowal.ski posts, accessed 2026-07-31):

*Great Animations* — the six laws:
1. **Feel natural** → spring animations (stiffness/damping/mass), things don't appear/disappear instantly.
2. **Fast** → `ease-out` (fast start = responsive), **usually < 300ms**; faster spinners improve perceived performance.
3. **Purpose** → pace animations; **never animate keyboard-initiated actions** (repeated 100s of times/day — Raycast has none "and it feels right").
4. **Performant** → animate **`transform` and `opacity` only** (composite-only); use CSS/WAAPI (hardware-accelerated) when the main thread is busy. Cites the Vercel dashboard bug: Shared Layout Animation on the active tab **dropped frames** during page load → fixed by moving to CSS.
5. **Interruptible** → user can change state mid-animation; CSS **transitions** interrupt smoothly, keyframes restart — prefer transitions when not using springs.
6. **Accessible** → `prefers-reduced-motion: reduce` → swap movement for opacity-only (`useReducedMotion` in Motion).
Plus *feel right*: Sonner deliberately uses a **slower `ease`** (not ease-out) "to feel more elegant" — timing must match the product's vibe.

*7 Practical Animation Tips* — concrete values:
- **Scale buttons on press:** `transform: scale(0.97)` on `:active`.
- **Never animate from `scale(0)`** — start ≥ 0.9 (demo uses 0.93); scale(0) "comes out of nowhere."
- **No delay on subsequent tooltips** — first tooltip delayed, rest instant (Base UI: `[data-instant] { transition-duration: 0ms }`; Radix behaves the same).
- **Ease-out for anything entering/exiting**; built-in CSS easings are "not strong enough" → custom curves (easings.co).
- **Origin-aware popovers** — `transform-origin` from the trigger; Radix exposes `var(--radix-dropdown-menu-content-transform-origin)`, Base UI `var(--transform-origin)`.
- **Keep it fast** — 180ms select vs 400ms; remove animations seen tens/hundreds of times a day.
- **Blur as a bridging device** — add ~`2px` `filter: blur()` to cross-fades between states; "tricks the eye into seeing a smooth transition."
- Tooltip CSS reference: `transition: transform 0.125s ease-out, opacity 0.125s ease-out` with `[data-starting-style]`/`[data-ending-style]`.

**Emil's libraries:** **Sonner** (toast, `emilkowalski/sonner`, MIT, 12,746★) — toast() API, swipe-to-dismiss, the reference for "feel right" timing. **Vaul** (drawer, `emilkowalski/vaul`, MIT, 8,524★) — snap points, scale-background iOS effect; **README warns the repo is unmaintained** (accessed 2026-07-31) — treat as reference code, not a dependency. New course `aiforui.dev` (AI for UI) in early access. No post titled "Building magic animations" exists; closest are "Great Animations" and "Building an animation course" (gap noted below).

**Chat fit:** this is the *why* behind every other school — adopt the six laws as review criteria, and the tip values as our motion tokens (0.97 press, 0.93 initial scale, 125–180ms overlays, blur-bridge swaps). Rating: **5** (as doctrine; it's a course, not a library).

### 4. Oat — classless restraint

`knadh/oat` (5,439★, **MIT**, accessed 2026-07-31), docs at oat.ink. "Ultra-lightweight HTML+CSS semantic UI library, zero dependencies." **Size: 7KB CSS + 2.9KB JS min+gzip** (vendor copy in Startpage: `oat.min.css` 31,299 B raw → **6,999 B gzipped** — matches). Sub-v1: "likely to have breaking changes until v1." Aesthetic "influenced by the shadcn aesthetic" but classless: `<button>`, `<input>`, `<dialog>`, `role="button"` styled directly; dynamic components are WebComponents with minimal JS.

**Components:** accordion, alert, avatar, badge, breadcrumb, button, card, dialog, dropdown, form, grid, meter, pagination, progress, sidebar, skeleton, spinner, switch, table, tabs, taginput, toast, tooltip, typography, upload + utilities; a dedicated `src/css/animations.css` layer exists.

**Theming (from `src/css/01-theme.css`):** one `@layer theme` with ~25 CSS vars using **`light-dark()`** for automatic system dark mode — shadcn-style token names (`--background/--foreground/--card/--primary/--muted/--accent/--border/--ring`), zinc-ramp hex values, spacing scale, radius scale, and **motion tokens**: `--transition-fast: 120ms cubic-bezier(0.4, 0, 0.2, 1)`, `--transition: 200ms cubic-bezier(0.4, 0, 0.2, 1)`. `[data-variant]` maps semantic colors.

**Why it fit Startpage:** single vendored file, zero build, classless (no markup pollution in hand-written HTML), dark mode free via `light-dark()`, and the whole theme is overridable by redefining a handful of vars. **For Chat:** we already have Tailwind v4 + oklch tokens, so Oat itself is redundant — but its token discipline (two motion durations total, `light-dark()` theming) is the restraint benchmark, and its classless skeleton/spinner/toast CSS is stealable for non-React surfaces (login, error pages). Rating: **2** for Chat code, **4** as philosophy.

### 5. paper-design/shaders — texture over color

`paper-design/shaders` (3,233★, **Apache-2.0**, Lost Coast Labs / paper.design, accessed 2026-07-31). Zero-dependency WebGL canvas shaders; designs made in Paper export to code. **Consumption:** `npm i @paper-design/shaders-react` (React) or `@paper-design/shaders` (vanilla); **0.0.x versioning — pin the dependency** (README warning). Startpage vendors the IIFE build (`vendor/paper-shaders.js`: 198,012 B raw, **59,764 B gzipped**, global `PaperShaders`).

**Shader catalog (24, from shaders.paper.design):**
- *Image filters:* paper-texture, fluted-glass, water, image-dithering, halftone-dots, halftone-cmyk
- *Logo animations:* heatmap, liquid-metal, gem-smoke
- *Effects:* mesh-gradient, static-mesh-gradient, static-radial-gradient, **dithering**, **grain-gradient**, dot-orbit, dot-grid, warp, spiral, swirl, waves, neuro-noise, perlin-noise, simplex-noise, voronoi, **pulsing-border**, metaballs, color-panels, smoke-ring, god-rays

**API shape:** `<MeshGradient colors={[...]} distortion swirl speed style={{width,height}} />`; every shader has color/scale/speed params; `static-*` variants render one frame (zero ongoing GPU cost). Bundle internals observed in the IIFE: `ShaderMount` class with per-shader canvas + rAF loop, **built-in resolution cap (maxPixelCount = 1920×1080×4)**, min/max pixel-ratio params, and Safari detection — i.e. perf guardrails are first-class. Perf claims beyond that ("ultra fast," "maximum performance") are vendor marketing, unverified by us.

**Chat fit:** animated dithering/grain backdrop for login, empty states, or a subtle timeline texture; **pulsing-border** and **metaballs/dot-orbit** are candidate thinking-orb bases; **image-dithering** could be a distinctive media placeholder. WKWebView supports WebGL, but GPU on desktop Tauri means: one canvas max, gate behind capability check, prefer `static-*` or speed≈0.05, honor reduced-motion. 59.8KB gz is significant against our startup-bundle gate — load lazily (dynamic import), never in the startup chunk. Rating: **3** (accent surfaces only).

### 6. Copy-paste ecosystem scan (secondary evidence OK; star counts = GitHub API 2026-07-31)

All seven orbit the **shadcn/ui distribution model**: CLI registry copy-paste, you own the source, no npm dependency. None publish bundle sizes (per-component cost by construction).

| Library | What | License | Install | Chat-relevant pieces |
|---|---|---|---|---|
| **shadcn/ui** (120,227★) | The base registry; React 19 + Tailwind v4 official | MIT | `npx shadcn add` | `tw-animate-css` is the official animation layer (tailwindcss-animate **deprecated 2025-03-19**); animations ride Radix/Base UI `data-state` attributes; Spinner docs example is literally a "Send a message…" input; Skeleton, Sonner, Sidebar, Resizable |
| **motion-primitives** (ibelick, 5,777★) | Motion-first primitives | MIT | copy-paste / shadcn-style CLI; dep `motion` | **Text Shimmer** (+ Wave variant), **Text Effect** (per-char/word/line), **Animated Group** (one-variants list stagger), **Morphing Dialog** (media lightbox), **Toolbar Expandable** (composer), Progressive Blur, Text Scramble, Border Trail |
| **Magic UI** (21,755★) | 150+ animated components | MIT | `@magicui/<name>` registry | **Animated Shiny Text** (thinking shimmer), **Typing Animation**, **Animated List**, **Avatar Circles**, **Border Beam** (CSS offset-path beam — E2EE-verified accent), Shimmer/Pulsating buttons, Blur Fade |
| **kokonut UI** (1,985★) | 100+ components, Tailwind v4 | MIT | `@kokonutui/<name>` registry | **AI Text Loading** (purpose-built "AI is thinking" states), **AI Input Selector** (composer+model picker), **Shimmer Text**, **Particle Button** (send feedback), Hold Button, Action Search Bar (⌘K) |
| **cult-ui** (6,008★) | Animated components + AI-agent patterns | MIT | shadcn CLI / v0 | **Dynamic Island** (transient status pill), **Direction Aware Tabs**, **Sortable List** (pinned rooms), Border Beam Button, Typewriter, choice-poll (in-chat polls), ai-elements |
| **Aceternity UI** | 200+ effects, landing-page oriented | **none — no public repo** (verified 404) | site copy-paste / registry JSON | Text Generate Effect (streaming feel), **Stateful Button** (click→spinner→success — send button), Animated Tooltip (avatar rows), Aurora Background. ⚠️ several WebGL/canvas pieces (Vortex, 3D Globe) risky in WKWebView; **legal review before vendoring** |
| **tweakcn** (10,220★) | Visual shadcn theme editor (not a component lib) | Apache-2.0 | hosted tool, paste generated CSS | Edits `:root`/`.dark` pairs live → exports Tailwind v4 `@theme` block; fastest path to our dark-mode token set; no motion |

Access caveats: motion-primitives.com and cult-ui.com returned HTTP 429 to the fetcher on 2026-07-31; facts verified via GitHub repos instead.

### 7. Philosophy per school

- **transitions.dev — copy-paste essentialism:** (a) ship only the ~30 transitions every app actually needs, each self-contained CSS with tokens + reduced-motion guard; (b) meet the agent era halfway — the skill/CLI/Refine tooling *is* the product; (c) every recipe names its behavior ("origin-aware," "appear-only delay, instant exit"), not its look.
- **interior.dev — behavior over style:** (a) trust is won in the half-second after a click; finish the last 20% (reserved width, interruptibility, reduced-motion parity); (b) motion models a physical process or doesn't run — event-driven only, idle loops banned; (c) headless hook owns behavior, style is yours.
- **animations.dev — physics + restraint:** (a) springs over durations; interruptibility is non-negotiable; (b) transform/opacity only, and CSS/WAAPI when the main thread is busy; (c) animation is a budget — never animate high-frequency actions; timing must match product tone (Sonner's slow `ease`).
- **Oat — classless restraint:** (a) semantic HTML styled without classes, zero dependencies, ~10KB total; (b) one token file (`light-dark()` + two motion durations) is the whole design system; (c) boring vanilla outlives framework churn.
- **paper-design/shaders — texture over color:** (a) depth comes from grain, dither, and gradient fields, not flat fills; (b) shaders are design materials exportable as lightweight code; (c) perf guardrails (pixel caps, static variants) make GPU texture viable in product UI.

## Pattern catalog

| Pattern | What it is | Seen at | Implementation sketch | Cost (bundle/perf) | Chat applicability (1–5) + where |
|---|---|---|---|---|---|
| Shimmer text | Masked gradient sweep across text | transitions.dev; motion-primitives Text Shimmer; Magic UI Animated Shiny Text; kokonut Shimmer Text | `background: linear-gradient(...)` + `background-clip: text` + animate background-position; CSS-only | ~0 JS, compositor-only | **5** — AI "thinking…" label |
| Organic shimmer | Wavy shimmer band with edge glow | transitions.dev | SVG `feTurbulence` + `feDisplacementMap` over shimmer gradient | GPU filter, small | 3 — special states |
| Text states swap | Cross-fade + blur between labels | transitions.dev; Emil tip #7 | Two labels stacked in one grid cell; opacity + `blur(2px)` cross-fade | ~0 | **5** — send→sending→sent button |
| Button press scale | `scale(0.97)` on `:active` | Emil 7 tips #1 | `button:active { transform: scale(.97) }` | ~0 | **5** — every button |
| Initial scale floor | Enter from 0.9–0.93, never 0 | Emil 7 tips #2 | `initial={{ scale: 0.93, opacity: 0 }}` | ~0 | 4 — popovers, dialogs |
| Blur-bridge crossfade | 2px blur masks state swap | Emil 7 tips #7 | add `filter: blur(2px)` mid-transition | filter cost on small els | **5** — send states, icon swaps |
| Origin-aware popover | Scale-in from trigger point | transitions.dev menu-dropdown; Emil tip #5 | `transform-origin: var(--radix-…-transform-origin)` | ~0 | **5** — message context menu, emoji picker |
| Subsequent-tooltip no-delay | First tooltip delayed, rest instant | Emil tip #3; Base UI/Radix behavior | `[data-instant] { transition-duration: 0ms }` | ~0 | 4 — reaction bar, avatar hovers |
| Reserved-width state button | Label change never resizes | interior.dev "button jumps"; Aceternity Stateful Button | both labels in one grid cell, opacity swap | ~0 | **5** — send/verify buttons |
| Spinner→check morph | Spinner pops into drawn check | transitions.dev; interior loading-button | SVG path `stroke-dashoffset` draw after spin | ~0 | **5** — message sent/read receipts |
| Interruptible spring | Resume mid-flight on re-trigger | animations.dev; interior invariant | Motion spring `animate()` / CSS transitions not keyframes | motion lib (~) | **5** — drawer, panels |
| Discrete-cell progress | Quantized steps instead of bar | interior.dev §6 | 12–24 cells; `setStep` identity guard; optional continuous sweep beneath | few renders vs 60fps state | 4 — hold-to-confirm, upload progress |
| Capped stagger | Total stagger ≤ maxDuration | interior.dev §5 | `min(stagger, span/(n-1))`, 1.6s cap | ~0 | **5** — message list entrance |
| Deterministic pseudo-random | Hash instead of Math.random | interior.dev §6 | Knuth hash `((i+1)*2654435761)%997/997` | ~0 | 3 — particle bursts (SSR-safe) |
| Square-wave caret | Hard on/off blink, no fade | interior.dev §3 | `opacity: [1,1,0,0]`, linear, 1.06s | ~0 | 4 — streaming-text caret |
| Typing dots idiom | Three dots bounce in bubble | interior typing-indicator (exemption: "learned idiom") | 3 dots, translateY stagger loop | ~0 | **5** — typing indicator |
| Avatar falloff lift | Hover lifts neighbours by distance | transitions.dev avatar-group-hover | translateY = f(distance from hovered), spring return | ~0 | **5** — presence/member avatars |
| Border beam | Light beam travels border | Magic UI Border Beam; motion-primitives Border Trail; cult-ui | CSS `offset-path` around rect | CSS-only | 4 — E2EE-verified composer/card |
| Gooey menu | Liquid split into action fan | transitions.dev gooey plus menu | `feGaussianBlur`+`feColorMatrix` goo filter on circles | SVG filter GPU | 3 — composer "+" menu |
| Tabs sliding pill | Indicator follows active tab | transitions.dev tabs-sliding; cult-ui direction-aware | layout animation on shared pill | motion layout | **5** — room/info panes |
| Skeleton→content cross-fade | Pulse placeholder fades into content | transitions.dev skeleton-reveal; interior skeleton-swap | opacity cross-fade, matched layout | ~0 | **5** — history load |
| Error shake | Cubic-bezier X shake, auto-revert | transitions.dev | keyframes translateX ±, ~400ms | ~0 | 4 — failed send, bad passphrase |
| Confetti/particle burst | Physics particles on success | transitions.dev confetti; kokonut Particle Button; interior like-burst | rAF/JS particles, deterministic hash | JS per burst | 3 — reactions, verification success |
| Value flash | Flash on number change | interior value-flash; transitions number pop-in / spinning counter | digit flip w/ blur+stagger | ~0 | 3 — unread counts |
| Pulsing border shader | Animated border glow field | paper-design pulsing-border | WebGL canvas behind element | 59.8KB gz lib + GPU | 2 — special accents only |
| Dithering backdrop | Animated ordered-dither field | paper-design dithering (Startpage vendors this) | WebGL shader, low speed | GPU; lazy-load | 3 — login/empty states |
| tw-animate-css enter/exit | data-state driven CSS animation | shadcn/ui official pattern | `animate-in fade-in zoom-in-95` on Radix `data-state` | ~2KB CSS | **5** — all Radix overlays |
| Reduced-motion parity | Info arrives, trip skipped | interior invariant; animations.dev law | `@media (prefers-reduced-motion: reduce)` → opacity-only | ~0 | **5** — global rule |
| DOM-direct 60fps writes | Never re-render React per frame | interior invariant #7 | motion `useMotionValue` + `animate` on refs | avoids render storms | **5** — drag gestures, streams |

## Sources

1. https://transitions.dev/ — accessed 2026-07-31
2. https://transitions.dev/pro.html — accessed 2026-07-31 (pricing, Pro contents)
3. https://transitions.dev/skill.html — accessed 2026-07-31 (skill/CLI commands)
4. https://github.com/Jakubantalik/transitions.dev — accessed 2026-07-31 (2,446★; free-transition manifest, skill generation, README snippet format)
5. https://interior.dev/ + https://interior.dev/docs — accessed 2026-07-31
6. https://github.com/ddoemonn/interior — accessed 2026-07-31 (MIT, 253★, component file list, README)
7. https://raw.githubusercontent.com/ddoemonn/interior/main/DESIGN.md — accessed 2026-07-31 (motion laws, constants)
8. https://animations.dev/ — accessed 2026-07-31 (11,632 students, enrollment opens Aug 25, CSS + Framer Motion)
9. https://emilkowal.ski/ — accessed 2026-07-31 (project/writing index)
10. https://emilkowal.ski/ui/great-animations — accessed 2026-07-31 (six laws; Vercel dashboard dropped-frames anecdote)
11. https://emilkowal.ski/ui/7-practical-animation-tips — accessed 2026-07-31 (concrete timing/scale values)
12. https://github.com/emilkowalski/sonner — accessed 2026-07-31 (MIT, 12,746★)
13. https://github.com/emilkowalski/vaul — accessed 2026-07-31 (MIT, 8,524★; README "unmaintained" note)
14. https://oat.ink/ — accessed 2026-07-31 (7KB CSS + 2.9KB JS gz claim)
15. https://github.com/knadh/oat — accessed 2026-07-31 (MIT, 5,439★, component/CSS file list)
16. https://raw.githubusercontent.com/knadh/oat/master/src/css/01-theme.css — accessed 2026-07-31 (theme vars, `light-dark()`, motion tokens)
17. https://github.com/paper-design/shaders — accessed 2026-07-31 (Apache-2.0, 3,233★, install/pinning)
18. https://shaders.paper.design/ — accessed 2026-07-31 (24-shader catalog)
19. Local: `../Personal/Startpage/vendor/oat.min.css` (31,299 B raw / 6,999 B gz) and `vendor/paper-shaders.js` (198,012 B raw / 59,764 B gz; IIFE `PaperShaders`, ShaderMount internals) — measured 2026-07-31
20. https://magicui.design + https://github.com/magicuidesign/magicui — accessed 2026-07-31 (MIT, 21,755★) [scout-verified]
21. https://ui.aceternity.com — accessed 2026-07-31; no public repo (github.com/aceternity/aceternity-ui → 404), no license found [scout-verified]
22. https://motion-primitives.com (HTTP 429 on access) + https://github.com/ibelick/motion-primitives — accessed 2026-07-31 (MIT, 5,777★) [scout-verified]
23. https://www.cult-ui.com (HTTP 429 on access) + https://github.com/nolly-studio/cult-ui — accessed 2026-07-31 (MIT, 6,008★) [scout-verified]
24. https://kokonutui.com + https://github.com/kokonut-labs/kokonutui — accessed 2026-07-31 (MIT, 1,985★) [scout-verified]
25. https://ui.shadcn.com/docs/tailwind-v4 + https://github.com/shadcn-ui/ui — accessed 2026-07-31 (MIT, 120,227★; tailwindcss-animate deprecated for tw-animate-css) [scout-verified]
26. https://tweakcn.com + https://github.com/jnsahaj/tweakcn — accessed 2026-07-31 (Apache-2.0, 10,220★) [scout-verified]
27. https://sonner.emilkowal.ski/ / https://vaul.emilkowal.ski/ — accessed 2026-07-31 (product docs)

## Gaps & inference

- **No X research in this file** — by design; 02-x-pulse.md owns the X scan. The shadcn endorsement of animations.dev is quoted from the animations.dev testimonial section, not from X directly.
- **transitions.dev free-set license:** no LICENSE file in the repo; copying is the site's stated purpose ("copy and paste into any project"), but formal terms for the free set are unstated. Pro has explicit commercial terms. [INFERENCE: intended-use = free copying; verify before wholesale vendoring.]
- **"Building magic animations" post not found** — no such emilkowal.ski post exists; closest primary sources are "Great Animations" (the principles piece) and "Building an animation course". Treated the assignment's reference as pointing to these.
- **animations.dev price/curriculum detail** — not visible without enrollment; syllabus inferred from chapter names visible on the landing page ("Spring animations," "Making it feel right") and the free posts. [INFERENCE]
- **paper-design perf claims** ("ultra fast," "maximum performance") are vendor marketing; only the observed guardrails (maxPixelCount 1920×1080×4, pixel-ratio params, Safari detection in the IIFE) are verified. 59.8KB gz IIFE measured locally; per-shader tree-shaken cost via `@paper-design/shaders-react` not measured.
- **Ecosystem bundle sizes** — none published; inherent to the copy-paste model (cost = components you take + `motion` ~? kB; motion bundle size is MotionStack's brief).
- **Oat `src/css/animations.css`** — file exists in repo but was not read; contents unverified.
- Star counts are point-in-time GitHub API values for 2026-07-31 and will drift.
