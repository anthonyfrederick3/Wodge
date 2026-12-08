# Design research campaign — modern motion & "juice" for Chat

**Date:** 2026-07-31 · **Status:** active · **Orchestrator:** main agent

## Objective

The GPUI feasibility study ([docs/gpui-desktop-feasibility.md](../gpui-desktop-feasibility.md))
concluded: stay on Tauri/React and **fund the design pass** — motion design,
vibrancy, tighter visual system — instead of switching renderers. This campaign
does the research half of that design pass.

**Question:** Which modern motion/interaction patterns — from the
transitions.dev / interior.dev / animations.dev / Oat / paper-shaders school and
the broader 2025–2026 design-engineering zeitgeist (including X) — should the
Chat app adopt to feel vibrant, alive, and juicy, and what stack should
implement them?

Concrete targets named by the stakeholder:

- Shimmer text (AI "thinking" states)
- Thinking orbs / AI presence visuals (future AI integration)
- A much better typing indicator
- General juice: buttons, transitions, feedback in the half-second after a click

## Context inputs

- Chat app: React 19 + Tailwind v4 + Radix + @tanstack/react-query +
  @tanstack/react-virtual, Vite 6, Tauri v2 desktop (WKWebView). No animation
  library today. Neutral light theme, oklch tokens in `src/styles/global.css`;
  dark mode is planned-but-unbuilt. Startup bundle size is gated by
  `scripts/check-startup-bundle.mjs`.
- `../Personal/Startpage` — yesterday's reference build: paper-design shaders
  (animated dithering backdrop), Oat classless CSS, animations.dev-school pure
  CSS micro-interactions, `prefers-reduced-motion` honored.
- `research-prompts/ORCHESTRATOR.md` — the orchestration pattern this campaign
  mirrors (bounded briefs, owned output files, evidence rules, quality gates).

## Method

Wave 1 spawns 7 specialists, each owning exactly one file under `findings/`.
X/Twitter research runs through the local **grok CLI** headless mode:

```sh
grok -p "<bounded question>" --max-turns 8     # prints answer to stdout
```

(Web + X search are enabled by default. Give each grok call a ≥180s shell
timeout. One bounded question per call; request handle/date/URL citations.)

Web research uses direct URL reads + web_search, preferring primary sources
(vendor docs, GitHub repos, spec pages) over listicles.

Wave 2 (orchestrator) verifies key claims, then writes `synthesis/`.

## Evidence rules (binding on all agents)

1. Record the access date and, where relevant, the source's own date.
2. Label community posts/listicles as secondary evidence; X posts are
   sentiment/leads, not specs.
3. Mark anything unverifiable as `[INFERENCE]` — never fill gaps silently.
4. One agent, one findings file. Never edit another agent's file.
5. Production source is read-only. Findings go only under
   `docs/design-research/findings/`.
6. Bundle-size and performance claims must cite a number and its source.
7. Everything must pass through the "does this apply to a Matrix E2EE chat
   app on React+Tauri" filter — not generic design-gallery fluff.

## Deliverables

```
docs/design-research/
  00-campaign.md            this file
  00-research-state.md      live state (orchestrator-maintained)
  findings/
    01-reference-schools.md transitions.dev, interior.dev, animations.dev,
                            Oat, paper-shaders, copy-paste UI ecosystem
    02-x-pulse.md           X zeitgeist scan via grok (handles, demos, sentiment)
    03-ai-presence.md       thinking orbs, shimmer text, streaming AI states
    04-chat-juice.md        typing indicators, send/receive, reactions, presence
    05-motion-stack.md      animation/shader library evaluation + decision matrix
    06-desktop-polish.md    Tauri vibrancy, titlebar, dark mode, native feel
    07-surface-map.md       Chat codebase insertion points (file:line)
  synthesis/                (wave 2 — orchestrator)
    design-direction.md
    adoption-roadmap.md
    evidence-ledger.md
  README.md                 index
```

## Stop conditions

- Every findings file exists with sourced claims and an applicability filter.
- The synthesis names a recommended motion stack, a pattern shortlist mapped
  to concrete Chat surfaces (file:line), a phased adoption roadmap, and an
  explicit non-goals list.
- High-impact contradictions (e.g. library X vs Y) resolved or bounded.
