# Mascot exploration — Chat

**Date:** 2026-07-31  
**Trigger:** [Studiyo free mascot redesign tweet](https://x.com/Studiyoco/status/2083180962679336983)  
**Goal:** Experiment with a face for Chat (Matrix client + Jam boards) — full mascot and/or logo mark.

## What Studiyo’s reel actually shows

Pulled the amplify video and frame-sampled it. It is a **portfolio grid of soft 2D/clay product mascots**, not one redesign:

| Slot | Character |
|---|---|
| Ghost + santa hat | seasonal / soft blob |
| **Cloud face (blue→purple)** | logo-mark energy — closest to a chat brand mark |
| Globe pilot in biplane | travel app vibe (TripBFF-class) |
| Red notepad circle | journaling / notes |
| Sleep-mask blob | wellness / rest |
| Flame heart | passion / energy |
| Dizzy parrot | comic relief / chatty |
| Globe trophy | achievement |
| Green dino | playful consumer |

Craft notes from the reel + Studiyo site: **simple silhouette, big readable face, soft pastel/brand color, white card presentation, personality via pose not detail.** Their 3D work is separate (product renders, loops) — the tweet’s grid is mostly flat-friendly mascots that still animate well.

## Research takeaways (chat / messaging mascots)

Patterns from successful product mascots (Duo, Wumpus, Freddie, Snoo, Octocat) and our own design-research stack:

1. **Simple silhouette first** — must read at empty-state size *and* 32px favicon if the mark is shared.
2. **Strategic placement, not omnipresence** — Wumpus wins at empty rooms / errors; Freddie wins at the high-anxiety “send” moment. Clippy is the anti-pattern (interrupts).
3. **Personality > decoration** — one trait users can quote (Duo’s guilt, Wumpus’s curiosity).
4. **Animate the mark** — our AI-presence research already says “the brand glyph should be the loader.” A mascot face that blinks/bobs is free juice for empty states and reconnect screens.
5. **Match product truth** — Chat is E2EE Matrix + collaborative boards. The character should feel **warm + trustworthy**, not enterprise-Clippy or pure cartoon chaos.

Our tokens: primary blue ≈ `#2F6DF6` / `oklch(55% 0.18 250)`. Current icon is a generic 3-dot bubble on a rounded blue square (`public/icon.svg`).

## Concept directions we generated

| File | Direction | Verdict |
|---|---|---|
| `04-bubble-hero-wave.jpg` | 3D speech-bubble creature, typing dots on belly, waving | **Primary hero** — most “this is a chat app” |
| `07-bubble-celebrate.jpg` | Same character, celebrate pose | Empty-state “you’re in” / first-room win |
| `08-bubble-chill.jpg` | Same character, sleepy/idle | Offline / DND / quiet hours |
| `06-bubble-flat-2d.jpg` | Flat 2D cousin of the bubble | Closest to Studiyo grid craft; easy stickers |
| `05-cloud-face-logo-mark.jpg` | Minimal cloud face gradient mark | **Best pure logo** candidate (Wumpus/cloud energy) |
| `01-app-icon-smiley-bubble.jpg` | Soft 3D iOS-style app icon | Stronger than current 3-dot bubble; a bit generic |
| `02-cipher-messenger-e2ee.jpg` | Blue messenger + lock backpack + signal antennae | Fun E2EE story; busier; good secondary “secure” art |
| `03-jam-sticky-note.jpg` | Sticky-note board mascot | Great for **Jam boards** surface only, not whole-app |

**Working name (placeholder):** **Bub** / **Bubbles** / **Dot** — speech-bubble body + typing-dot motif. Rename when product naming locks.

## Recommended stack for shipping personality

| Layer | Use | How |
|---|---|---|
| **Logo mark** | App icon, favicon, splash, AI thinking glyph | SVG (`cloud-face-mark.svg` or refined bubble face) |
| **Full mascot stills** | Empty rooms, onboarding, 404, marketing | Hero 3D stills above; Lottie/WebP later |
| **In-product motion** | Idle empty state, reconnect soft-fail | **SVG animation** (`bubble-mascot-idle.svg`) — free, reduced-motion safe |
| **Marketing loops** | Landing, social, App Store preview | 3D video (Seedance / studio) only if we need film quality |

### Animation path decision

| Path | Pros | Cons | When |
|---|---|---|---|
| **SVG / CSS** (done) | Zero deps, dark/light tintable, `prefers-reduced-motion`, ships in bundle | Less “premium 3D” | **Default for product UI** |
| **Grok Imagine video** | Fast still→clip | Blocked here (ZDR requires `upload_url`) | When pipeline supports upload |
| **Seedance via OpenRouter** | Strong character motion, social-ready loops | Needs API key + cost; not in-app | Marketing clips / launch trailer |
| **Studio (Studiyo-class)** | Best craft, full expression sheet | Time/money; free redesign is a lottery | If mascot becomes brand centerpiece |

**Recommendation:** do **not** block product on Seedance. Ship SVG idle + stills now; use Seedance later only for landing/social if Bub becomes the face of launch. Rive is the middle ground if we want state-machine expressions without full 3D.

## Product placement map (if we adopt Bub)

| Surface | State | Asset |
|---|---|---|
| Empty room / no DMs | “Start a conversation” | `04` wave or SVG idle |
| First message sent | Celebrate | `07` |
| Offline / reconnect | Chill + status text | `08` + connection banner |
| Encryption setup success | Trust moment | subtle lock badge on Bub, or `02` once |
| Jam board empty | Board-specific | `03` sticky (optional second character) |
| AI / assistant thinking | Logo glyph animates | cloud-face mark as shimmer host (see findings/03) |
| App icon | Always | refined `01` or `cloud-face-mark.svg` |

Hard rule from research: **never unsolicited interruption** (Clippy). Mascot appears when the UI is empty or celebrating, not mid-compose.

## Next experiments

1. Pick hero: **Bub (bubble)** vs **cloud-face mark only** (lighter brand).
2. If Bub: lock a 3–pose expression sheet (wave / celebrate / chill already exist) and one SVG idle in empty state.
3. Optional: swap `public/icon.svg` to cloud-face or smiley-bubble for a visual A/B.
4. Optional: OpenRouter Seedance loop from `04-bubble-hero-wave.jpg` for marketing only.
5. Name the character once product naming is real (avoid shipping “Chat the Chat”).

## Assets in this folder

```
01-app-icon-smiley-bubble.jpg
02-cipher-messenger-e2ee.jpg
03-jam-sticky-note.jpg
04-bubble-hero-wave.jpg          ← 3D hero
05-cloud-face-logo-mark.jpg
06-bubble-flat-2d.jpg            ← Studiyo-adjacent flat
07-bubble-celebrate.jpg
08-bubble-chill.jpg
bubble-mascot-idle.svg           ← drop-in empty-state animation
cloud-face-mark.svg              ← logo mark candidate
README.md
```

Open the SVGs in a browser to see motion. Respects `prefers-reduced-motion`.
