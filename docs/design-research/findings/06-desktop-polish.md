# Desktop polish — making the Tauri v2 build feel native

**Status:** complete 2026-07-31 · **Owner:** DesktopPolish · **Sources:** 14 (X: 15 posts via 1 grok scan, web: 11, repo: 9)

## TL;DR

- The desktop shell is a **bone-stock Tauri v2 window**: no `decorations`/`transparent`/`titleBarStyle` keys at all (`src-tauri/tauri.conf.json:14-25`), light-only tokens with `color-scheme: light` hard-coded (`src/styles/global.css:40`). Every native-feel lever documented here is currently unpulled.
- **Two vibrancy paths on Tauri v2**: the config-only `windowEffects` key (WindowEffect enum includes macOS NSVisualEffect materials + Mica/Acrylic — no new dependency) and the `window-vibrancy` crate (now `tauri-plugin-vibrancy`, **0.8.0 released 2026-07-16**, adds macOS 26 `apply_liquid_glass`). Crate path requires `transparent: true` + `macOSPrivateApi: true` (blocks Mac App Store) + transparent `html, body`.
- **Right titlebar pattern is `titleBarStyle: "Overlay"` + `hiddenTitle: true`** — keeps native traffic lights (which is what users expect) instead of `decorations: false`, which Tauri's own docs warn loses macOS window management (move/align). Add `trafficLightPosition` to align lights with our rail; reserve `padding-left: 78px` for them.
- **Windows blur/acrylic have documented resize/drag perf problems** (crate README + Tauri API notes); Mica is the safe Windows 11 effect. macOS vibrancy has no such warning. X confirms: Frame dropped Tauri window effects over Windows perf; macOS vibrancy complaints are mostly "is it even applying?" + Reduce-Transparency false alarms.
- **Dark mode is cheap**: tokens are already semantic (`bg/surface/fg/border/primary`, `global.css:14-31`); add a `.dark` (or `data-theme`) override layer, Tailwind v4 `@custom-variant dark`, sync via `getCurrentWindow().theme()`/`onThemeChanged`/`setTheme`. FOUC is already solved on desktop by `visible: false` + `show_main_window` (`tauri.conf.json:24`, `src-tauri/src/lib.rs:29-42`); the web build needs a theme-init script — but our CSP `script-src 'self'` (`tauri.conf.json:27`) **forbids inline scripts**, so it must be an external same-origin file, not the Startpage inline pattern verbatim.
- **Fonts: keep the system stack.** Bundled Inter variable costs ~344 KB woff2 (+379 KB italic) for zero gain on macOS, where the system font (SF Pro) is the native-feel choice. Icons are already inline SVG stroke icons at `1em`/`currentColor` (`src/components/primitives/icons.tsx:8-19`) — keep that, no icon font.
- **X sentiment (2025–26)**: glass/Mica achievable and praised (`window-vibrancy` is the reference stack); the recurring scars are traffic-light/titlebar alignment, transparency config gotchas, and Windows blur perf. Liquid Glass (macOS 26) is the new bar and now exists in the crate.

## Findings

### 1. Current state (repo, verified 2026-07-31)

**Window config** (`src-tauri/tauri.conf.json:14-25`) — the full window block:

```json
"windows": [
  {
    "label": "main",
    "title": "Chat",
    "width": 1100, "height": 800,
    "minWidth": 720, "minHeight": 560,
    "resizable": true, "center": true,
    "visible": false
  }
]
```

No `decorations` (defaults `true`), no `transparent` (defaults `false`), no `titleBarStyle` (defaults `"Visible"`), no `hiddenTitle`, no `windowEffects`, no `theme`, no `zoomHotkeysEnabled`. `"bundle": { "active": false }` (`tauri.conf.json:31-34`) — packaging isn't shipping yet, consistent with the gpui doc's "finish packaging/signing" step (`docs/gpui-desktop-feasibility.md:36-37`).

`visible: false` pairs with an anti-flash handshake: `src-tauri/src/commands/mod.rs:44-53` (`show_main_window` command, called by the frontend after first paint) and `src-tauri/src/lib.rs:29-42` (failsafe shows the window after a grace period if the frontend wedges). **This is already the correct foundation for FOUC-free dark mode and vibrancy startup** — the window is only revealed once React has painted, so theme/effect application before reveal is invisible.

**Rust shell**: `tauri = { version = "2", features = [] }` (`src-tauri/Cargo.toml:14`). No vibrancy/menu/notification crates yet. Matrix stack (matrix-sdk 0.17 + e2e) dominates the dep tree — adding one small window crate is proportionally free.

