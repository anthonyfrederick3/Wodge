# GPUI desktop feasibility (Tauri → native Rust/GPUI)

**Status:** research complete 2026-07-31 · **Decision: PARKED — not pursuing** ·
revisit triggers in §11. No production source was touched.

**Question:** Could the desktop app move from Tauri (webview + React) to native
Rust/GPUI — for a more beautiful, modern, truly-native app — while keeping a
web build?

**Short answer:** Yes, technically — the ecosystem crossed the maturity line in
the last ~9 months, and our `src-tauri` core is unusually well positioned
(~90% reusable in-process). The real cost is not GPUI risk, it is **the end of
"one React UI, two runtimes"**: the web build stays React, so every UI feature
would be built and maintained twice from then on.

---

## 0. Conclusion (the decision)

**Not worth it for us, now.** Rationale:

1. **The motivation is aesthetic, and aesthetics don't need a new renderer.**
   WKWebView can render anything GPUI can draw; what it can't fake is native
   *feel* (menu bar, vibrancy, IME, OS text rendering, notifications with
   actions). If the app feels like "a web wrapper," a design pass on the
   existing Tauri shell fixes that for a small fraction of the cost.
2. **The structural costs land hardest on a project our size.** Dual UI
   maintenance forever; ~33k LOC of TS tests protect only the web half; boards
   (a differentiator) become a webview island or get descoped; the mobile door
   (which the contract already anticipates) closes; and the Tauri build hasn't
   even shipped yet — packaging/signing is still open ROADMAP work.
3. **Renderer performance is not our differentiator.** Zed and Longbridge bet
   on GPUI because UI perf *is* their product. Ours is E2EE chat + boards +
   forge integration.

**Instead:** (a) ship the Tauri build (finish packaging/signing), (b) fund the
design pass — custom titlebar, window vibrancy, motion design, tighter visual
system — which buys most of the "modern native" feeling for weeks, not a
quarter, (c) keep this doc as the parked option.

## 1. Why it was plausible (and wasn't a year ago)

