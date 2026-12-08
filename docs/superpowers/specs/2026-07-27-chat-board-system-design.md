# Chat Board System — Design Spec

**Status:** Revised 2026-07-27 after direction change (two-engine board system, Penpot-as-our-engine).
**Supersedes:** `2026-07-27-modular-architecture-design.md` (single-engine draft, same day).
**Extends:** `Chat/docs/superpowers/specs/2026-06-25-matrix-client-design.md`.
**Related:** `Chat/docs/superpowers/specs/2026-06-30-e2ee-design.md` (board classification, §4.4); `2026-07-27-fork-parity-program-design.md` (the fork tranches that feed the design engine).

## Table of Contents

1. [Core Principle](#1-core-principle)
2. [Overview and Goals](#2-overview-and-goals)
3. [Direct-Mount Feasibility](#3-direct-mount-feasibility)
4. [Decisions and Rationale](#4-decisions-and-rationale)
5. [The Board Layer](#5-the-board-layer)
6. [Engine Contract](#6-engine-contract)
7. [Design Engine Boundaries](#7-design-engine-boundaries)
8. [Module Topology](#8-module-topology)
9. [Resource ACL Bridge](#9-resource-acl-bridge)
10. [Sequencing](#10-sequencing)
11. [Open Decisions](#11-open-decisions)

---

## 1. Core Principle

> **Chat gets a unified board product, but not a unified editor engine.**
> Jam and Design boards share identity, permissions, comments, presence,
> search/indexing, thumbnails, snapshots, AI context and embedding. Editing is
> delegated to the engine that fits the board type.

Every decision below follows from this. The corollary is equally binding:

> **Do not make Jam and Design share editing internals.** Jam stays fast and
> loose. Design stays precise and Figma-like. They share board infrastructure,
> not document models.

---

## 2. Overview and Goals

### Primary goals

1. **A unified board product inside Chat.** A board belongs to a conversation.
   Any member of a room can open its boards. A DM offers "start a jam."
2. **Two engines behind one shell.** Jam boards run an Excalidraw-derived
   engine; design boards run a Penpot-derived engine mounted directly into the
   Chat shell.
3. **A shared, server-readable board layer.** Chat does not treat boards as
   opaque editor blobs. Metadata, ACLs, comments, presence, snapshots,
   thumbnails, a node index, exports and cross-links live in a common model,
   while each engine keeps its richer native document underneath.
4. **Capability-graded surfaces.** Mobile is deliberately constrained; web and
   desktop target full parity per engine.

### Non-goals

- A unified document model across Jam and Design. Attractive and rejected —
  see §4.5.
- Upstream Penpot mergeability. Explicitly abandoned — see §4.2.
- End-to-end encryption of board content — see §4.4.
- A custom canvas engine written from scratch.

---

## 3. Direct-Mount Feasibility

The decision in §4.2 rests on evidence gathered from the fork on 2026-07-27 at
`2.17.1-RC2`. Recorded here because it is what makes the approach viable, and
because if any of it changes the decision should be revisited.

| Finding                                            | Evidence                                                                                                                                 | Consequence                                                                                                                                |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Penpot targets React 19.2.7                        | `frontend/package.json`                                                                                                                  | Chat is on `^19.0.0`. Same major — one React in the tree, hooks work across the boundary. This was the only true blocker and it is absent. |
| The `:main` build already emits ES modules         | `frontend/shadow-cljs.edn` — `{:target :esm … :external-index-format :esm}`                                                              | Vite can consume shadow-cljs output without a bridging build step.                                                                         |
| The editor is already isolated from product chrome | `:modules` graph separates `:main-workspace` from `:main-dashboard`, `:main-settings`, `:main-auth`                                      | Removing chrome is largely _excluding modules_, not deleting code.                                                                         |
| Modules can export named functions                 | `:exports {init app.main/init}` on `:main` and `:render`                                                                                 | An embed module can export a mount function through a supported mechanism.                                                                 |
| Router coupling is concentrated                    | 169 `.cljs` files under `ui/workspace/`; 3 reference `app.main.router`, and `workspace.cljs` requires it `:as-alias` (compile-time only) | "Strip routing assumptions" is a small, targeted change.                                                                                   |
| UI is rumext                                       | `frontend/deps.edn` — `funcool/rumext`                                                                                                   | Penpot components compile to React elements. Mounting is interop, not a rewrite.                                                           |

**Since resolved by the spike.** The store was named here as the unmeasured
risk. It is **149 lines** — a thin potok wrapper — and `:profile` appears in 4 of
169 workspace files, as a nudge-distance _preference_ rather than an auth check.
The workspace needs a profile-shaped map in state, not Penpot's auth flow. The
spike went further and mounted the workspace in a browser; see
`Penpot/docs/spikes/2026-07-28-penpot-mount-verdict.md`.

---

## 4. Decisions and Rationale

### 4.1 Two engines, one shell — ACCEPTED

Jam and Design are different products with different ergonomics. A single
engine serving both produces either a design tool that is clumsy for
whiteboarding or a whiteboard that cannot do serious vector work.

**Rejected — Penpot everywhere.** Best design parity, but too heavy for
chat-native jam workflows and for mobile.

**Rejected — Excalidraw everywhere.** Excellent jam parity, poor design parity.
Excalidraw is not a vector design tool and should not be made into one.

**Rejected — a custom editor.** Years of canvas work before parity with either.

### 4.2 Penpot becomes our design engine, mounted directly — ACCEPTED

The fork is not a customisation of upstream Penpot; it becomes the Chat design
engine. Upstream is an **inspiration and source donor, not a merge target.**
That much is decided.

**How it is mounted is decided: direct mount.** The Stage 2 coupling spike
(`Penpot/docs/spikes/2026-07-28-penpot-mount-verdict.md`) built a standalone ESM
bundle and mounted the workspace in a browser with no dashboard, no auth flow
and no router. Measured:

- **2 files touched** for the prototype, ~4 projected for production, and
  **zero of the 169 editor files**
- the workspace **compiles standalone** — its dependency graph needs neither the
  dashboard, auth nor router modules
- it **mounts and executes**, with its web worker configuring itself
- the first runtime failure is a **missing `team-id` in state** — a seeding gap,
  not app-shell dependence
- capabilities inject through Penpot's existing `read-only?` context; events
  read from 121 already-exposed derived refs

Direct mount is what buys shared layout, a shared command palette, shared
presence, shared comments, native AI context, and real control over the desktop
and mobile surfaces. An iframe forecloses all of those, and the spike found no
cost that justified giving them up.

**The cost that remains is CSS isolation**, not mounting — see §11.4.

**Cost, accepted explicitly:** the highest ownership burden of the options
considered. Once divergence begins, upstream fixes must be ported by hand. The
fork already exists and is being actively developed
(`2026-07-27-fork-parity-program-design.md`, branch `fork/foundation`), so this
cost is already being paid rather than newly incurred.

**Rejected — iframe embedding.** Fastest and safest, and it keeps merges
tractable. Rejected because "least native" is the wrong trade for a surface
intended to be a primary product experience, and because the spike showed direct
mounting costs ~4 files and no editor edits.

**Rejected — clean modularization first.** Splitting 167k lines into perfect
packages before the embedded product works would spend the entire budget on
refactoring with nothing shippable. Stabilise the embedded experience first,
then carve along the boundaries in §7.

### 4.3 Jam engine is Excalidraw-derived — ACCEPTED

MIT licensed, mounts as a React component, touch-capable. Jam boards need to
stay fast and loose; Excalidraw's element model and reconciliation are already
tuned for exactly that.

**Rejected — tldraw.** Closer FigJam analogue, but SDK 4.0 requires paid
licensing (~$6,000/year for teams up to 10, custom above) and production
deployments need valid license keys — an operational hazard in
restricted-network deployments. Revisit only if procurement clears both the
cost and offline key validation.

### 4.4 Board content is server-readable — ACCEPTED, requires sign-off

Messages remain end-to-end encrypted per the E2EE spec: the homeserver operator
cannot read message content. **Board content is explicitly a
lower-classification surface** — the board layer and both engines can read it.

This is permanent, not staged. It is also a prerequisite for the entire board
layer in §5: an index, thumbnails, search and AI context are impossible over
content the server cannot read.

Consequences that must be handled:

- **Security review** of the split guarantee — E2EE messages beside readable
  boards in the same room — documented, not discovered.
- **User-visible labelling** at the point of use (§5.6).

> **Requires organisational sign-off before build**, on the same footing as the
> IL-4 posture revision in the E2EE spec.

### 4.5 No unified document model — ACCEPTED

Jam and Design share board infrastructure and nothing about their document
internals. A common document model was considered and rejected: it would slow
both engines down and produce a worse editor for each. The shared surface is
the **node index** (§5.2), which is a projection, not a source of truth.

### 4.6 Capabilities are independent flags, not a ladder — ACCEPTED

A binary edit/view mode cannot express the intended experience, and neither can
a graded ladder — a ladder cannot represent "may export but not edit."
Capabilities are therefore an **independent set**:

| Capability | Meaning                                    |
| ---------- | ------------------------------------------ |
| `view`     | Pan, zoom, select, copy link               |
| `comment`  | Create and reply to comments               |
| `edit`     | Mutate the document                        |
| `export`   | Produce files or images from the board     |
| `inspect`  | Dev handoff, measurements, code generation |

**Capability is granted by the server** from the ACL (§9). A client asking for
more than its grant is refused server-side, never merely hidden.

**The surface profile is a separate axis.** What a user _may_ do comes from the
capability set; what a surface _offers_ comes from its profile. The effective
toolset is the intersection.

| Surface profile | Constraint                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `mobile`        | Jam: minimal edit tools only — sticky, text, simple drawing. Design: no editing tools; inspect/export subject to §11.3 |
| `web`           | Full tool palette per engine                                                                                           |
| `desktop`       | `web` plus native menus, clipboard, file import/export, local cache                                                    |

This separation matters: "mobile minimal edit mode" is a _surface_ decision, not
a permission. The same user with the same `edit` grant gets the full palette on
web and the reduced one on a phone, and the server does not need to know which
device they are on to authorise the write.

Desktop is the web editor wrapped, not a separate implementation.

---

## 5. The Board Layer

The shared, engine-agnostic system. **This is the key architectural asset** — it
is what makes two engines feel like one product, and it is the piece that
survives if an engine is ever replaced.

### 5.1 The board record

```
Chat
  Conversation (Matrix room)
    Board
      boardId, scopeId, kind: "jam" | "design"
      name, createdBy, createdAt, updatedAt
      acl            → derived from room membership (§9)
      thumbnailUri
      nodeIndex      → server-readable structure (§5.2)
      comments       → anchored to nodeId (§5.3)
      presence       → roster shared, cursors per-engine (§5.4)
      snapshots      → point-in-time restore points
      crossLinks     → board ↔ board, board ↔ message
```

#### The engine binding is derived, never stored in room state

An earlier draft carried a `documentRef` pointer on the board record. **That is
removed**, because room state is member-writable (see the power-level section
below) and a member-writable pointer to an engine payload is a
privilege-escalation vector: re-pointing a board at another document would let
the board's own room-membership check authorise access to a file that room
should never reach, and for jam boards it would desync the catalogue from the
sync service's persistence.

**The binding is `boardId`, and it is resolved by the engine's own service:**

- **Jam** — `jam-sync` keys scenes by `board_id` and stores the owning
  `room_id` itself, at creation. It never trusts a client-supplied pointer.
- **Design** — the design service maps `boardId` to its Penpot file and page
  server-side, recorded at creation.

So `boardId` is the boundary rather than a payload pointer. The board layer
still never parses a native format; it simply hands the engine an identifier and
lets the engine's service resolve and authorise it. This removes an entire class
of attack rather than mitigating it, and it makes the room-state record purely
descriptive — the worst a member can do by overwriting it is mislabel a board.

#### Power levels: rooms must opt in to boards

**The board catalogue lives in room state, and Matrix's `state_default` is 50.**
An ordinary member at PL 0 therefore cannot send `us.teambespin.chat.board`
in a default room — "start a jam" would fail for exactly the users it is meant
to serve. This is a hard requirement, not a detail:

> A room must carry `events: { "us.teambespin.chat.board": 0 }` in its
> `m.room.power_levels` before any member can create a board in it.

- **New rooms** set it at creation, alongside the room's other power-level
  configuration.
- **Existing rooms** need a one-time "enable boards here" action, available to
  members at PL ≥ 50 (changing power levels requires it).
- **Rooms without it** must degrade honestly: the board surface renders, states
  that boards are not enabled for this room, and offers the enable action to
  those who can perform it. It must not present a create affordance that fails.

**Rejected — a privileged catalogue service.** A service holding an admin token
could write board state on a member's behalf, but it would discard §9's
principal accreditation asset: no component holds privileged credentials, and
the homeserver remains the sole authority.

**Rejected — a catalogue outside Matrix.** Workable, but it forfeits three
properties this design leans on: room membership _is_ the ACL with no separate
sharing model, the board list arrives through normal sync and works offline, and
the ACL bridge proves membership and board existence in a single state read
(§9).

**Trust model, stated plainly.** Granting PL 0 write access to this state event
means any room member can overwrite any board _record_ in that room, because
Matrix has no per-`state_key` authorisation. The blast radius is bounded to
**descriptive metadata** — title, lifecycle, thumbnail pointer — precisely
because the engine binding is derived rather than stored (above). A member
cannot re-point a board at another document, cannot reach content they lack
`edit` for, and cannot desync the catalogue from engine persistence.

What remains is that a member could rename or archive a board they did not
create. That is acceptable and deliberate: the participants already share the
conversation, and every change is attributable through room state history.
**Content integrity is enforced separately** by the engine's service against the
`edit` capability (§9).

Comments avoid this problem entirely by living in the timeline rather than in
state — see §5.3.

### 5.2 The node index

A flat, engine-neutral projection of document structure:

```ts
type BoardNodeKind =
  | "frame"
  | "group"
  | "text"
  | "shape"
  | "sticky"
  | "image"
  | "component"
  /** A relationship between two nodes — the result of an agent's `connect` op. */
  | "connector";

interface BoardNodeBase {
  nodeId: string;
  name: string;
  parentId?: string;
  bbox: { x: number; y: number; w: number; h: number };
  /** Text content, and where a shape's or connector's label goes. */
  text?: string;
}

/** Endpoints are required by the union — an engine cannot omit them and compile. */
interface BoardConnectorNode extends BoardNodeBase {
  kind: "connector";
  from: string;
  to: string;
}

interface BoardElementNode extends BoardNodeBase {
  kind: Exclude<BoardNodeKind, "connector">;
}

type BoardNode = BoardElementNode | BoardConnectorNode;
```

A `connector` carries the ids it joins. Without them an agent reading a diagram
could see that a relationship exists but not what it relates, and so could not
reconstruct a graph it had just drawn — see `agent-access-design.md`. The
canonical definition is `@board-kit/contracts/board-node`; this block mirrors it.

One structure serves six product features: **search**, **comment anchoring**,
**deep links** to a node, **thumbnails**, **cross-links**, and **AI context**.
That convergence is the strongest argument for building it early — each feature
would otherwise need its own extraction path.

**Each engine emits its own index.** The board layer never reads a native
format. This is the critical rule:

- **Jam** — computed from the Excalidraw scene, which is already a flat JSON
  array. Trivial.
- **Design** — the Penpot-derived engine emits the index on its own save path.
  Because the fork _is_ our engine (§4.2), this is an addition inside code we
  own, not reverse-engineering of a third-party format across versions.

Had we chosen iframe embedding, the index would have required parsing Penpot's
serialized objects tree from outside — the single largest hidden cost in the
whole design, and direct ownership removes it.

### 5.3 Comments

One comment system across both board kinds, anchored to `nodeId` plus an
optional point offset. Comments live in the board layer, never in engine-native
storage — that is what lets a comment notify into the Matrix room, appear in
search, and survive an engine change.

Neither engine's built-in commenting is used.

**Comments are timeline events, not state events.** Type
`us.teambespin.chat.board_comment`, relating to the board id and node id, and
threaded with `m.thread`. This is deliberate and buys three things:

1. **Ordinary members can comment without any power-level change.**
   `events_default` is 0, so unlike the board catalogue (§5.1) commenting needs
   no room opt-in.
2. **Threading, notifications, redaction and edits come from Matrix**, rather
   than being reimplemented in the board layer.
3. **In an encrypted room, comments are end-to-end encrypted** — a _stronger_
   guarantee than the board content they annotate. That asymmetry is fine and
   worth noting for security review: the weaker surface is the board, and §5.6's
   labelling addresses it.

The consequence of (3) is that comment text cannot be server-side indexed in an
encrypted room. Comment search is therefore client-side over the decrypted
timeline, consistent with how message search already works. The **node index**
(§5.2) remains server-readable and is what makes boards findable.

### 5.4 Presence

**Split deliberately:**

- **Roster presence is shared.** Who is on this board, which surface, what
  capability. Rendered by the shell, identical for both kinds. It reaches the
  shell as a `roster` `BoardEvent` through the engine's `onEvent` channel (§6) —
  engines own the transport that discovers who is present, but the shell owns
  how presence looks.
- **Cursor presence is per-engine.** Excalidraw cursors are scene coordinates;
  Penpot's are page coordinates inside its own viewport model. There is no
  meaningful shared representation, and inventing one would leak engine
  internals into the board layer for no benefit.

### 5.5 Snapshots, thumbnails and export

Snapshots are engine-opaque blobs plus board-layer metadata. Thumbnails are
produced by the engine and stored by the board layer. Penpot's existing
`:rasterizer` module is the natural thumbnail producer for design boards.

### 5.6 Classification labelling

Per §4.4, a board opened from an encrypted room must not inherit that room's
implied protection in the user's mind. Both board kinds carry a persistent,
non-dismissible indicator. Wording is a security-review deliverable.

---

## 6. Engine Contract

The board layer talks to engines through one interface. Note what is **absent**:
no element type, no reconciliation, no document schema. Those belong to engines.

```ts
type BoardKind = "jam" | "design";
type Capability = "view" | "comment" | "edit" | "export" | "inspect";
type CapabilitySet = ReadonlySet<Capability>;

/** Everything an engine reports upward. Note: no cursor events — those stay inside engines. */
type BoardEvent =
  | { readonly type: "selection"; readonly nodeIds: readonly string[] }
  | { readonly type: "index"; readonly nodes: readonly BoardNode[] }
  | { readonly type: "dirty" }
  | { readonly type: "saved"; readonly at: number }
  | { readonly type: "comment-anchor"; readonly nodeId: string; readonly point?: Point }
  | { readonly type: "snapshot"; readonly snapshotId: string }
  /** Roster only — who is on this board. Cursor positions never appear here (§5.4). */
  | { readonly type: "roster"; readonly participants: readonly Participant[] };

interface BoardEngine {
  readonly kind: BoardKind;
  /** Mount the editor into a host element. Returns a live session. */
  mount(host: HTMLElement, opts: MountOptions): Promise<EngineSession>;
  /** Engine-produced projection for the board layer. Resolved by board id —
      the engine's own service maps it to a document and authorises it (§5.1). */
  buildIndex(boardId: string): Promise<readonly BoardNode[]>;
  renderThumbnail(boardId: string): Promise<Blob>;
}

interface MountOptions {
  readonly boardId: string;
  readonly capabilities: CapabilitySet;
  /** One channel for everything the engine reports, roster included. */
  readonly onEvent: (event: BoardEvent) => void;
}

interface EngineSession {
  setCapabilities(next: CapabilitySet): void;
  requestSnapshot(): Promise<string>;
  unmount(): void;
}
```

This is the authoritative shape. It matches `@chat/contracts` exactly — capabilities are the independent set from §4.6, never a graded level.

Each engine owns its own document sync entirely. The jam engine reconciles
Excalidraw elements by `version`/`versionNonce`; the design engine keeps
Penpot's collaboration model. **The board layer never merges documents.**

---

## 7. Design Engine Boundaries

The target decomposition of the Penpot-derived engine. Per §4.2 these are
carved _after_ the embedded product is stable, not before.

| Boundary               | Owns                                 | Rough origin in the fork            |
| ---------------------- | ------------------------------------ | ----------------------------------- |
| `design-core`          | Boot, state store, command dispatch  | `app.main.store`, `app.main.data.*` |
| `design-model`         | Document schema, geometry, types     | `common/src/app/common/types/*`     |
| `design-renderer`      | Canvas rendering, WASM engine        | `render-wasm/`, `app.render`        |
| `design-editor`        | Tools, panels, interactions          | `app.main.ui.workspace` (169 files) |
| `design-import-export` | SVG/PNG/PDF, `.penpot`, Figma import | `app.main.ui.export`, binfile       |
| `design-collab`        | Multiplayer session, cursors         | Penpot's ws/session layer           |
| `design-assets`        | Libraries, components, tokens        | `app.main.ui.workspace.libraries`   |
| `design-inspect`       | Dev handoff, code generation         | `app.main.ui.inspect`, T3 codegen   |

`design-inspect` is where the fork-parity program's T3 tranche (React + Compose
codegen, already done) surfaces inside Chat. `design-collab` is deliberately
last to be carved — the fork-parity spec puts the collaboration-model rewrite
out of scope, and this design does not reopen it.

---

## 8. Module Topology

Imports point down a layer only; nothing imports a sibling at the same layer.

```
L4  composition
    Chat app shell ................. board routes, command palette, layout
         │
L3  feature modules ....... never import each other
    auth  messaging  spaces  search  admin  encryption
    boards ......................... the board shell: list, comments, presence,
         │                            capability routing, classification banner
         ├── engine-jam ............. Excalidraw-derived
         └── engine-design .......... Penpot-derived (ESM from shadow-cljs)
         │
L2  primitives ..................... Button, Input, Modal, Sheet + tokens
         │
L1  runtime + adapters
    runtime ........... provider, data-layer selection, query client
    data-web   data-tauri   data-memory   board-matrix
         │
L0  contracts ............... no runtime DEPENDENCIES; pure helpers permitted
    MatrixDataLayer · BoardEngine · BoardNode · ResourceAcl · DTOs · events
    effectiveTools() · indexToSearchText() · findNode()
```

**Amended L0 rule.** The original constraint was "no runtime code." That is
narrowed to what it was actually protecting: **L0 imports nothing outside L0.**
Pure functions over contract types are permitted — `effectiveTools()` is needed
by both the shell and the engines, and engines sit above the shell, so any lower
home for it would be arbitrary. What remains forbidden is what the rule existed
to prevent: React, SDKs, platform APIs, I/O, or a dependency on any other
package.

Practical consequence: `@chat/contracts` can no longer be excluded wholesale
from coverage as types-only. Exclusions must name the individual type-only files,
and the pure helpers must be tested like any other code.

`engine-jam` and `engine-design` are siblings under `boards` and must not import
each other — that is the §1 corollary made structural. Both implement
`BoardEngine` from L0 and are selected at runtime by `board.kind`.

`engine-design` is a thin TypeScript package wrapping the shadow-cljs `:esm`
output: it imports the exported mount function, owns asset and WASM path
configuration, and adapts Penpot's callbacks to the `BoardEngine` interface. It
is lazily imported so the design engine never enters the entry bundle.

---

## 9. Resource ACL Bridge

Answers one question: _given this identity and this resource, what capability?_

Authorisation derives entirely from the user's own Matrix access token — the
bridge asks the homeserver, so the homeserver stays the authority and no service
holds privileged credentials:

1. `GET /_matrix/client/v3/account/whoami` → validates the token, yields user id.
2. `GET /_matrix/client/v3/rooms/{roomId}/state/us.teambespin.chat.board/{boardId}`
   → succeeds only for users who can read that room's state, proving membership
   and board existence in one call.
3. `GET .../state/m.room.power_levels` → the member's power level.

Power level maps to a capability **set** by deployment configuration, defaulting
to: non-member → denied; any member → `{view, comment, edit, export, inspect}`;
PL ≥ 50 → the same set plus the right to **manage** the board record (rename,
archive, delete, restore snapshots). Management is not a capability — it acts on
the record rather than the document — so it is returned alongside the set, not
inside it.

Surfaces then intersect the granted set with their profile (§4.6); the server
does not know which device is asking. Defaults are a starting point for security
review, not a fixed rule — an `editPowerLevel` threshold above `users_default`
withholds `edit` while leaving `view` and `comment` intact.

**Built once, reused.** The bridge is addressed by **opaque resource id** with a
resource-agnostic capability vocabulary, so a design board, a jam board, and any
future resource are all valid inputs with no schema change.

---

## 10. Sequencing

Each stage ends in something demonstrable. Stages 1 and 2 are independent and
may run in parallel; they are the two engines meeting one contract.

**Stage 0 — Board layer foundations.** `BoardEngine` and `BoardNode` contracts,
the ACL bridge, board records in room state, the board shell (list, create,
open, classification banner) with a stub engine. Ends with boards that exist,
are permissioned, and open to an empty surface.

**Stage 1 — Jam engine.** Excalidraw mounted behind `BoardEngine`, index
emission, sync service, and a tool palette narrowed by surface profile — sticky,
text and freehand on mobile; the full palette on web — from the same `edit`
grant. Ends with working jam boards in DMs and channels. _This proves the board
layer against the easy engine before the hard one depends on it._

**Stage 2 — Penpot coupling spike. COMPLETE (2026-07-28).** Verdict: **direct
mount**, backed by a workspace that compiles standalone and mounts in a browser
with 2 files touched and zero editor files. The first runtime failure was a
missing `team-id` in state — a seeding gap, not app-shell dependence. Full
findings in `Penpot/docs/spikes/2026-07-28-penpot-mount-verdict.md`; the one
cost carried forward is CSS isolation (§11.4).

**Stage 3 — Design engine, per the spike's verdict.** Scope depends entirely on
Stage 2's outcome. Under any verdict it ends with index emission, shared
comments, roster presence, capability enforcement and thumbnails via
`:rasterizer` — design boards as first-class members of the board system. Only
_how_ the editor is hosted is contingent.

**Stage 4 — Carve the boundaries.** §7, incrementally, driven by need. Not
before Stage 3 is stable.

**Stage 5 — Desktop affordances.** Native menus, clipboard, file import/export,
local cache in the Tauri shell.

Chat's own package modularization (`plans/2026-07-27-modularization.md`) is a
prerequisite for Stage 0 only insofar as `contracts`, `runtime` and `primitives`
must exist. The feature-package extractions can proceed in parallel.

---

## 11. Open Decisions

1. **Board classification sign-off (§4.4).** Server-readable boards beside E2EE
   messages needs organisational approval. _Blocks Stage 0._
2. **Package namespace.** `@chat/*` is a placeholder; a published-namespace
   decision is far cheaper now than across fifteen packages later.
   _Blocks Stage 0._
3. **Design capability on mobile (§4.6).** Whether the mobile surface profile
   exposes `inspect` and `export` for design boards, or restricts them to
   `view` and `comment`. Affects how much of `design-inspect` must run on a
   phone. _Blocks Stage 3._
4. **CSS isolation strategy (§4.2).** Penpot's stylesheet takes over a host
   page — measured: `body { overflow:hidden; width:100vw; height:100vh }` plus
   a global `* { box-sizing }`, which collapsed a 1400 px host page to 907 px
   and broke its scrolling. The surface is **four rule blocks out of 10,998**,
   so this is bounded, but the fix is unproven. Options: build-time scoping
   (recommended), Shadow DOM, or an iframe wrapper. _Blocks Stage 3 completion,
   not its start — all three keep the mount._
5. **Power-level mapping defaults (§9).** Security-review input, not a decision
   made here. _Blocks Stage 0 completion._
6. **Jam engine: fork or consume (§4.3).** Excalidraw as an npm dependency, or
   forked like the design engine. Consuming is cheaper; forking matters only if
   the reduced mobile palette needs changes to Excalidraw's tool model that
   upstream will not take. _Blocks Stage 1 completion._