**Capabilities** (`src-tauri/capabilities/default.json:6`): only `"core:default"`. No `core:window:allow-start-dragging` / `allow-toggle-maximize` / `allow-close` / `allow-minimize`, which the Tauri custom-titlebar guide requires for JS-driven window controls and drag regions.

**CSP** (`src-tauri/tauri.conf.json:27-29`): `script-src 'self' 'wasm-unsafe-eval'` — **inline `<script>` blocks are blocked in the Tauri build**. Any Startpage-style inline theme script (see §4) must become an external same-origin file.

**Theme tokens** (`src/styles/global.css:12-31`): a single neutral light palette as Tailwind v4 `@theme` vars — `--color-bg: oklch(98% 0 0)`, `--color-surface: oklch(100% 0 0)`, `--color-surface-muted`, `--color-fg: oklch(18% 0 0)`, `--color-fg-muted`, `--color-border`, `--color-border-strong`, one accent `--color-primary: oklch(55% 0.18 250)` + hover/fg, `--color-danger` triple, radii, and a system `--font-sans` stack (`global.css:29-31`). Base layer hard-codes `color-scheme: light` (`global.css:40`) and paints `body { background-color: var(--color-bg) }` (`global.css:56`) — both must change for dark mode / vibrancy. The comment at `global.css:11` already anticipates dark mode ("the variables make adding it cheap"). Focus ring: `:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px }` (`global.css:62-66`) — good, keep.

**Icons**: hand-rolled inline SVGs, `viewBox 24`, `stroke: currentColor`, `width/height: 1em`, `aria-hidden` (`src/components/primitives/icons.tsx:1-19`). No icon dependency, no icon font.

**Reference build**: `../Personal/Startpage/index.html:8-20` has the FOUC-free theme boot pattern — IIFE in `<head>` reads `localStorage("startpage-theme")`, falls back to `matchMedia("(prefers-color-scheme: dark)")`, sets `documentElement.dataset.theme` and `theme-color` meta before first paint.

**Mandate**: the gpui feasibility doc parks the rewrite and funds exactly this pass — "custom titlebar, window vibrancy, motion design, tighter visual system" (`docs/gpui-desktop-feasibility.md:36-39`), and notes Tauri "already supports custom titlebars, transparent windows, and vibrancy plugins" (`gpui-desktop-feasibility.md:227-229`).

### 2. Window vibrancy / translucency

**Option A — config-only `windowEffects` (Tauri v2 built-in, zero new deps).**
`WindowConfig.windowEffects: { effects: WindowEffect[], state?, radius?, color? }` (Tauri config reference, accessed 2026-07-31). The `WindowEffect` enum covers macOS NSVisualEffect materials (`contentBackground`, `headerView`, `hudWindow`, `menu`, `fullScreenUI`, `popover`, `sidebar`, `titlebar`, `underWindowBackground`, `underPageBackground`, `windowBackground`, `selection`…; deprecated non-semantic ones: `light`, `dark`, `mediumLight`, `appearanceBased` — "use a semantic material instead") and Windows (`mica` Win11-only, `acrylic` Win10/11, `blur` Win7/10/11-22H1, `tabbed`). `state` (macOS only): `followsWindowActiveState` | `active` | `inactive`; `radius` (macOS only). First effect wins if conflicting.

**Option B — `window-vibrancy` crate (repo moved/renamed to `tauri-plugin-vibrancy`).**
Current version **0.8.0 (2026-07-16)**; Tauri v2 line is ≥0.5 ("tauri@v1 → use 0.4", README). 0.7.0 (2025-11-12) added macOS 26 **Liquid Glass** (`apply_liquid_glass` + `LiquidGlassOptions` builder: radius, tint, opaque, optional `content_view` reparenting of the WKWebView). 0.8.0 propagates `DwmSetWindowAttribute` errors. MSRV 1.77 — our toolchain is fine. Changelog: `github.com/tauri-apps/window-vibrancy/blob/dev/CHANGELOG.md` (accessed 2026-07-31).

Crate README requirements for Tauri (all three verified against our config — none hold today):

```rust
apply_vibrancy(&window, NSVisualEffectMaterial::HudWindow, None, None)  // macOS 10.10+
apply_mica(&window, Some(true))                                          // Win11
```

