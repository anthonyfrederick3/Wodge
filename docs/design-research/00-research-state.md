# Research state — design campaign

**Updated:** 2026-07-31 (campaign complete)

## Objective

Pick the motion/interaction patterns and implementation stack that make the
Chat app feel vibrant and modern (see 00-campaign.md). **Answered** — see
synthesis/design-direction.md.

## Waves

- Wave 0 ✅ — campaign brief, findings skeleton, grok CLI smoke-tested.
- Wave 1 ✅ — 7 specialists, all findings delivered.
- Wave 2 ✅ — key claims independently verified (synthesis/evidence-ledger.md),
  synthesis written: design-direction.md, adoption-roadmap.md,
  evidence-ledger.md, README.md.

## Agent assignments (all delivered)

| Agent | Owns | Result |
|---|---|---|
| ReferenceSchools | findings/01-reference-schools.md | ✅ 30-row catalog, interior.dev MIT verified |
| XPulse | findings/02-x-pulse.md | ✅ 10 grok queries, ~200 posts, 0 failures |
| AIPresence | findings/03-ai-presence.md | ✅ 11 products, 8 recipes |
| ChatJuice | findings/04-chat-juice.md | ✅ 12 products, Matrix spec facts |
| MotionStack | findings/05-motion-stack.md | ✅ hybrid stack decision |
| DesktopPolish | findings/06-desktop-polish.md | ✅ Overlay titlebar + windowEffects + CSP gotcha |
| SurfaceMap | findings/07-surface-map.md | ✅ 27 surfaces; no typing indicator found |

## Unresolved questions (carried to implementation)

- WKWebView shader GPU/battery cost — spike before phase 3 tier-D orb.
- Exact entry-chunk byte size — measure in roadmap phase 0, then fix budget.
- Whether `unread.highlight` reaching UnreadBadge unused is intentional —
  flagged; roadmap phase 1 uses it regardless.

## Contradictions

All resolved — see synthesis/evidence-ledger.md register (C1 GSAP license,
C2 typing placement, C3 orb role, C4 CSS vs JS springs, C5 shimmer scope).

## Weak-evidence claims

Carried and labeled in synthesis/evidence-ledger.md (product internals,
shader perf, 78px traffic-light constant, Fractal placement, streaming-wait
statistic, X engagement numbers).

## Next actions

- Stakeholder decision: ratify the stack + phase order in
  synthesis/adoption-roadmap.md (suggested: 0 → 1 → 2 → 4 → 3).
- Feed phases into docs/ROADMAP.md as the design-pass milestone.
- Roadmap phase 0 (foundations) can start immediately.
