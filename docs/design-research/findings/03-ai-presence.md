# AI Presence — thinking orbs, shimmer text, and streaming states

**Status:** complete 2026-07-31 · **Owner:** AIPresence · **Sources:** 34 (X: 18, web: 14, repo: 2)

## TL;DR

- The industry converged on two "AI is working" idioms: **shimmer text** (a bright band sweeping across label glyphs — ChatGPT, v0, Cursor-style "Generating…") and the **animated brand mark** (Claude's rotating/blooming spark, Gemini's four-point sparkle, Notion AI's eyebrow-wave face). Orbs are for *voice/ambient* presence (ChatGPT Advanced Voice, Siri), not inline text thinking.
- X sentiment (3 grok scans, Jul 2026): designers consistently rank **Claude's thinking animation #1** ("calm, intentional, actually thinking"); Gemini's gradient loader reads "generic/anxious"; ChatGPT's minimal shimmer + **status text that says what it's doing** is praised as "trustworthy waiting." Biggest critique across the board: a pretty loop that *replaces* visible process is worse than a plain spinner that *shows* it.
- Shimmer text is a solved problem in ~10 lines of CSS: `background-clip: text` + animated gradient `background-position`. Canonical refs: jh3yy recipe + CodePen, MagicUI Animated Shiny Text, motion-primitives TextShimmer, shadcn/ui `shimmer` util (built on `currentColor`).
- Thinking orbs scale across 4 fidelity tiers: (A) pure-CSS radial-gradient + blur (≈free), (B) SVG gooey filter (filter support caveats), (C) canvas 2D, (D) WebGL shader — `@paper-design/shaders` (zero-dependency, Apache-2.0, React components) is the standout 2025–26 library for tier D.
- Streaming: everyone ships token-by-token typewriter reveal; the hard part is markdown safety (buffer incomplete constructs; re-parse but patch only changed DOM nodes). Token-fade/blur-in variants exist (prompt-kit, flowtoken) but fight markdown.
- Skeletons beat spinners for content-shaped waits (perceived-speed research: Wroblewski, NN/g); anti-flicker pattern = **delay ~500 ms before showing, min 1 s once shown** (Adobe Spectrum pattern guidance).
- Sparkle + purple gradient is now the "AI cliché" on X — for our neutral light theme, an oklch-tinted shimmer in `--color-primary` plus a quiet status line will read as deliberate, not magic-theater.
- Recommendation for Chat: shimmer-text status line + reasoning label near the composer, breathing-dot/orb for room-level assistant presence, token-fade streaming in the AI bubble. All pure CSS/zero-dep except an optional paper-shaders orb later.

## Findings

### 1. Product survey — how leading products render "AI is working"

| Product | Thinking / working state | Streaming state | Public writeups |
|---|---|---|---|
| **ChatGPT** | "Thinking" label with shimmer: a bright band sweeps across glyphs (horizontal dim→bright→dim gradient). On mobile it's drawn with React Native Skia: text rendered into a canvas, glyphs filled with the gradient, sweep driven by Skia `useClock` ticking every frame on the UI thread. o1/o4 reasoning blocks show a title + animation while thinking tokens are consumed, then a summary. Recent builds add a **floating status card** describing the current step (X-praised). Voice mode: blue/black orb, pulsing/bobbing; orb color now binds to the user's accent color. | Token-by-token markdown reveal; brief caret at stream head [secondary]. No typewriter theatrics — plain append. | Margelo engineering blog (RN Skia recreation) [14]; matteing.com on the anthropomorphism rationale [15]; Wikipedia o1 UI description [16]; X sentiment [X1] |
| **Claude** | Hand-drawn, slightly off-kilter **starburst/spark** glyph (not a "C") in warm terracotta `#C15F3C` ("Crail"); while thinking it slowly rotates/churns/blooms — X's consensus winner ("the most considered," "actually thinking"). Claude Code ports it as an **ASCII spinner** (≈19 hand-picked frames cycled with irregular timing to feel organic). | Token-by-token reveal; extended-thinking shown as a collapsible block with its own header state. Controversial: Anthropic collapsed full reasoning traces behind the thinking state in mid-2026 → X backlash about transparency [X3]. | Kyle Martinez reverse-engineering of the ASCII spinner [17]; DesignRush brand analysis [18]; X [X1, X3] |
| **Gemini** | Four-point sparkle; gradient evolved blue-purple → rounder shape with Google's four brand colors (blue dominant) in mid-2025. Loading shows sequenced status text — "Generating…" → "Looking this up" → "Putting it all together" — with a blue/purple spotlight pulsing through the container. Google Design frames gradients as "transfer of energy and directional momentum," sharp leading edges diffusing at the tail, to "visualize Gemini's process of active thinking and synthesis." | Token-by-token; AI Overviews uses the same gradient spotlight sweep while assembling. | Google Design "Gemini AI Visual Design" (primary) [1]; 9to5Google icon redesign [2, 3]; X sentiment ("generic/anxious") [X1] |
| **Apple Intelligence / Siri** | 2024: **edge glow** — a 2px conic-gradient ring in the four AI colors rotating clockwise (~1.8 s/loop) around the whole screen, with a blurred glow halo behind the ring. 2026 (WWDC26/iOS 27): floating **Siri orb** in the Dynamic Island that emits its own environmental lighting / casts reflections on the wallpaper (most-design-praised AI visual on X, by far). | N/A (assistant, not chat stream); type-to-Siri shows glowing cursor. | artofstyleframe CSS rebuild of the ring spec [4]; TechCrunch WWDC24 [5]; X sentiment [X4] |
| **Microsoft Copilot** | Gradient ribbon folded into a wavy hexagonal loop (blue→green→yellow→pink→purple), introduced Nov 2023; the mark itself is designed as a continuous, flowing gradient. In-app thinking states use an animated/pulsing version of the ribbon and gradient text accents [INFERENCE — no public engineering writeup found for the exact in-app motion]. | Token-by-token; Copilot Voice uses a full-screen gradient orb [INFERENCE from product videos, secondary]. | 1000logos / designyourway brand histories [6, 7] |
| **Perplexity** | Mark is an **asterisk** ("citing sources is unique — bake it into the logo") with rolodex-like depth; the loading animation uses the text **cursor as the starting point that builds the asterisk** after you finish typing. | Answer streams token-by-token with inline citation chips appearing as they're referenced. | Smith & Diction branding writeup (primary, by the design studio) [8] |
| **v0.dev (Vercel)** | Shimmer text as the "working on it" cue (Margelo: "the same 'working on it' cue ChatGPT for iOS and v0 use") [secondary]. Status text narrates steps while generating. [INFERENCE for exact sequencing.] | Streams generated code blocks token-by-token into the preview pane [secondary]. | Margelo blog [14] |
| **Cursor** | Chat shows a "Generating…"-style shimmer status line (the exact pattern shadcn/ui now ships as `shimmer` util: "Generating response…" painted with `background-clip: text`); agent mode surfaces tool-call steps. [secondary; exact in-product timing INFERENCE] | Streams code/markdown token-by-token; apply-diff flows have their own progress affordances [secondary]. | shadcn/ui shimmer util docs [9]; fuselab Agent UX survey [10] |
| **Linear** | "Design for the AI age" (Apr 2025) positions Linear as the workbench where agents live; design system stays "precision-machined… almost no decorative ornament." Agent presence is treated as *users with avatars*, not orbs/shimmer — the quietest AI treatment surveyed [secondary]. | Agents post work as structured updates rather than streaming prose [secondary]. | linear.app/now/design-for-the-ai-age (primary) [11]; Refero design-system notes [12] |
| **Notion AI** | An animated **face** (just eyes, brows, nose) built by BUCK on **Rive State Machine**: eyebrows do a wave while thinking, face momentarily falls apart on error, and states blend organically (listening → thinking → writing) instead of cut. Deliberately "New Yorker, not Clippy." | Streams answers into the doc inline with the face reacting [secondary]. | BUCK case study (primary) [19]; Fast Company [20]; The Brand Identity (Rive detail) [21] |
| **Granola** | AI "kept mostly invisible"; chat uses the now-standard **"Thought for Xs" indicator** — an expandable reasoning view that counts seconds while a thinking model runs. Brand is hand-drawn (logo from the co-founder's handwriting) — warm/craft counter-position to gradient-sparkle AI. | Chat answers stream in a right-side panel [secondary]. | Granola docs (primary) [13]; Ragged Edge rebrand case study [22] |

**Cross-product patterns:**
- **Status text beats decoration.** ChatGPT's step cards, Gemini's sequenced verbs, Granola's "Thought for Xs" — every leader pairs the animation with *words that say what's happening*. X discourse independently praises exactly this ("make waiting feel trustworthy" — @samir_sawarkar [X1]).
- **The mark is the loader.** Claude, Gemini, Perplexity, Notion all animate their *brand glyph* as the thinking state — no generic spinner. This is cheap to copy: we have no AI brand mark yet, but whatever glyph we choose should be the thing that animates.
- **Orbs = voice/ambient, not inline text.** ChatGPT voice and Siri own orbs; inline chat thinking is text/shimmer/glyph. X criticism of the ChatGPT orb: "waiting bobble… boring," "should do more than pulse" [X4] — an orb that just breathes during long latency gets mocked.
- **Show the reasoning or pay for it.** Anthropic hiding reasoning traces behind the pretty animation was called a transparency regression by power users [X3]. Design rule: the shimmer may *label* the thinking, never *replace* the visible process.

### 2. Shimmer text — implementation recipes

**The standard recipe (tier 0, ~10 lines CSS, zero JS).** Paint a wide gradient onto the text via `background-clip: text`, make the glyphs transparent, sweep `background-position` on a loop. jh3yy's canonical version (X, Jun 2026, ~920 likes, CodePen Exqbaem):

```css
.thinking {
  background-clip: text;
  -webkit-background-clip: text;
  color: #0000;                       /* transparent glyphs */
  background: var(--gradient) 0 0 / 300% 100%;
  animation: shim 2s infinite;
}
@keyframes shim {
  0% { background-position: 100% 0; }
}
```

With our oklch tokens the gradient should be muted-fg → bright → muted-fg, e.g.
`linear-gradient(90deg, var(--color-fg-muted) 40%, var(--color-fg) 50%, var(--color-fg-muted) 60%)`. **Loop-seam rule:** repeat the first color at the end (color1→color2→color1) so the wrap is invisible [23, 25]. **Easing rule (X craft consensus):** multi-stop, low-opacity gradients with a cubic-bezier sweep read "premium"; fast linear loops read "incredibly cheap" (@uxgodwin [X7]). MagicUI's `AnimatedShinyText` uses a *pause-between-sweeps* rhythm — keyframes hold `0%/90%/100%` at start and sweep during `30%–60%` over 8 s, so the shimmer breathes instead of strobing [24]. shadcn/ui's `shimmer` util builds the gradient on **`currentColor`**, so one class works on any text color (`<p class="shimmer text-muted-foreground">Generating response…</p>`) [9].

**Composited variant (better perf).** `background-position` animation is **not** compositable — it repaints the text layer every frame. For a status line that's fine; for shimmer over large regions prefer the overlay variant: a `::before` with the highlight gradient, `mix-blend-mode`/mask over the text, animated with **`transform: translateX()`** (compositor-only). Keep `will-change` off small text (promoting tiny layers wastes memory; reserve it for the overlay case) [INFERENCE from general compositing behavior; no product source].

**Per-character variant.** Split into `<span>`s, stagger `opacity`/`filter` per glyph (motion-primitives `TextShimmer` exposes `duration`/`spread`; shadcn demo-page uses motion-primitives' text-shimmer [X9]; flowtoken does word-level `fadeIn`/`dropIn` for streaming [26]). Cost: JS splitting + N animated nodes — use for short status strings only.

**Reduced motion (non-negotiable).** All of the above must sit behind:

```css
@media (prefers-reduced-motion: reduce) {
  .thinking { animation: none; background: none; color: var(--color-fg-muted); }
}
```

Static muted text still communicates state via the label itself ("Thinking…"). This mirrors the Personal/Startpage reference build, which honors `prefers-reduced-motion` throughout.

**Bundle/perf cost:** zero JS, zero dependencies, a few lines of CSS — clears `scripts/check-startup-bundle.mjs` trivially. This is why X's craft advice is "10 lines of CSS beats importing a kit" (@KingDDev: plain CSS worked in two prompts where MagicUI integration failed [X9]).

### 3. Thinking orbs — fidelity tiers

| Tier | Technique | Recipe sketch | Cost | Who uses it |
|---|---|---|---|---|
| **A. Pure CSS** | Stacked `radial-gradient`s on a rounded element + `filter: blur()` halo behind; keyframes breathe `scale`/`opacity` | `.orb { border-radius:50%; background: radial-gradient(circle at 35% 35%, oklch(75% .15 250), var(--color-primary) 60%, transparent 70%); animation: breathe 2.4s ease-in-out infinite; }` + `::before` blurred copy for the glow | ~0 bundle; transform/opacity are composited; blur is a one-time filter cost per frame on a small layer | The de-facto indie/community orb (dozens of ChatGPT-orb recreations) [X8] |
| **B. SVG gooey** | Bebber's goo filter: `feGaussianBlur stdDeviation="10"` then `feColorMatrix` alpha-contrast `… 0 0 0 18 -7`, applied via `filter: url(#goo)`; 2–3 circles orbit and merge | blobs coalesce into one orb and split apart — great "agents merging" metaphor | ~0 bundle; SVG filters are CPU/GPU paint-heavy per frame — keep the filtered region small | Community loaders; no major product confirmed [INFERENCE] |
| **C. Canvas 2D** | One `<canvas>`, per-frame radial gradients + additive `globalCompositeOperation="lighter"`, `requestAnimationFrame` | fine for 1–2 orbs with noise-driven wobble | 0 deps, small JS; CPU-bound (main thread) — pause when offscreen/hidden | Many voice-orb demos [secondary] |
| **D. WebGL shader** | Fragment shader: noise-displaced sphere, fresnel edge glow, color uniforms per state (idle/listening/thinking/speaking) | `@paper-design/shaders-react` — `<MeshGradient>`, `<NeuroNoise>`, `<Metaballs>`, `<SmokeRing>` etc. (28 shaders), zero-dependency, Apache-2.0, React components or raw GLSL; or OGL/Three.js custom like aguscruiz/voiceorb | paper-shaders: zero runtime deps (README) — smallest shader path; Three.js is a much heavier dep for one orb (custom OGL builds exist precisely to avoid it [30]) [no byte number verified — see Gaps] | Apple Siri orb: Metal/shaders [INFERENCE]; ChatGPT voice orb: shader-based [INFERENCE — no public confirmation]; paper-shaders used by Linear, Vercel, Mercury (logo wall on repo) |

**Notes per tier:**
- Tier B caveat: the feColorMatrix alpha trick has spotty support/bugs in Safari/Firefox — it can degrade to a plain blur (unlumen UI documents this; CSS-Tricks is the canonical tutorial) [27, 28]. **This matters extra for us: Tauri's macOS renderer is WKWebView (WebKit)** — test gooey early or skip to tier A/D.
- Tier D reality check: paper-shaders' own positioning is backgrounds/texture "masked with shapes and text" — an orb is a masked MeshGradient/NeuroNoise with a breathing `speed` uniform. WKWebView supports WebGL, but a shader that runs 24/7 must be gated to the "assistant active" state and paused on `visibilitychange` [INFERENCE — engineering judgment].
- The X verdict on orbs applies to our choice: praise attaches to **environmental lighting, material depth, hardware fit** (Apple) and **state-reactivity** (requested for ChatGPT: "change colors based on emotion," "break apart into smaller orbs") — not to a ball that only bobs [X4]. If we ship an orb, it needs states (idle/thinking/streaming/error), not one loop.

### 4. Streaming text — typewriter vs token-fade vs blur-in

- **What the leaders actually do:** ChatGPT, Claude, and Gemini all render plain **token-by-token markdown append** — text materializes at generation speed with at most a subtle caret [secondary: tigerabrodi, pockit, prompt-kit]. The "typewriter" effect users perceive is mostly the *model's own token rate*, not an artificial animation. matteing's early analysis credits the perceived magic to *anthropomorphic pacing*, not to glyph effects [15].
- **Markdown safety is the real engineering problem.** Streams contain constructs that are only valid when complete (`**` half-bold, unclosed code fences). Production renderers buffer partial constructs, and — per tigerabrodi's deep-dive — **re-parse the full source for correctness but patch only changed DOM nodes**, keeping render cost ~constant regardless of response length [29]. Re-parsing + full React re-render per token is the known failure mode (layout thrash, CPU spikes on long answers).
- **Token-fade / blur-in reveals** (word-level `fadeIn` with 0.3–0.5 s ease, or `filter: blur(4px)→0`) are available as libraries — prompt-kit `ResponseStream` (`typewriter` vs `fade` modes; fade "can be hard to get working with markdown without custom remark plugins"), flowtoken `AnimatedMarkdown` [31, 26]. Verdict: safe on *plain-text* status lines and short answers; on full markdown, prefer instant append + a trailing caret.
- **Caret/comet indicators:** a solid block caret (like iA/ChatGPT) or a small gradient "comet" dot at the stream head that disappears on completion. Cheap: a `::after` on the last paragraph with `opacity` pulse; hide it the frame the stream ends. Perplexity's cursor-builds-the-asterisk is the branded version of this idea [8].
- **Numbers:** streaming cuts *perceived* wait 55–70% at identical latency [secondary: groovyweb 2026 trend report] — and NN/g's attention guidance (feedback within ~50 ms, attention drift after ~1 s dead time) is the underlying why [32, 33].

### 5. Skeleton vs shimmer vs spinner — 2025–26 guidance

- **Use skeletons** when content is being fetched and layout context matters (message timeline, room list): they preview structure, prevent layout shift, and are perceived as faster than spinners at identical load times (Luke Wroblewski's study; NN/g video "Skeleton Screens vs. Progress Bars vs. Spinners") [32, 34].
- **Use spinners** only for short, blocking actions (send, join, auth) [34].
- **Anti-flicker contract (Adobe Spectrum pattern library):** if a task usually finishes under ~2 s but *can* complete under 500 ms, **delay 500 ms before showing** the spinner; once shown, keep it for a minimum dwell (community norm: ≥1 s — "don't show at all under 1 s; if shown, hold ≥1 s"). Progress bars: don't show for tasks under ~3 s [35, 36].
- **Shimmer abuse is now called out on X:** heavy gradient skeletons "draw too much attention and make loading feel longer" (@Jakubantalik — prefers opacity pulse); "we all copied the same shimmer loader… hard to see in light mode" (@thdxr, OpenCode — replaced it); a 1.5 s decorative shimmer made users think "the AI is slow" (@AvaneesaBee) [X7]. Design rule: **one** loading signal per surface; never stack skeleton + shimmer + spinner.
- For Chat specifically: the timeline should skeleton-shimmer on initial sync (it already has layout shape to preview), but the *AI presence* states should use shimmer **text + status words**, not gray bars — text shimmer reads as "cognition," bars read as "network" (X: shimmer has become the general async primitive, so meaning now comes from context and wording [X1, X9]).

### 6. Ambient AI flourishes — recipes

**Glow border (Apple Intelligence ring).** Rotating conic gradient clipped to a border ring, plus a blurred copy behind for the halo:

```css
@property --a { syntax: "<angle>"; initial-value: 0deg; inherits: false; }
.ai-ring { position: relative; border-radius: var(--radius-md); }
.ai-ring::before, .ai-ring::after {
  content: ""; position: absolute; inset: 0; border-radius: inherit;
  background: conic-gradient(from var(--a),
    oklch(70% .15 250), oklch(75% .14 160), oklch(80% .15 90), oklch(70% .15 250));
  animation: spin 1.8s linear infinite;   /* Apple's ~1.8 s/loop */
}
.ai-ring::before { padding: 2px; -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
                   -webkit-mask-composite: xor; mask-composite: exclude; }  /* ring only */
.ai-ring::after { filter: blur(12px); opacity: .5; z-index: -1; }           /* halo */
```

Matches the published ring spec (2px, 4 colors, 1.8 s clockwise + blur halo) [4]. `@property` enables smooth angle animation; fallback: rotate a square oversized pseudo-element inside `overflow: hidden`. Cost: zero JS; two painted layers — fine around the composer during "assistant active" only. **X warning:** rainbow glow near text/light surfaces reads "inelegant/tacky" (@flyosity, @UniverseIce) — on our neutral light theme, desaturate toward `--color-primary` + one accent [X4].

**Breathing dots.** 1–3 dots, `scale`/`opacity` on staggered `animation-delay` (e.g. 1.4 s ease-in-out, 0/160/320 ms delays) — the classic typing-indicator grammar, acceptable as a minimal "assistant present" mark in the room list/header. Transform+opacity only; free.

**Particle dust.** Sparse rising/fading specks behind an active AI surface: cheapest honest version is a tiny canvas (C) or a single element with 20–30 precomputed `box-shadow` specks animated via `translateY`/opacity keyframes. Keep count low and gate to active state; X has no love for ambient particle spam, and WKWebView paint cost is real [INFERENCE].

### 7. Mapping patterns → our future AI surfaces

App context (verified in repo): no AI surface or typing indicator exists yet; composer is `src/components/messages/Composer.tsx`, timeline renders `MessageBubble` from `RoomView.tsx`, theme tokens are oklch neutrals + `--color-primary: oklch(55% 0.18 250)` in `src/styles/global.css`. Fine-grained file:line insertion points belong to 07-surface-map; these are the pattern-level assignments:

| Surface | Assigned patterns | Why / notes |
|---|---|---|
| **Composer-adjacent status line** (strip under `Composer` in `RoomView`) | Shimmer text (bg-clip recipe, §2) + rotating status verbs ("Thinking… / Reading #room… / Drafting…") | Matches ChatGPT status-card + Gemini sequenced-verbs pattern that X praises as "trustworthy waiting." Words carry the meaning; shimmer carries the aliveness. Pure CSS — no bundle-gate risk. |
| **In-timeline AI response bubble** (`MessageBubble` variant) | Token-by-token markdown append with DOM-patching renderer (§4) + caret/comet at stream head; shimmer only on the header line while pre-first-token; collapsible "Thought for Xs" reasoning block (Granola pattern) | Append+patch avoids the markdown re-render trap. Pre-first-token is the one true dead time — that's where the shimmer label belongs. Granola/ChatGPT reasoning affordance keeps transparency X demanded. |
| **Room-level "assistant is thinking" presence** (room header / room-list row) | Breathing dot in `--color-primary`, or tier-A CSS orb; optional conic glow border on the *composer only* while the assistant is active in this room | Small, state-aware, quiet — the Linear/Granola lesson. Orb goes here (ambient presence), NOT replacing inline status; X mocks orbs that just bob during long waits. Tier D (paper-shaders) orb is a later, opt-in upgrade. |
| **Global** | One signal per surface; 500 ms show-delay + 1 s min-dwell on any spinner; everything behind `prefers-reduced-motion`; shimmer gradient in oklch primary tint, never rainbow-purple | Encodes §5 anti-flicker contract and the X anti-cliché verdict. |

## Pattern catalog

| Pattern | What it is | Seen at | Implementation sketch | Cost (bundle/perf) | Chat applicability (1–5) + where |
|---|---|---|---|---|---|
| Shimmer text (bg-clip) | Bright band sweeping across label glyphs | ChatGPT, v0, Cursor-style "Generating…" | §2: `background-clip:text`, 300% gradient, 2 s sweep, seamless loop | 0 JS; repaint/frame on text layer (fine at label size) | **5** — composer status line, pre-first-token bubble header |
| Shimmer w/ pause rhythm | Sweep that rests between passes | MagicUI AnimatedShinyText | Keyframes 0/90/100 hold, sweep 30–60%, 8 s loop | 0 JS | **4** — anywhere shimmer runs long; prevents strobe fatigue |
| Composited shimmer overlay | Highlight layer translated over text | Craft recipes | `::before` + `translateX`, mask/blend | 0 JS; compositor-only | **3** — only if shimmering >1 line of text |
| Per-character fade | Glyph/word staggered reveal | motion-primitives TextShimmer, flowtoken | Split spans, stagger opacity/blur | JS splitting; N nodes | **2** — short status strings only |
| Thinking orb, CSS | Radial-gradient ball + blur halo, breathing | Community ChatGPT-orb recreations | §3 tier A | ~0; composited | **4** — room-level assistant presence |
| Gooey orb | Blobs merge/split via SVG goo filter | Community loaders | feGaussianBlur + feColorMatrix alpha-contrast | 0 JS; filter paint cost; **WKWebView risk** | **2** — risky on Tauri/WebKit; skip unless tested |
| Canvas orb | 2D canvas, additive radial gradients | Voice-orb demos | rAF + `lighter` composite | Small JS; main-thread CPU | **3** — if orb needs noise wobble without WebGL |
| WebGL shader orb | Noise-displaced sphere, fresnel, state colors | Apple Siri orb [INF], ChatGPT voice orb [INF], paper-shaders | `@paper-design/shaders-react` MeshGradient/NeuroNoise | Zero-dep lib but non-trivial; GPU; must pause when hidden | **3** — later "delight" upgrade, gated to active state |
| Conic glow border | Rotating gradient ring + blur halo | Apple Intelligence edge glow | §6 `@property --a` + conic-gradient + mask | 0 JS; 2 layers, active-only | **3** — composer ring during assistant-active; desaturated |
| Breathing dots | Staggered scale/opacity dots | Typing indicators everywhere | 3 dots, 1.4 s, 160 ms stagger | ~0 | **4** — room list/header presence, typing indicator upgrade |
| Particle dust | Sparse drifting specks | Ambient hero sections | box-shadow specks or tiny canvas | Low but real paint cost | **1** — not worth it in a dense chat UI |
| Token-fade streaming | Word-level fade/blur-in on stream | prompt-kit, flowtoken | Segment + CSS animation; markdown-hostile | Small JS + remark work | **3** — plain-text answers only |
| Caret/comet | Block caret at stream head | ChatGPT, Perplexity (branded) | `::after` opacity pulse, hide on end | ~0 | **5** — every streaming bubble |
| Reasoning status / "Thought for Xs" | Collapsible process view with timer | Granola, ChatGPT, Claude | Header + timer + expandable block | Small JS | **5** — transparency is the X-demanded feature |
| Skeleton shimmer (bars) | Gray layout-preview placeholders | Timeline/room-list loading | Pulse/sweep on placeholder blocks | ~0 | **4** — initial sync only; never stacked with other signals |
| Delayed spinner | Spinner with show-delay + min-dwell | Adobe Spectrum guidance | 500 ms delay, ≥1 s dwell | ~0 | **4** — send/join/auth actions |

## Sources

Web (access date 2026-07-31 for all):

1. Google Design — "Gemini AI Visual Design" — https://design.google/library/gemini-ai-visual-design (primary)
2. 9to5Google — "Gemini sparkle icon getting the four-color Google treatment" (2025-06-30) — https://9to5google.com/2025/06/30/new-gemini-icon/
3. 9to5Google — "Google equates Gemini's gradient design to 1984's smiling Macintosh" (2026-01-17) — https://9to5google.com/2026/01/17/gemini-gradient-design/ (secondary)
4. Art of Styleframe — "Designing for Apple Intelligence: AI UI Patterns 2026" (ring spec: 2px conic, 4 colors, 1.8 s) — https://artofstyleframe.com/blog/designing-for-apple-intelligence-ui-2026/ (secondary, includes CSS rebuild)
5. TechCrunch — "Apple gives Siri a makeover" (2024-06-10) — https://techcrunch.com/2024/06/10/apple-gives-siri-a-makeover/
6. 1000logos — "Copilot Logo and symbol, meaning, history" — https://1000logos.net/copilot-logo/ (secondary)
7. DesignYourWay — "The Copilot Logo History, Colors, Font, And Meaning" — https://www.designyourway.net/blog/copilot-logo/ (secondary)
8. Smith & Diction — "Branding perplexity.ai" (2023-08-18; cursor→asterisk loading animation) — https://medium.com/smith-diction/branding-perplexity-ai-70eb2cb2ef48 (primary, by the studio)
9. shadcn/ui — `shimmer` util docs ("Generating response…", `background-clip: text`, currentColor) — https://ui.shadcn.com/docs/utils/shimmer (primary)
10. FuseLab — "Agent UX: UI Design for AI Agents in 2026" (2026-05-08) — https://fuselabcreative.com/ui-design-for-ai-agents/ (secondary)
11. Linear — "Design for the AI age" (2025-04-07) — https://linear.app/now/design-for-the-ai-age (primary)
12. Refero Styles — "Linear design system" notes — https://styles.refero.design/style/90ce5883-bb24-4466-93f7-801cd617b0d1 (secondary)
13. Granola Docs — "Understanding model selection in Granola Chat" ("Thought for Xs" indicator) — https://docs.granola.ai/help-center/getting-more-from-your-notes/understanding-model-selection-in-granola-chat (primary)
14. Margelo — "Building a ChatGPT-Style AI Chat App in React Native with RAG & Streaming" (Skia shimmer recreation; v0 uses same cue) — https://blog.margelo.com/building-native-llm-chat-app-with-rag (secondary engineering)
15. matteing.com — "Building a delightful 'thinking' animation in React" (2023-09-11; anthropomorphism analysis) — https://matteing.com/posts/creating-a-magical-chatgpt-like-thinking-animation-in-react (secondary)
16. Wikipedia — "OpenAI o1" (thinking-block UI description) — https://en.wikipedia.org/wiki/OpenAI_o1 (secondary)
17. Kyle Martinez — "Reverse Engineering Claude's ASCII Spinner Animation" (2025-10-21) — https://medium.com/@kyletmartinez/reverse-engineering-claudes-ascii-spinner-animation-eec2804626e0 (secondary)
18. DesignRush — "Claude Logo Design: The AI Mark Built To Look Like None Of Its Rivals" — https://www.designrush.com/best-designs/logo/claude-logo-design-the-ai-mark-built-to-look-none-of-its-rivals (secondary)
19. BUCK — "Notion AI Assistant" case study (eyebrows wave while thinking; Rive State Machine) — https://buck.co/work/notion-ai (primary)
20. Fast Company — "Notion's new animated AI assistant looks more 'New Yorker' than Clippy" (2024-10-01) — https://www.fastcompany.com/91192119/notions-new-animated-ai-assistant-looks-more-new-yorker-than-clippy (secondary)
21. The Brand Identity — "How BUCK gave Notion's AI assistant a hand-drawn personality" (2026-01-29; Rive detail) — https://the-brandidentity.com/project/how-buck-gave-notions-ai-assistant-a-hand-drawn-personality (secondary)
22. Ragged Edge — "Granola rebrand and campaign" — https://raggededge.com/partnerships/granola (primary, by the studio)
23. jh3yy — shimmer recipe + CodePen — https://codepen.io/jh3y/pen/Exqbaem (via X post, X6)
24. MagicUI — "Animated Shiny Text" component source (pause-rhythm keyframes) — https://magicui.design/docs/components/animated-shiny-text (primary)
25. Theo Soti — "Create Animated Text Gradients with Pure CSS" (seamless-loop rule) — https://theosoti.com/short/animated-text-gradient/ (secondary)
26. flowtoken — streaming LLM animation library (fadeIn/dropIn word animations) — https://github.com/Ephibbs/flowtoken (primary repo)
27. CSS-Tricks — "The Gooey Effect" (Lucas Bebber; feGaussianBlur + feColorMatrix) — https://css-tricks.com/gooey-effect/ (canonical tutorial)
28. unlumen UI — "Gooey SVG Filter" (Safari/Firefox support caveat) — https://ui.unlumen.com/components/gooey-svg-filter (secondary)
29. tigerabrodi.blog — "How To Build a Performant AI Markdown Renderer" (2026-03-29; re-parse/patch strategy) — https://tigerabrodi.blog/how-to-build-a-performant-ai-markdown-renderer (secondary engineering)
30. GitHub — aguscruiz/voiceorb (Three.js orb w/ 4 states) — https://github.com/aguscruiz/voiceorb (primary repo); Dan Jackson — "Building a Voice Reactive Orb in React" (OGL, 2025-10-24) — https://medium.com/@therealmilesjackson/building-a-voice-reactive-orb-in-react-audio-visualization-for-voice-assistants-2bee12797b93 (secondary)
31. prompt-kit — "Response Stream" docs (typewriter vs fade; fade vs markdown caveat) — https://www.prompt-kit.com/docs/response-stream (primary)
32. NN/g — "Skeleton Screens vs. Progress Bars vs. Spinners" (video) — https://www.nngroup.com/videos/skeleton-screens-vs-progress-bars-vs-spinners/ (primary research org)
33. madecurious — "INP and the Illusion of Speed" (Wroblewski perceived-speed study; 50 ms feedback expectation) — https://madecurious.com/articles/inp-and-the-illusion-of-speed/ (secondary)
34. One Thing Design — "Skeleton Screens vs Loading Spinners: When to Use Each" (2026) — https://www.onething.design/post/skeleton-screens-vs-loading-spinners (secondary)
35. Adobe Spectrum — "Progress indicator" pattern (500 ms delay rule; progress bar ≥3 s) — https://developer.adobe.com/commerce/admin-developer/pattern-library/feedback-to-user/progress-indicator (primary design-system guidance)
36. Raccoons — "A React Hook to prevent flickering spinners" (min-dwell ≥1 s norm) — https://www.raccoons.be/what-we-think/articles/a-react-hook-to-prevent-flickering-spinners (secondary)

X/Twitter (all **sentiment/leads, not specs**; via grok CLI headless, 2026-07-31):

- X1. @tranmautritam (2026-03-03) viral 4-way thinking-animation comparison, ~3.4k likes — https://x.com/tranmautritam/status/2028800603057745931 ; replies: @rameswar08, @uiuximran (Claude "calm/intentional"), @willbeeching ("brand personality compressed into a loop"), @Franz_0903 ("least animation is best, chatgpt"); @samir_sawarkar (2026-07-14) status cards make "waiting feel trustworthy" — https://x.com/samir_sawarkar/status/2077031863365898413 ; @AndrewofArt (2026-07-27) Claude "exactly right" — https://x.com/AndrewofArt/status/2081602513447321658 ; @bahauddinalam (2026-07-07) Gemini "makes me anxious" — https://x.com/bahauddinalam/status/2074415961235722684
- X3. @RileyRalmuto (2026-07-29) Anthropic removing reasoning traces = transparency backstep, ~393 likes — https://x.com/RileyRalmuto/status/2082268748421935197 ; @paneudaemonium "waiting bobble… boring" — https://x.com/paneudaemonium/status/2082527560043561442 ; @johnennis, @koharishant, @cheatyyyy (same thread cluster)
- X4. Orb praise/mock: @SadlyItsBradley (2026-06-08) Siri orb environmental lighting — https://x.com/SadlyItsBradley/status/2064090210598596689 ; @loreciac (2026-06-12) Dynamic Island "perfect orb," ~3.8k likes — https://x.com/loreciac/status/2065581217425064286 ; @itstheBMAC (2026-07-27) Liquid Glass Siri praise; mock: @UniverseIce (2024-06-18) rainbow "tacky" — https://x.com/UniverseIce/status/1802962017852223732 ; @flyosity (2024-06-10) "inelegant" near text/light surfaces — https://x.com/flyosity/status/1800287352721645780 ; @NickADobos (2024-09-25) orb "should change colors based on emotion" — https://x.com/NickADobos/status/1838828639171023233 ; @rohitsabu_ (2026-07-24) "orb should be useful… break apart into smaller orbs" — https://x.com/rohitsabu_/status/2080731895911034970 ; @ssmns36446 "bobbing feels silly" — https://x.com/ssmns36446/status/2082295021181743284
- X6/X7/X9. Implementation & abuse: @jh3yy (2026-06-22) canonical shimmer snippet, ~920 likes — https://x.com/jh3yy/status/2069041022307291495 ; @jh3yy (2022-08-08) `background-attachment: fixed` skeleton tip — https://x.com/jh3yy/status/1556693814122725381 ; @delba_oliveira (2022-07-19) Tailwind skeleton, ~2.8k likes — https://x.com/delba_oliveira/status/1549426693357568001 ; @uxgodwin (2026-06-17) cheap-vs-premium easing — https://x.com/uxgodwin/status/2067101809672585403 ; @JohnPhamous (2024-10-17) content-length-scaled shimmer — https://x.com/JohnPhamous/status/1846963157027508504 ; @devongovett (2024-09-25) auto-skeletons from layout — https://x.com/devongovett/status/1838980741197447529 ; @shadcn (2025-03-28) motion-primitives text-shimmer in demo — https://x.com/shadcn/status/1905688745862725654 ; @thdxr (2025-11-21) "we all copied the same shimmer loader" — https://x.com/thdxr/status/1991751318629937432 ; @Jakubantalik (2025-11-04) gradient skeletons make waits feel longer — https://x.com/Jakubantalik/status/1985679671397089551 ; @AvaneesaBee (2026-05-10) 1.5 s shimmer = "AI is slow" — https://x.com/AvaneesaBee/status/2053550942578942369 ; @KingDDev (2026-05-01) plain CSS beat MagicUI integration — https://x.com/KingDDev/status/2050179528392077666 ; @stephublabs (2026-07-31) shimmer escaped AI into general async — https://x.com/stephublabs/status/2083054944698134593 ; @BuildwithOmar (2026-04-21) sparkle-icon cliché — https://x.com/BuildwithOmar/status/2046555641255182545 ; @usmankqureshii (2026-07-30) "purple gradient, neural mesh, sparkle icons" — https://x.com/usmankqureshii/status/2082859016213147907
- X8. @SwamiMalode (2026-07-07) "fluid voice orb inspired by ChatGPT Voice Mode" — https://x.com/SwamiMalode/status/2074453530522558602 (example of community orb recreations)

Repo (read-only, 2026-07-31):

- R1. `src/components/messages/Composer.tsx`, `src/components/rooms/RoomView.tsx` — composer/timeline structure; no typing indicator or AI surface exists today.
- R2. `src/styles/global.css` — oklch tokens (`--color-fg-muted` oklch(45% 0 0), `--color-primary` oklch(55% 0.18 250)); bundle gate `scripts/check-startup-bundle.mjs` per campaign brief.

## Gaps & inference

- **Copilot, v0, Cursor in-app thinking/streaming motion** is described from product observation and secondary writeups; no public engineering sources exist. Exact timing/easing marked [INFERENCE]/[secondary] inline.
- **ChatGPT voice-orb and Siri-orb renderers** (WebGL/Metal/shaders) are unconfirmed by the vendors — marked [INFERENCE]; X post @praveenisomer claims Apple Intelligence glow effects "done using shaders… After Effects" (sentiment, not spec).
- **paper-shaders byte size**: README states "zero-dependency" and "very lightweight" but publishes no byte figure; I did not find a trustworthy bundlephobia number, so no size claim is made. Measure before adopting (bundle gate exists).
- **55–70% perceived-wait reduction** for streaming comes from one 2026 trend listicle (groovyweb) — secondary, directionally consistent with NN/g attention guidance but not a controlled study.
- **Notion AI streaming specifics** (exact text reveal behavior) observed via case studies only; marked secondary.
- Grok/X data: handles/dates/URLs as returned by grok CLI; engagement numbers approximate; all X material labeled sentiment. One grok query (shimmer/skeleton dev sentiment) was truncated mid-thread but the artifact (artifact://53) was recovered in full.
- Granola's exact "Thought for Xs" animation styling is not documented publicly; the indicator text/behavior is from their docs (primary), the visual treatment is [INFERENCE].