1. `"windows": [{ "transparent": true }]` — we don't set it.
2. `"app": { "macOSPrivateApi": true }` on macOS — we don't set it. **Tauri config reference warns: private API blocks Mac App Store acceptance.** We distribute outside the App Store (bundle targets dmg), so acceptable; record the decision.
3. `html, body { background: transparent }` — conflicts with `global.css:56` (`body { background-color: var(--color-bg) }`); the body background must become conditional (only paint when effects are off, or paint on a child container so the top strip can go glass).

**Documented pitfalls:**

- **Windows perf**: crate README — `apply_blur` "bad performance when resizing/dragging on Windows 11 build 22621+"; `apply_acrylic` "bad performance when resizing/dragging on Windows 10 v1903+ and Windows 11 build 22000". Tauri's `Effect` API docs repeat these notes verbatim. **Mica carries no such warning → Mica is the Windows 11 recommendation; skip Acrylic/Blur.**
- **Legibility over vibrancy**: NSVisualEffectView adapts to whatever is behind the window (desktop wallpaper). Chat text must never sit directly on glass: keep message surfaces on an opaque/semi-opaque `--color-surface` (≥85% alpha) and let vibrancy show only in chrome (rail, titlebar strip). X corroborates: @saeed_vz's terminal app users demanded vibrancy then complained "too much… don't kill readability" (May 2026 posts).
- **"Is it even applying?" debugging trap**: macOS **Accessibility → Reduce Transparency** silently disables vibrancy (X: @kurogedelic, 2025-07-04, blamed the crate; root cause was the OS setting). Add a fallback: when vibrancy can't apply, paint opaque surfaces. `@media (prefers-reduced-transparency: reduce)` exists in WKWebView for exactly this.
- **transparent-window gotchas**: `transparent` requires the private API on macOS (above); on Windows `noRedirectionBitmap` avoids a white flash at creation (config reference). X: `transparent: true` reportedly only respected for config-defined windows, not Rust-built ones (@Likhith_1542, 2026-03-21 — single secondary data point; our window IS config-defined, so unaffected).
- **Liquid Glass readiness**: macOS 26 is current as of 2026-07; `apply_liquid_glass` needs a macOS-version gate (`#[cfg]` + runtime check) with classic vibrancy fallback. X: Liquid Glass in Tauri is "extra native work, not free CSS" (@realNirajK demo 2026-06-27; @o_stefanishyna: mimicked glass "not that native as I thought").

**Recommendation**: start with Option A (`windowEffects`) — no dependency, declarative, covers `sidebar` (macOS, for the rail) and `mica` (Win11). Adopt the crate only if we want per-material control, corner radius, or Liquid Glass.

### 3. Custom titlebar

**The two strategies** (Tauri window-customization guide, updated 2026-06-19):

- **`decorations: false`** — fully frameless; you draw everything, including Windows min/max/close buttons. Guide's own warning: on macOS this **loses system window features** (moving/aligning windows, double-click behavior). Capabilities needed for JS controls: `core:window:allow-close`, `allow-minimize`, `allow-toggle-maximize`, `allow-start-dragging` (we have none today, `capabilities/default.json:6`).
- **`titleBarStyle: "Overlay"` + `hiddenTitle: true`** (macOS, keeps `decorations: true`) — the titlebar becomes a transparent overlay over content; traffic lights stay native and rendered by the OS. Config reference caveats for Overlay: titlebar height varies across OS versions (controls/title may land unexpectedly), drag regions can't drag an unfocused window (tauri#4316), window-title color follows system theme. `trafficLightPosition: {x, y}` (LogicalPosition, requires Overlay + decorations) pins the lights to match our layout — added precisely because alignment was the #1 pain.

