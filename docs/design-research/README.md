# Design research — modern motion & juice for Chat

**Campaign date:** 2026-07-31 · **Status:** complete · Method:
[00-campaign.md](00-campaign.md) (7 specialist agents, X research via local
grok CLI, ~250 sources) · Live state: [00-research-state.md](00-research-state.md)

This is the research half of the design pass the
[GPUI feasibility doc](../gpui-desktop-feasibility.md) recommended in place
of a native rewrite ("fund the design pass — custom titlebar, window
vibrancy, motion design, tighter visual system").

## Start here

1. **[synthesis/design-direction.md](synthesis/design-direction.md)** — the
   decision: three-layer stack (CSS-first + Motion + lazy shaders), the
   motion-law doctrine, five flagships (typing indicator, AI shimmer/orb
   presence, send/receive choreography, feedback micro-interactions, desktop
   polish), non-goals, risks.
2. **[synthesis/adoption-roadmap.md](synthesis/adoption-roadmap.md)** — five
   phases (0–4) with file:line targets and acceptance criteria.
3. **[synthesis/evidence-ledger.md](synthesis/evidence-ledger.md)** —
   claim-by-claim verification, contradiction register, weak-evidence list.

## Findings (specialist reports)

| File | Beat | Highlights |
|---|---|---|
| [01](findings/01-reference-schools.md) | transitions.dev, interior.dev, animations.dev, Oat, paper-shaders, copy-paste ecosystem | interior.dev = 69 MIT micro-interactions incl. typing-indicator/streaming-text; animations.dev six laws; 30-row pattern catalog |
| [02](findings/02-x-pulse.md) | X zeitgeist (10 grok queries, ~200 posts) | shimmer text settled craft; multi-state orbs > spinners; typing morph frontier; the skeptic counter-case |
| [03](findings/03-ai-presence.md) | AI thinking/streaming visuals (11 products) | shimmer + status words is the idiom; Claude's loader wins; orb = ambient only; 8 implementation recipes |
| [04](findings/04-chat-juice.md) | typing indicators & chat juice (12 products + Matrix spec) | FluffyChat bubble pattern; Element's 5s delayed-stop; m.typing/m.receipt/m.presence protocol facts; privacy toggles |
| [05](findings/05-motion-stack.md) | library evaluation for React 19 + Tauri | motion+tw-animate-css hybrid; GSAP license rejected; VT Canary-only; WKWebView envelope |
| [06](findings/06-desktop-polish.md) | Tauri vibrancy/titlebar/dark mode | Overlay titlebar; config-only windowEffects; CSP forbids inline theme script (use external); keep system font |
| [07](findings/07-surface-map.md) | Chat codebase inventory (27 surfaces, file:line) | **no typing indicator exists**; almost nothing animates; bundle gate is structural; memo-comparator hazard flagged |

## The one-paragraph version

The app currently animates almost nothing and has no typing indicator.
Adopt `tw-animate-css` + Motion (LazyMotion, ~19.6 kB) + lazily-loaded
paper-shaders; govern everything with the animations.dev/interior.dev laws
(purpose, <300ms, transform/opacity, interruptible, reduced-motion parity,
zero layout shift). Build in order: foundations → core juice → typing
indicator (biggest win, needs data-layer ephemeral events) → desktop shell
(Overlay titlebar, vibrancy, dark mode) → AI presence primitives when the AI
feature lands (shimmer text + status words now, multi-state orb later).
