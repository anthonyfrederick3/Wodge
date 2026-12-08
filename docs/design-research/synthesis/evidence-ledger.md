# Evidence ledger — design research campaign

**Compiled:** 2026-07-31 (wave 2) · Scope: every load-bearing claim in
[synthesis/design-direction.md](design-direction.md) and
[adoption-roadmap.md](adoption-roadmap.md), traced to findings + verification.

## Wave-2 spot verification (orchestrator, independent of the claiming agent)

| Claim | Finding | Verified against | Result |
|---|---|---|---|
| `motion` 12.43.0, MIT, peer `^18‖^19` | 05 | npm registry `/motion/latest` | ✅ exact match |
| `tw-animate-css` 1.4.0, MIT | 05, 01 | npm registry | ✅ exact match |
| GSAP 3.15.0 license is proprietary "no charge" (X claim "now MIT" is false) | 05 | npm registry license field | ✅ confirmed proprietary — **X ≠ spec, contradiction resolved** |
| `@paper-design/shaders` 0.0.78, Apache-2.0 | 05, 01 | npm registry | ✅ exact match |
| `ddoemonn/interior` MIT, ~250★ | 01 | GitHub API | ✅ MIT, 257★ |
| `paper-design/shaders` Apache-2.0, ~3.2k★ | 01 | GitHub API | ✅ Apache-2.0, 3,233★ |
| `knadh/oat` MIT, ~5.4k★ | 01 | GitHub API | ✅ MIT, 5,439★ |
| React `<ViewTransition>` is Canary/Experimental-only | 05 | react.dev page markers | ✅ Canary×7, Experimental×4 on the reference page |
| Tauri v2 config-only `windowEffects`/`WindowEffect` exists | 06 | v2.tauri.app config reference | ✅ present (9 WindowEffect / 3 windowEffects mentions) |
| No typing indicator anywhere in repo | 07, 04 | agent grep `m.typing\|sendTyping\|TypingNotification` repo-wide | ✅ zero matches (two agents independently) |
| Motion inventory ≈ none | 07 | agent grep over `src/` + `src/styles/` | ✅ ~15 transition-colors, 1 transition-opacity, 0 keyframes |
| Bundle gate is structural, not bytes | 07, 05 | `scripts/startup-bundle.mjs` read in full by both agents | ✅ concordant: LAZY_ONLY = Excalidraw markers only |

## Evidence quality by findings file

| File | Sources | Composition | Confidence |
|---|---|---|---|
| 01-reference-schools | 27 | vendor sites, GitHub repos, local vendor files (Startpage oat/paper builds byte-measured) | **High** — primary; star counts point-in-time |
| 02-x-pulse | 10 grok queries, ~200 cited posts | X sentiment via local grok CLI (all 10 queries succeeded, query log re-runnable) | **Sentiment only** — engagement numbers unverified snapshots; used for direction, never for specs |
| 03-ai-presence | 34 | 11-product survey (vendor blogs/design studios where possible), 8 implementation recipes, 18 X posts | **Med-high** — product internals partly [INFERENCE]/secondary (marked inline) |
| 04-chat-juice | 25 | spec.matrix.org (m.typing/m.receipt/m.presence/MSC2677), client source (matrix-react-sdk, element-x-ios, cinny, fluffychat), ~60 X posts | **High** for protocol + client behavior; **sentiment** for user feeling |
| 05-motion-stack | 24 | npm registries, bundlephobia, MDN BCD, react.dev, Tauri + Tailwind + WebKit docs, repo scripts read in full | **High** — every size/version/license cited with URL |
| 06-desktop-polish | 14 | Tauri docs/config reference, window-vibrancy changelog, repo config read in full, 15 X posts | **High** for config mechanics; Liquid Glass + some titlebar internals [INFERENCE] |
| 07-surface-map | 27 | repo-local file:line reads only | **High** — directly verifiable in-tree |

## Contradictions register

| # | Contradiction | Resolution |
|---|---|---|
| C1 | X post: "GSAP is now MIT" vs evaluation: proprietary | npm registry license field = "Standard 'no charge' license" → **proprietary; X claim false.** GSAP rejected (also on architecture grounds) |
| C2 | Typing indicator style: bubble (iMessage/FluffyChat) vs status line (Slack/Element) | Context-dependent: bubble + avatar stack for 1:1/small rooms, status line for large rooms (element-ios #4134 placement debate as precedent) |
| C3 | Orbs praised (Siri) vs mocked (ChatGPT voice "waiting bobble") | Orb only as multi-state ambient presence, never as the inline thinking indicator; inline = shimmer + status words |
| C4 | X craft consensus "CSS springs are enough now" vs "JS springs still smoother" (Florence × motiondotdev × Freiberg thread) | Hybrid: CSS `linear()` (with bezier fallback < Safari 17.2) for one-shots; Motion JS springs only where velocity transfer/interruption matters |
| C5 | Shimmer loved (AI thinking) vs shimmer abuse called out (skeletons "make loading feel longer") | One signal per surface; shimmer = cognition (text label), skeleton = network (initial sync only) |

## Weak-evidence claims (carried, labeled)

- Product internals for ChatGPT/Claude/Cursor/Copilot in-app motion — secondary/[INFERENCE] in 03; no public engineering sources exist.
- WKWebView shader GPU/battery cost — unmeasured; paper-shaders perf claims are vendor marketing. Spike required before phase 3's tier-D orb.
- `padding-left: 78px` traffic-light clearance — de-facto constant [INFERENCE]; `trafficLightPosition` removes the guesswork.
- Day-divider/pull-to-refresh recommendations in 04 — [INFERENCE], no primary demo.
- Fractal in-room typing placement — GitLab auth-blocked; [INFERENCE].
- Streaming "55–70% perceived-wait reduction" — single 2026 listicle; directionally consistent with NN/g, not a controlled study.
- X engagement numbers throughout — grok-reported snapshots; treat as order-of-magnitude.

## Method notes

- X research ran 100% through the local grok CLI headless (`grok -p …
  --max-turns 8`, web+X search on): 16 bounded queries across XPulse (10),
  AIPresence (3), ChatJuice (3), MotionStack (1), DesktopPolish (1) — some
  agents shared query budgets; zero failures, no fallbacks needed.
- Web research: direct URL reads (reader mode) + web_search; primary sources
  preferred per campaign rules; community/listicle content labeled secondary.
- No production files were modified at any point; all findings cite
  file:line for repo claims (independently re-checkable).