**Recommendation**: Overlay + hiddenTitle on macOS via a platform config merge file (`tauri.macos.conf.json` — Tauri merges per-platform configs, config reference §Platform-Specific); keep native decorations on Windows/Linux initially (a frameless Windows titlebar is a second, separable chunk). This is what the modern cohort does: **Zed** renders its own titlebar row with native traffic lights overlaid (public behavior; internals [INFERENCE] from the open repo's platform code), **Linear** desktop uses the Electron `hiddenInset` equivalent (traffic lights inset ~16px over a custom bar) [INFERENCE from public UI], **Discord** keeps native lights on macOS but ships a fully custom frameless bar with custom min/max/close on Windows (publicly observable). X is blunt about why Overlay > frameless on macOS: "Dealing with traffic lights position and topbar in tauri is insane" (@saeed_vz, 2026-04-18); "you have to add the traffic lights yourself" with a custom region (@RyanDotElliott, 2025-09-08); a custom tabbed titlebar was abandoned as "quite unstable" (@emmanuelekopimo, 2026-05-30).

**Mechanics to spec into the design pass:**

- Traffic-light clearance: lights occupy ≈ **78 × 28 px** at default position (3 × 12px buttons + spacing + 12px leading inset — the de-facto `padding-left: 78px` seen across Tauri/Electron hiddenInset apps [INFERENCE as exact constant; `trafficLightPosition` removes the guesswork]).
- Drag region: `data-tauri-drag-region` on the titlebar strip; the attribute is **not inherited** — interactive children need their own treatment, which conveniently keeps buttons clickable (guide).
- Double-click maximize: guide's manual implementation — on `mousedown` with `e.buttons === 1`, `e.detail === 2 ? appWindow.toggleMaximize() : appWindow.startDragging()`. Better: respect the macOS "double-click titlebar to zoom/minimize" user setting is not exposed; ship `toggleMaximize` [INFERENCE that this matches user expectation for "zoom"].
- On Windows, `*[data-tauri-drag-region] { app-region: drag }` additionally enables touch/pen dragging (guide tip).

### 4. Dark mode

**Variant strategy**: Tailwind v4's default `dark:` variant keys off `prefers-color-scheme`; override it to a selector so a manual toggle and OS-follow can coexist (Tailwind v4 dark-mode docs, accessed 2026-07-31):

```css
@custom-variant dark (&:where(.dark, .dark *));
```

**Token structure** — keep the existing semantic names exactly (every primitive already consumes them); redefine values per theme, not per component. Proposed `global.css` delta (described, not applied):

```css
@theme { /* light values — unchanged, become the :root defaults */ }
@layer base {
  :root { color-scheme: light dark; }        /* replaces global.css:40 `light` */
  .dark {
    --color-bg: oklch(17% 0 0);
    --color-surface: oklch(21% 0 0);
    --color-surface-muted: oklch(25% 0 0);
    --color-fg: oklch(95% 0 0);
    --color-fg-muted: oklch(70% 0 0);
    --color-border: oklch(32% 0 0);
    --color-border-strong: oklch(42% 0 0);
    --color-primary: oklch(70% 0.16 250);     /* lighter accent for contrast on dark */
    --color-primary-hover: oklch(75% 0.16 250);
    --color-danger: oklch(70% 0.18 25);
    --color-danger-bg: oklch(28% 0.06 25);
    --color-danger-border: oklch(45% 0.1 25);
  }
}
```

Because Tailwind v4 emits `@theme` vars as CSS custom properties, overriding them under `.dark` flips every `bg-surface`/`text-fg` utility AND `boards.css`'s `var(--color-*)` usages with **zero component changes**. Pure-achromatic dark (chroma 0) matches the light theme's neutrality; the accent needs a lightness bump for WCAG contrast on dark backgrounds.

**OS-theme sync** (Tauri JS window API, accessed 2026-07-31):

```ts
import { getCurrentWindow } from "@tauri-apps/api/window";
await getCurrentWindow().theme();            // 'light' | 'dark' | null (null = follow system)
await getCurrentWindow().setTheme("dark");   // null/undefined → follow system
const un = await getCurrentWindow().onThemeChanged(({ payload: theme }) => { /* re-evaluate .dark class */ });
```

Three-way setting (light / dark / system) = stored pref + `onThemeChanged` listener; on web, `matchMedia("(prefers-color-scheme: dark)")` with a `change` listener covers it. Window-level `"theme"` config key exists for the initial theme (defaults to system; Windows + macOS 10.14+ only) — leave it system-following.

**FOUC-free startup**: Desktop is already covered — window is `visible: false` until React calls `show_main_window` (`tauri.conf.json:24`, `src-tauri/src/commands/mod.rs:44-53`), so the first painted frame already has the right theme class. Web needs a pre-paint boot script following the Startpage pattern (`../Personal/Startpage/index.html:8-20`: localStorage → matchMedia fallback → set `data-theme`/class + `theme-color` meta). **Caveat found in repo**: our CSP is `script-src 'self' 'wasm-unsafe-eval'` (`tauri.conf.json:27`) — inline scripts are blocked in the Tauri build, so ship the boot as an external `theme-init.js` with a plain `<script src>` (not `type="module"` — modules are deferred, which reintroduces the flash). Also update `index.html:7`'s `<meta name="theme-color" content="#2f6df6">` per theme (Startpage does this too, `Startpage/index.html:17-18`) and consider two `media`-scoped theme-color metas.

### 5. Native-feel details

- **Context menus**: Radix `@radix-ui/react-dropdown-menu` is already a dependency (`package.json:48`) — a sibling `react-context-menu` primitive (or Tauri's native menu API for true OS menus) is the desktop-feel win for message actions. Native menus also get keyboard shortcuts rendered with real OS glyphs for free.
- **Text selection discipline**: today only the emoji picker disables selection (`src/components/primitives/EmojiPicker.tsx:37`, `select-none`). Rule for the design pass: `user-select: none` on app chrome (rail, headers, titlebar strip, buttons), selectable text only in message bodies, composer, and code blocks. Nothing reads "web page" faster than accidental UI-text selection.
- **Overscroll / rubber-banding**: `overscroll-behavior: none` on `html` kills scroll-chaining between panes (rail vs timeline). Deliberate choice on vibrancy builds: letting the timeline rubber-band over the vibrant backdrop actually looks native-macOS; killing it looks stiff. Decide per surface [INFERENCE — taste call].
- **Focus rings**: existing `:focus-visible` rule (`global.css:62-66`) is solid; port the primary color per-theme (§4) and ensure rings survive on vibrancy (2px outline + offset already clears glass backgrounds).
- **Window shadow**: `shadow` defaults `true`; on Windows with `decorations: false`, `shadow: true` yields a 1px white border + Win11 rounded corners (config reference) — relevant only if we go frameless on Windows later.
- **Zoom**: `zoomHotkeysEnabled` config key — Windows maps to WebView2 `IsZoomControlEnabled`; macOS/Linux injects a ⌘± polyfill (20% steps, 20–1000%, needs `webview:allow-set-webview-zoom`). Default off. Recommendation: leave off for v1 of the design pass (app feel; avoids reflowing the timeline unexpectedly), revisit as an accessibility feature.
- **Keyboard shortcuts discoverability**: today the only chord is Enter-to-send with modifier guards (`src/components/messages/Composer.tsx:77-81`). A shortcuts cheat-sheet (⌘/ palette listing, or `?` overlay) should ship with the first batch of desktop chords — and if we add native menus (above), discoverability comes free via menu items showing accelerators.

### 6. Visual texture (desktop perf envelope)

- **Grain/noise**: an `feTurbulence` SVG data-URI at 3–6% opacity as a fixed, `pointer-events: none` overlay (the Startpage school). Cost: one rasterized layer, no per-frame work — safe even in WKWebView.
- **Gradient washes / mesh**: static CSS `radial-gradient` stacks are free; keep them off scrolling containers (paint-once). Animated mesh gradients via large `filter: blur()` are the trap — see next bullet.
- **Perf envelope, cited**: WebKit's own backdrop-filter introduction warns "the nature of this backdrop effect forces the engine to perform more rendering passes… only use this feature where it is most necessary" (webkit.org/blog/3632, 2015-11-20). A Tauri-focused WKWebView gotchas page (secondary) reports `backdrop-filter: blur(20px)` over a full-screen area dropping frame rate on older iPhones — iOS, not our macOS target, but the same compositor architecture; treat full-viewport live blur as budget-limited to 1–2 surfaces on desktop too. CSS-Tricks (secondary): `backdrop-filter` costs more than `filter` (render scene → filter → composite) and blur cost scales with radius. **Net: prefer window-level vibrancy (NSVisualEffectView is the OS's own optimized path, §2) over CSS backdrop-filter for the glass look; reserve `backdrop-filter` for small floating surfaces (popover, command palette) at blur ≤ 20px.** WebGL shader backdrops (paper-shaders-style dither) are GPU-composited in WKWebView and fine as a single full-viewport layer [INFERENCE — no WKWebView-specific WebGL benchmark found; macOS WKWebView uses the same GPU process as Safari], but gate animation behind `prefers-reduced-motion` and pause when the window is occluded (`document.visibilitychange`) to respect battery [INFERENCE].

### 7. Fonts & icons

- **Current**: system stack (`global.css:29-31`) — `ui-sans-serif, system-ui, -apple-system, "Segoe UI", …`. On our macOS-first desktop target this resolves to SF Pro: the single biggest "feels native" typography choice, zero bytes.
- **Bundling Inter**: license is **SIL OFL 1.1** (rsms/inter LICENSE.txt; bundling/embedding with software explicitly allowed; can't sell the font itself; "Inter" is a Reserved Font Name — fine as-is, renaming required for derivatives). Size, measured 2026-07-31 via `content-length` on `raw.githubusercontent.com/rsms/inter/master/docs/font-files/`: `InterVariable.woff2` = **352,240 B (~344 KB)**, `InterVariable-Italic.woff2` = **387,976 B (~379 KB)** → **~734 KB** for the variable pair before any subsetting. rsms also warns Google Fonts' distribution is outdated/no-italics — bundle from the GitHub release if used. Verdict: skip for desktop (SF Pro is native); reconsider only if Windows/Linux parity typography becomes a stated goal, and then serve the variable file subset to Latin.
- **Icons**: stay with the inline-SVG primitive (`src/components/primitives/icons.tsx:1-19`): `currentColor` inherits theme automatically (works free in dark mode and on vibrancy), `1em` sizing inherits context, zero bundle weight per icon beyond the JSX. No icon font (flash-of-unstyled-icon risk, alignment pain, a11y worse than inline SVG).

### Concrete config diffs (described, NOT applied)

**`tauri.macos.conf.json` (new platform-merge file) — vibrancy + titlebar:**

```json
{
  "app": {
    "macOSPrivateApi": true,
    "windows": [
      {
        "label": "main",
        "titleBarStyle": "Overlay",
        "hiddenTitle": true,
        "trafficLightPosition": { "x": 14, "y": 16 },
        "transparent": true,
        "windowEffects": { "effects": ["underWindowBackground"], "state": "followsWindowActiveState" }
      }
    ]
  }
}
```

**`tauri.windows.conf.json` (new):** `"windows": [{ "label": "main", "windowEffects": { "effects": ["mica"] } }]` (no transparent needed for Mica; avoid `acrylic`/`blur` per perf notes).

**`src-tauri/capabilities/default.json`** — add `"core:window:allow-start-dragging"`, `"core:window:allow-toggle-maximize"` (and `allow-minimize`/`allow-close` only if we later draw custom Windows controls); add `"webview:allow-set-webview-zoom"` only if zoom hotkeys are enabled.

**`src/styles/global.css`** — `color-scheme: light` → `light dark`; body background moves to a `.app-surface` container when `transparent` windows are in play; `.dark` token block per §4; `@custom-variant dark`.

**`index.html`** — `<script src="/theme-init.js">` (blocking, non-module) before `</head>`; dual `theme-color` metas.

**`src-tauri/Cargo.toml` (only if crate path chosen):** `window-vibrancy = "0.8"` + setup hook calling `apply_vibrancy`/`apply_liquid_glass` under `#[cfg(target_os = "macos")]` with an OS-version check.

## Pattern catalog

| Pattern | What it is | Seen at | Implementation sketch | Cost (bundle/perf) | Chat applicability (1–5) + where |
|---|---|---|---|---|---|
| Window vibrancy (NSVisualEffectView) | OS-rendered translucency behind webview | window-vibrancy crate 0.8.0; Tauri `windowEffects` | `windowEffects: {effects:["underWindowBackground"]}` or `apply_vibrancy(Sidebar)`; transparent body CSS | 0 deps (config) or 1 small crate; OS-composited, no per-frame JS | **5** — rail + titlebar chrome; keep message surfaces semi-opaque |
| Mica (Win11) | Desktop-tinted window backdrop | Tauri Effect enum; PastePaw (X) | `windowEffects: {effects:["mica"]}` in `tauri.windows.conf.json` | None; no perf warnings | **4** — Windows parity when we ship there |
| Liquid Glass (macOS 26) | NSGlassEffectView with radius/tint | window-vibrancy 0.7+ `apply_liquid_glass`; @realNirajK demo | Crate call with `LiquidGlassOptions`, runtime OS gate + vibrancy fallback | 1 crate; macOS 26 only | **3** — post-v1 flourish |
| Overlay titlebar + traffic-light inset | Native lights floating over custom chrome | Zed, Linear, Discord macOS (public behavior) | `titleBarStyle: Overlay` + `hiddenTitle` + `trafficLightPosition`; `padding-left: 78px`; `data-tauri-drag-region` | 0 deps; 2 new capabilities | **5** — the single biggest native-feel win |
| Double-click maximize on drag region | OS titlebar gesture parity | Tauri guide manual impl | `mousedown`: `e.detail===2 ? toggleMaximize() : startDragging()` | Trivial JS | **4** — titlebar strip |
| Class/data-attr dark mode with semantic tokens | Theme via CSS var override | Tailwind v4 docs; Startpage pattern | `.dark { --color-* }` + `@custom-variant dark`; no component edits | ~1 KB CSS | **5** — whole app; tokens already semantic |
| OS theme sync | Follow system appearance live | Tauri window JS API | `theme()` at boot + `onThemeChanged` → toggle `.dark`; `setTheme(null)` = follow | Trivial | **5** — settings: light/dark/system |
| FOUC-free theme boot | Pre-paint theme application | Startpage/index.html:8-20; our `visible:false` handshake | External `theme-init.js` (CSP blocks inline!); desktop already covered by `show_main_window` | <1 KB blocking script | **5** — web build; desktop already solved |
| Reduce-transparency fallback | A11y respect for glass | macOS Accessibility; @kurogedelic false alarm | `@media (prefers-reduced-transparency: reduce)` → opaque surfaces | Trivial CSS | **4** — pairs with vibrancy |
| Chrome `user-select: none` | App-feel selection discipline | Every native app; today only EmojiPicker.tsx:37 | `select-none` on rail/headers/buttons; allow in message bodies | 0 | **4** — global polish |
| Grain/noise overlay | Static texture layer | Startpage (paper-shaders school) | feTurbulence data-URI, 3–6% opacity, fixed overlay, `pointer-events:none` | One raster layer | **3** — over gradient washes, not text |
| CSS `backdrop-filter` glass (small surfaces) | In-webview frosted popovers | WebKit blog 3632 (2015) | `backdrop-filter: blur(≤20px)` on palette/popovers only | Multi-pass compositing — budget 1–2 surfaces | **3** — command palette, emoji picker |
| System font stack | Native typography | global.css:29-31 (current) | Keep as-is | 0 bytes (vs ~734 KB Inter pair) | **5** — macOS-first |
| Inline SVG icons | currentColor stroke icons | icons.tsx:1-19 (current) | Keep; extend set as needed | ~0 | **5** — theme/vibrancy-proof by inheritance |
| Full-viewport animated blur/mesh | Live CSS blur backdrop | (anti-pattern) | Don't — see WebKit multi-pass warning | High GPU, radius-scaled | **1** — use window vibrancy instead |

## Sources

1. Tauri v2 docs — Window Customization guide (custom titlebar, drag regions, permissions, double-click impl, macOS transparent titlebar). https://v2.tauri.app/learn/window-customization/ — accessed 2026-07-31 (page updated 2026-06-19).
2. Tauri v2 docs — Configuration reference: `WindowConfig` (`titleBarStyle`, `hiddenTitle`, `trafficLightPosition`, `transparent` + macOSPrivateApi/App-Store warning, `shadow`, `theme`, `zoomHotkeysEnabled`, `windowEffects`/`WindowEffectsConfig`/`WindowEffectState`), `TitleBarStyle` enum, platform-merge config files. https://v2.tauri.app/reference/config/ — accessed 2026-07-31.
3. Tauri v2 JS API — `window` namespace: `theme()`, `setTheme()`, `onThemeChanged()`, `Effect` enum incl. Windows blur/acrylic perf notes. https://v2.tauri.app/reference/javascript/api/namespacewindow/ — accessed 2026-07-31.
4. window-vibrancy (tauri-plugin-vibrancy) repo + README: usage, Tauri requirements (transparent/macOSPrivateApi/transparent body), platform support matrix + Windows perf warnings, Liquid Glass API. https://github.com/tauri-apps/window-vibrancy — accessed 2026-07-31.
5. window-vibrancy crates.io: latest 0.8.0 (2026-07-16), 0.7.x (2025-11-12), 15M total downloads, MSRV 1.77. https://crates.io/crates/window-vibrancy — accessed 2026-07-31.
6. window-vibrancy CHANGELOG.md: 0.7.0 liquid glass (#191), 0.8.0 DwmSetWindowAttribute errors, 0.4 = Tauri v1 line. https://github.com/tauri-apps/window-vibrancy/blob/dev/CHANGELOG.md — accessed 2026-07-31.
7. Tailwind CSS v4 docs — Dark mode: `@custom-variant dark`, data-attribute variant, three-way toggle snippet. https://tailwindcss.com/docs/dark-mode — accessed 2026-07-31.
8. rsms/inter repo: SIL OFL 1.1 license terms, reserved font name, variable font distribution, Google Fonts warning. https://github.com/rsms/inter — accessed 2026-07-31.
9. Inter variable font sizes (HTTP `content-length`, raw.githubusercontent.com/rsms/inter/master/docs/font-files/): InterVariable.woff2 = 352,240 B; InterVariable-Italic.woff2 = 387,976 B. Measured 2026-07-31.
10. WebKit blog — "Introducing Backdrop Filters": multi-pass rendering warning, "use only where most necessary", hardware-accelerated blur. https://webkit.org/blog/3632/introducing-backdrop-filters/ — published 2015-11-20, accessed 2026-07-31.
11. [SECONDARY] zudo Tauri WKWebView gotchas: full-screen `backdrop-filter: blur(20px)` drops frame rate on older iPhones. https://takazudomodular.com/pj/zudo-tauri/docs/mobile/wkwebview-gotchas/ — accessed 2026-07-31.
12. [SECONDARY] CSS-Tricks blur() almanac: backdrop-filter > filter cost, radius-scaled GPU work. https://css-tricks.com/almanac/functions/b/blur/ — accessed 2026-07-31.
13. [X / sentiment-leads] grok CLI headless scan (2026-07-31), 15 posts: @kianmckenn (2025-03-09, x.com/kianmckenn/status/1898797202681569572 + 1898914896131105174 — vibrancy showcase); @PavitraGolchha (2025-03-09, /1898823061702316365); @yuexunjiang (2025-10-21, /1980575605285642545 — Liquid Glass PR #191); @satbunch (2025-11-16, /1989947709051343208 — "is it even applying?"); @kurogedelic (2025-07-04, /1940968550350700548 — Reduce Transparency false alarm); @RyanDotElliott (2025-09-08, /1964858873715810552 — traffic lights DIY); @Likhith_1542 (2026-03-21, /2035360976816730509 — transparent config gotcha); @XueshiQiao (2026-03-19, /2034484399203606858 — PastePaw Mica); @saeed_vz (2026-04-18, /2045480918811365377 — traffic-light pain; 2026-05-30, /2060734066815586548 + /2060625119978913832 — vibrancy readability); @madebyhex (2026-05-10, /2053580401411609033 — Windows WindowEffectsConfig perf → GPUI rewrite /2074042065298530804); @emmanuelekopimo (2026-05-30, /2060778557597782367 — custom titlebar unstable); @shridhar600 (2026-06-04, /2062484890604748846 — traffic lights misaligned); @realNirajK (2026-06-27, /2070939085347365296 — Liquid Glass demo); @o_stefanishyna (2026-04-29, /2049483959780643152 — "not that native as I thought").
14. Repo (read 2026-07-31): `src-tauri/tauri.conf.json:14-25,27-29,31-34`; `src-tauri/Cargo.toml:14`; `src-tauri/capabilities/default.json:6`; `src-tauri/src/lib.rs:29-42`; `src-tauri/src/commands/mod.rs:44-53`; `src/styles/global.css:12-31,40,56,62-66`; `src/components/primitives/icons.tsx:1-19`; `src/components/messages/Composer.tsx:77-81`; `src/components/primitives/EmojiPicker.tsx:37`; `index.html:7`; `../Personal/Startpage/index.html:8-20`; `docs/gpui-desktop-feasibility.md:36-39,227-229`.

## Gaps & inference

- **78px traffic-light inset**: the widely used constant (3×12px buttons + spacing + leading inset) is not documented as an exact number by Apple/Tauri; `trafficLightPosition` makes measuring unnecessary, but 78px remains a sensible default reservation. [INFERENCE]
- **Zed/Linear titlebar internals**: public behavior observed (native lights over custom chrome); Electron `hiddenInset` for Linear and GPUI specifics for Zed are inferred from public UI, not verified in their source for this pass. [INFERENCE]
- **WKWebView WebGL shader-backdrop perf**: no macOS-specific WKWebView WebGL benchmark found; GPU-process compositing assumption extrapolated from Safari architecture. The cited hard numbers (blur(20px) frame drops) are iOS. [INFERENCE]
- **Whether Tauri's built-in `windowEffects` on macOS requires `transparent: true` + `macOSPrivateApi` like the crate does**: config reference documents the private-API requirement only for `transparent`; whether the config-only effects path needs it on macOS wasn't verified end-to-end — spike it first in implementation. [INFERENCE — flag for wave-2 verification]
- **@Likhith_1542's transparent-only-in-config claim**: single X report, unverified; our window is config-defined regardless. [secondary]
- **Double-click-to-zoom should ideally respect the macOS system setting (zoom vs minimize)**; no Tauri API exposes it. [INFERENCE that toggleMaximize is the expected default]
- **Exact oklch dark values in §4** are a proposal calibrated for neutrality/contrast, not tested against WCAG in tooling. [INFERENCE]