| Fact | Evidence |
|---|---|
| `gpui` is on crates.io — **0.2.2, Apache-2.0**, first real release 2025-10-09 | crates.io/crates/gpui; `crates/gpui/Cargo.toml` `license = "Apache-2.0"` |
| Official **web/WASM platform merged** into zed main 2026-02-26 (`gpui_web` crate, PR #50228, by Zed staff Veykril) | github.com/zed-industries/zed/pull/50228 (`merged_at` 2026-02-26) |
| **gpui-component** (Longbridge): 60+ widgets, 12.3k★, Apache-2.0, active (last commit 2026-07-30), releases 0.1.0→0.5.1 in 12 months, powers the commercial **Longbridge Pro** trading terminal | github.com/longbridge/gpui-component |
| gpui-component ships a **live in-browser WASM gallery** (its `story-web` crate on `gpui_web`) | longbridge.github.io/gpui-component/gallery/ |
| Linux renderer moved Blade→**wgpu** (merged PR #46758; Blade was "a mess ... for 3rd party apps"); macOS stays Metal, Windows stays D3D11 | zed PR #46758 |
| A **chat client already ships on this stack**: `coop` (nostr E2E messaging, gpui + gpui-component, dmg/exe/flatpak releases) | github.com/lumehq/coop (GPL-3.0 — study, don't copy) |
| 110 crates.io reverse-deps of gpui; healthy app ecosystem (OpenLogi 7.9k★, zedis 2k★, Loungy 1.7k★…) | crates.io reverse_dependencies; zed-industries/awesome-gpui |

Our own de-risking was already done: the tauri-spike **verified** matrix-rust-sdk
0.17 against a live Synapse ([tauri-spike.md](tauri-spike.md) §0), and
`src-tauri/` is that same SDK core.

## 2. What the switch would look like

Today: one React UI, two runtimes behind `MatrixDataLayer` (82 members) —
`WebDataLayer` (matrix-js-sdk) on web, `TauriDataLayer` (759-LOC invoke shim →
72 `#[tauri::command]`s) on desktop.

After: **React web build unchanged**; new GPUI binary hosting matrix-rust-sdk
**in-process** — no IPC, no serde wire DTOs, no DTO-parity gate, no Tauri.

```
┌─ Web (unchanged) ─────────────┐   ┌─ Desktop (new) ────────────────────┐
│ React UI → WebDataLayer       │   │ GPUI UI (gpui + gpui-component)    │
│   → matrix-js-sdk (WASM crypto)│  │   entities, cx.notify()            │
└───────────────┬───────────────┘   │        ▲        │                  │
                └──── HTTPS ────────┼────────┼────────▼──────────────────┤
                                    │  bridge.rs sync loop (channel,     │
                                    │  not Tauri events)                 │
                                    │  commands/*.rs as plain fns        │
                                    │  state.rs / crypto.rs / error.rs   │
                                    │  matrix-sdk 0.17 + matrix-sdk-ui   │
                                    └────────────────────────────────────┘
```

### src-tauri reusability (9,564 LOC Rust — mapped by grep, not estimate)

| Module | LOC | Verdict |
|---|---|---|
| `state.rs` (AppState, session lifecycle) | 1,523 | **Reusable unchanged** — zero tauri imports; re-home from `.manage()` to a GPUI entity |
| `dto.rs` (serde DTOs + SDK→DTO conv.) | 1,224 | Mostly **evaporates** — DTOs exist for the IPC boundary; keep only as a UI view-model where convenient. The parity-gate test dies with it |
| `crypto.rs` (keychain, stores, UIA-SSO) | 585 | **Reusable unchanged** |
| `error.rs` (typed AppError codes) | 166 | **Reusable unchanged** |
| `bridge.rs` (sync loop, delta classification) | 1,070 | Light adaptation — swap 3 `tauri::Emitter` sites for a channel into entities |
| `commands/*.rs` (12 domain files) | ~6,300 | Light adaptation — strip `#[tauri::command]`, `State<'_>`→`&AppState`; `app.path()`→`dirs`; media returns bytes not `ipc::Response`. ~45 of 72 are thin SDK→DTO mappings; ~27 hold real logic (auth/restore, SSO loopback, timeline, boards, admin, encryption) |
| `lib.rs`, `main.rs`, `build.rs`, `tauri.conf.json`, `capabilities/` | ~170 | **Discard** (Tauri machinery) |

Runtime note: matrix-sdk is tokio; GPUI runs its own executor — Zed ships
`gpui_tokio` for exactly this (coop uses it; verified in coop's workspace
Cargo.toml).

## 3. The UI rewrite surface (numbers from wc/grep, 2026-07-31)

`src/` total: **63,907 LOC** (400 files) = ~30.5k prod + ~33.2k test.
**Rewrite surface ≈ 12.5k prod LOC** (components + board glue + styles + hooks),
plus the boards island (~12.5k more, mostly external).

Two scope corrections that make this *cheaper than it sounds*:

- **No markdown, no syntax highlighting, no lightbox, no DnD, no router.**
  Message bodies are plain-text by design (`packages/contracts/src/dtos/timeline.ts`
  — "renders as React text nodes, never HTML"). Composer is text-only
  (`SendContentDTO = { kind: "text" }`). The scary rich-rendering work simply
  does not exist in this app today.
- The virtualized-timeline blocker is smaller than first assessed: core GPUI has
  **both** `uniform_list` (fixed rows, `y_flipped` for bottom-anchored chat) and
  **`list` (variable-height virtualized, `ListState::splice`, `FollowMode`)** —
  `crates/gpui/src/elements/list.rs`. Scroll-anchoring mechanics (200 LOC
  `useTimelineScroll`) still need re-derivation, but the primitive exists.

### Area-by-area difficulty

| Area (React LOC) | GPUI path | Difficulty |
|---|---|---|
| Timeline + bubbles (1,517) | `list`/`uniform_list` + `StyledText`; scroll anchor re-derive | **High** (mechanics, not breadth) |
| Spaces/sidebar breadth (~2,700, 25 comps) | gpui-component `tree`, `list`, `sidebar`, `searchable_list` | **High** (breadth) |
| E2EE recovery UX (922 + 477 hooks) | dialogs/forms; cross-surface state machine | Med-high |
| Settings + devices (667+) | gpui-component `setting`, dialogs | Med |
| Admin console (~1,400) | `data_table` (virtualized), forms | Med |
| Emoji picker (frimousse wrapper) | **Build it** — no GPUI equivalent exists; emojibase JSON dataset is portable | Med |
| Auth/SSO (242 + 351 hooks) | `input` (IME-safe), reuse `sso.rs` loopback | Med-low |
| Composer (~150) | gpui-component `input` multiline (has IME marked-range support) | Low |
| Toasts, menus, dialogs, primitives (~1,400) | gpui-component `notification`, `menu`, `dialog`, `popover`… | Low |
| Avatars/media (~250) | `img` element + custom `ImageCache` (must add the **authenticated** mxc fetch — gpui's stock `cx.http_client()` won't carry the access token) | Low-med |
| **Boards** (1,441 + engine-jam 3,467 + board-kit ~11.4k, external) | **Not portable.** Excalidraw is a JS canvas app. Options in §5 | **Decision required** |

### The react-query layer doesn't port — it gets re-answered

57 call sites (19 `useQuery`, 2 `useQueries`, 36 `useMutation`, all in
`src/hooks`) plus a hand-rolled event→invalidation router (9 event types → ~20
query-key families with per-family staleTimes). In-process this becomes: bridge
deltas mutate entities → `cx.notify()`. Genuinely new design work: optimistic
leave (snapshot/rollback), optimistic send with txnId reconciliation, unread
3-layer tracking, toast error policy (13 mutations opt out). The *event
classification* in `bridge.rs` (activity/comments/permissions) survives and is
exactly the granularity guide for `notify()`.

## 4. Capability check: GPUI core vs. chat needs

Verified against zed main @98f39bf (2026-07-31):

✅ **Present in core:** variable-height virtualized lists; IME plumbing on all
desktop OSes (NSTextInputClient model / IMM32 / text-input-v3 / XIM); rich
styled text; images incl. **animated GIF/WebP** + remote loading + `ImageCache`;
SVG (resvg); animations with easings + `reduce_motion`; multi-window;
**vibrancy (macOS) / Mica (Win11) / transparent / blurred** window backgrounds;
custom titlebars (traffic-light positioning); native **macOS menu bar**
(`set_menus` → NSMenu); context-menu popup primitive (`AnchoredPopup`,
Wayland-correct); **OS notifications with actions** (UNUserNotificationCenter /
WinRT toast / notify-rust); OS file **drag&drop in and out**; **clipboard incl.
images and files**; native file dialogs; full keymap/keybinding system;
**color emoji** first-class per platform (AppleColorEmoji bitmaps, D3D
color-glyph shader, NotoColorEmoji via cosmic-text; ZWJ-cluster-safe shaping);
**AccessKit wired on all 3 desktop OSes** (macOS/Windows-UIA/Linux-AT-SPI) with
an author model (`a11y_role`, `on_a11y_action`); tailwind-style `Styled` API;
`#[gpui::test]` + headless test contexts; screen-capture support (scap) if
calls ever land.

✅ **In gpui-component:** all widgetry above plus markdown + basic-HTML
rendering, tree-sitter highlighting, charts, dock layout, themes (22 bundled,
JSON-defined), i18n — and **`gpui-wry`**, a real-webview embed (wry fork) that
is the escape hatch for anything GPUI can't render.

❌ **Missing (would be custom work):** system **tray** (upstream PR #44047
*rejected*; third-party `liora-tray` exists); **global hotkeys** (none — in-app
keymap only); **video playback** (no video element; community
`gpui-video-player`, 81★); **emoji picker** (none anywhere); ready-made
text-input widget in core (gpui-component's `input` covers it); theme system in
core (gpui-component's covers it).

⚠️ **Watch-items:** Windows IME is IMM32-based with a fixed-but-real CJK bug
cluster from the Windows launch (#40300, #40592, #41881 editor-freeze…);
Wayland fractional-scaling blur (#33464, #25195) and an fcitx5 regression
(#37235); Linux GPU history (Blade-era freezes; one post-wgpu Radeon freeze
#50229). English-only desktop chat is unaffected; CJK users on Linux Wayland
deserve a regression pass.

## 5. The three hard strategic costs

1. **Dual UI maintenance.** The data-layer contract was designed precisely so
   *one* React UI serves web+desktop ("nothing above the data layer changes").
   GPUI breaks that invariant: web stays React, desktop becomes Rust. Every new
   screen, dialog, and UX tweak is implemented twice, forever. The 82-method
   contract and its ~33k LOC of TS tests keep paying off **only for web**.
2. **Boards.** engine-jam + external board-kit are Excalidraw/DOM. Options:
   (a) embed the existing board bundle via **gpui-wry** — keeps parity, admits
   a webview island into the "native" app; (b) descope boards on desktop v1
   (web-only feature); (c) long-term port to something like `gpui-whiteboard`
   (loses Excalidraw compat). Note `commands/boards.rs` (comments crawl,
   sync-tickets, power-levels) is reusable in all three.
3. **Mobile door closes.** Tauri v2 targets iOS/Android from the same core, and
   the codebase already anticipates mobile (`#[cfg_attr(mobile,
   tauri::mobile_entry_point)]`, `nativePush`/`backgroundSync` capabilities).
   GPUI has **zero** mobile backends. If mobile is in the future, it becomes a
   third UI (or Element-X-style per-platform SDK usage).

Plus the ecosystem risk profile: pre-1.0 "often breaking changes" (README's own
words); crates.io 0.2.2 is **9 months behind main** and architecturally
different (monolith vs. split crates, Blade vs. wgpu) → you pin a **git rev**
like gpui-component and coop do, and budget upgrade churn; **Zed-first
contribution policy** — features Zed doesn't need get rejected upstream (tray,
custom shaders; a `gpui-ce` fork exists but lags ~381 commits); docs ≈ "read
the Zed source" (no book, 10/46 rustdoc examples); GPUI+deps cold build is
multi-minute (though matrix-sdk already dominates our build); no turnkey
bundler/updater — Tauri's packaging/updater plugins are replaced by
cargo-bundle/manual dmg-msi-flatpak + something like coop's `auto_update`
crate. (Our ROADMAP hasn't invested in Tauri packaging yet, so little sunk
cost here.)

## 6. The web-build question — three honest options

| Option | Verdict |
|---|---|
| **A. React web + GPUI desktop (dual UI)** | The credible one. Web app, PWA, e2e suite untouched. This is the "feasible" claim above. |
| **B. GPUI everywhere, web via `gpui_web` WASM** | Not credible today. `gpui_web` is merged but **unreleased, self-described "basic"**: no file dialogs, no menus, no AccessKit found; matrix-sdk-on-wasm inside a GPUI shell is unproven; would throw away a working, tested web app. Revisit in 12–18 months — the gallery proves the direction is real. |
| **C. Stay Tauri, invest the effort in design** | **Chosen.** See §0. |

## 7. Reality check on the motivation

"More beautiful/modern, not a web wrapper" splits in two:

- **Visual polish** is design work, not renderer work. A Tauri/WKWebView app
  can look indistinguishable from native (and Tauri already supports custom
  titlebars, transparent windows, and vibrancy plugins). If the app feels like
  "a web wrapper," that's 95% CSS/interaction design — fixable in place at a
  tiny fraction of a rewrite's cost.
- **Native feel** is what GPUI actually buys: Metal/D3D rendering, real menu
  bar, OS-grade text/IME/emoji, vibrancy/Mica, native notifications with
  actions, no webview quirks (CSP, IndexedDB crypto-store carve-outs, memory
  ceilings), in-process SDK (no IPC/DTO tax), and a single-language codebase.
  Also genuinely *loses*: tray, global hotkeys, video, mobile, one-UI economy.

## 8. Alternatives considered (brief)

| Framework | Web build? | Native fidelity | Notes |
|---|---|---|---|
| Stay Tauri + design investment | same as today | medium (webview) | **Chosen.** Cheapest path to "beautiful"; keeps mobile door open |
| **GPUI (this proposal)** | via dual UI (A) | **highest** | Feasible per this doc; parked |
| Dioxus | yes | low — desktop Dioxus is *also a webview*; native renderer (blitz) experimental | Same wrapper feel we'd be trying to escape |
| egui / iced | yes (wasm) | medium-low (immediate mode look, DIY widgets) | Weaker chat widget ecosystem than gpui-component |
| Slint | yes (wasm) | medium | Dual **commercial/GPL** license — conflicts with proprietary distribution |
| Makepad | yes (wasm) | high | Impressive but tiny ecosystem, pre-1.0, single-vendor risk > GPUI |
| Flutter desktop | separate | high | Not Rust; second language + runtime; matrix SDK story weaker |

## 9. If ever pursued (the parked plan)

Mirror the tauri-spike pattern — spike before commitment:

1. **Spike (~3–5 days), `verification/gpui-spike/`** — standalone crate: gpui
   (git rev pinned to match gpui-component 0.5.x) + `gpui_tokio` + matrix-sdk
   0.17, against the throwaway Synapse. Prove: login (reuse `state.rs`/
   `crypto.rs` verbatim) → sync → room list → **variable-height virtualized
   timeline with reverse scroll** → text composer with IME → image avatar via
   authenticated `ImageCache`. Measure: cold build time, release binary size,
   RAM vs. the Tauri build.
2. **Decision gate** on spike results + a boards decision (gpui-wry embed vs.
   descope) + explicit acceptance of dual-UI maintenance.
3. **Vertical slice (est. 4–8 weeks, 1 engineer [INFERENCE])**: login/SSO,
   space/room rails, timeline + composer + reactions, unread, toasts — behind
   a feature flag, Tauri build still shipping.
4. **Parity push (est. +2–4 months [INFERENCE])**: settings/devices/recovery
   UX, admin console, emoji picker, spaces depth, packaging/updater.

Total honest estimate to parity: **one engineer, one quarter** [INFERENCE —
grounded in the LOC tables above, not a comparable migration].

## 10. Revisit triggers

Re-open this decision when any of these become true:

- Desktop becomes the flagship surface and native polish is a stated
  competitive edge (the Element X bet).
- We hit real webview walls: timeline perf at scale, memory ceilings, or we
  want tray / global hotkeys / screen-share for calls.
- `gpui` reaches 1.0 or a regular release cadence (kills the git-pin churn
  risk).
- `gpui_web` matures (a11y, file dialogs, releases) enough that **one** Rust UI
  could serve desktop *and* web — that changes the whole equation.

## 11. Sources

- crates.io: `gpui` 0.2.2 (2025-10-22, Apache-2.0, 179k downloads); `gpui-component` 0.5.1; 110 reverse deps
- zed-industries/zed: PR #50228 (gpui_web, merged 2026-02-26); PR #46758 (wgpu Linux, merged); `crates/gpui/{README.md,Cargo.toml,src/elements/{list,uniform_list,img,animation,text}.rs,src/platform.rs,src/window/a11y.rs}`; issues #33464 #25195 #37235 #40300 #40592 #41881 #44047 (tray, rejected); discussion #1856 (Zed-first policy, gpui-ce)
- longbridge/gpui-component: README + `crates/ui/src/` inventory (57 public modules); `crates/story-web/` (WASM gallery); `gpui-wry`
- lumehq/coop: workspace Cargo.toml (gpui_tokio usage), release assets (dmg/exe/flatpak), GPL-3.0
- This repo: [tauri-spike.md](tauri-spike.md) (verified SDK spike); [architecture/native.md](architecture/native.md), [architecture/data-layer.md](architecture/data-layer.md); src-tauri module census + src LOC inventory (wc/grep, 2026-07-31)
- zed-industries/awesome-gpui (adopters); gpui-book (community docs, 253★)

*Method note: findings were produced by two research agents (external GPUI
deep-dive with 30 cited sources; internal codebase inventory), with key claims
independently re-verified against primary sources (crates.io, GitHub PR/issue
APIs, repo READMEs). Gaps not verifiable at research time: gpui_web IME
maturity, minimal binary size, screen-reader real-world quality.*
