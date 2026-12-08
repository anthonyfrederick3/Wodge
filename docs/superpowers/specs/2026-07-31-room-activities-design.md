# Room Activities — Design Spec

**Status:** Approved 2026-07-31 (direction + four adjustments from Tomas; this
document records them as binding).
**Scope:** The room's Activities surface; retro sessions as the aggregate root
over their canvases; timeline projections; the freeze. The room-level
open-actions register is the named follow-up, NOT this spec.
**Extends:** `2026-07-27-chat-board-system-design.md`, board-kit's
`ceremonies-design.md`.

## 1. Goals and research basis

A retro is not a mode of a design board. Live testing said it in one line —
"retro should not be tied to a specific design board" — and two research
sweeps agreed from opposite directions: every dedicated retro tool models a
retro as a session with a lifecycle (create → guided phases → explicit close
→ frozen record), and every documented complaint about canvas-hosted retros
(Miro, FigJam) is a symptom of board-as-host — setup tax, escapable
facilitation, stale boards, no continuity. On the hub side the evidence
converged on: one generic per-room container over per-type buttons (Slack
retired its purpose-built channel canvas for exactly this), sessions as
VERBS with timeline cards (huddles), nothing rendered empty (the Teams Wiki
lesson), live signals escaping the hub to the room list (the Teams
missing-banner complaints), and a native list rather than an embedded
surface (the Element X widget collapse).

## 2. Decisions

### 2.1 The session is the aggregate root — ACCEPTED (adjustment 1)

Starting a retro provisions a jam board the SESSION owns. The board record
carries `purpose: "retro"` and `sessionId`. Purpose-tagged boards are
excluded from the ordinary Boards section and from every normal board flow
(rename, archive tile actions, plain board creation cannot mint one).
Otherwise Activities lists the same object twice, and an archived retro
canvas decays back into exactly the stale-board sprawl the research
catalogued.

The board id is DERIVED: `retro-<sessionId>`. Derivation is what makes
provisioning a retryable projection (§2.3) — any client holding the session
can recompute where its board must be, and a second provisioning attempt
converges on the same state key instead of minting an orphan.

### 2.2 One live retro per room; concurrency pinned — ACCEPTED (adjustment 2)

One live session per room, enforced where it always was: `startSession`
rejects `SessionActive`. The START ORDER makes two facilitators racing
safe:

1. The client GENERATES the `sessionId` (the store already accepts an
   injected id) and derives the board id from it.
2. `startSession` writes the session record. This is the authoritative
   claim; the loser of a race receives `SessionActive`, reads the winner's
   session, and proceeds as a participant — abandoning its own generated id,
   which at this point names nothing anywhere.
3. The WINNER provisions the board (state event keyed by the derived board
   id — naturally idempotent) and posts the start card.

Ceremony state is authoritative. Provisioning and cards are retryable
projections from the stable session id: any authorized client observing a
live session whose board record or start card is missing may (re)create
either, and convergence is by derivation, not coordination.

**The bound, stated honestly** (amended after implementation review): two
claims written in mutual blindness can BOTH exist transiently — Matrix
state has no compare-and-swap. Convergence happens at the reader: every
client elects the same live session deterministically (earliest stamp,
id tiebreak), the losing claimant concedes by clearing its own record, and
losing-side projections are superseded rather than orphaned. "Cannot leave
an orphan" therefore means "no orphan survives observation," not "no
second record ever exists."

### 2.3 Timeline events are projections, never authority — ACCEPTED (adjustment 3)

A failed start card does not invalidate a live session. A facilitator crash
after closing does not lose the summary. The rule that makes both true: the
SESSION RECORD carries everything a card needs, and cards carry the
`sessionId` they project.

- The frozen session record (§3.2) embeds the full summary payload — topics,
  tallies, structured action items — at close time. Any authorized client
  can therefore render or re-post the summary from state alone.
- Card retry: a client observing a session in a state whose card it cannot
  find in recent timeline (matched by `sessionId` in the card content)
  may post it. Duplicate suppression is best-effort by that match; a rare
  duplicate card is cosmetic, a missing one is a lost meeting — the
  asymmetry decides every tie.

### 2.4 Freeze order — ACCEPTED (adjustment 4)

Close sequence, in this order and no other:

1. **Freeze the canvas**: set the session board's lifecycle to `"archived"`.
   This is server-enforced, not cosmetic — verified in jam-sync:
   `authorise.forConnection` computes `writable = lifecycle === "active"`
   and strips `edit` from the announced grant; live connections re-grade on
   the ACL revalidation interval. Propagation is bounded by one interval,
   and the CLIENT cannot observe the relay's acknowledgment of the freeze
   — so step 2 reads the scene after the archive WRITE, and the frozen
   record includes every write the relay accepted up to that read. A write
   the relay accepts inside the window but after the read exists on the
   archived board and not in the summary: bounded, rare, and preferred
   over a close that blocks on an acknowledgment the protocol does not
   offer.
2. **Close the ceremony**: `endSession`, writing the frozen record with the
   embedded summary payload (§3.2), computed from the post-freeze scene and
   the store's tallies.
3. **Publish the summary card** into the room timeline, as a reply in the
   start card's thread when one exists.

A closed retro whose canvas still accepts writes is not frozen; the order
above is what makes step 2's record final.

### 2.5 The Activities hub — ACCEPTED

The room's Boards surface becomes **Activities**: a native sectioned list.

- **Live now** — a running retro, always first, one-click join. Rendered
  only while a session runs.
- **Boards** — the existing catalogue, minus purpose-tagged boards.
- **Retros** — past sessions, newest first (title, date, participant count,
  action-item count); opens the frozen record: summary + the archived
  canvas read-only. The section materializes only once a session exists.
- Future sections (Forge) join the list without renegotiating navigation.
- One `+ New ▾`: `New jam board` / `Start retro` (design boards join when
  that engine lands). "Start retro" also exists at the room header level
  while the hub is closed — sessions are verbs.
- Live signaling escapes the hub: the room list row carries a live
  indicator while a session runs, and the start card is the in-timeline
  entry. Neither is the sole path — that redundancy is the research's
  strongest single finding.

### 2.6 Open-actions staging — ACCEPTED

The room-level action register (lifecycle, carry-forward, completion,
next-retro preload) is the immediate FOLLOW-UP. This spec defines the
structured action item NOW (§3.3) so the frozen records the follow-up will
read never need anonymous sticky text migrated into structure later. The
initial release renders action items in the timeline summary and the frozen
session view; nothing more.

## 3. Schemas

### 3.1 Board record additions (Chat's board state event)

```
purpose?: "retro"        // absent = ordinary board
sessionId?: string       // present iff purpose is
```

Parsers treat an unknown purpose as an ordinary board (defence in depth);
the catalogue EXCLUDES purpose-tagged records from board listings and
tile actions; the Activities Retros section derives from SESSIONS, never
from boards, so the object appears exactly once.

### 3.2 Session records, keyed by id

Sessions move from the single-slot state event to
`state_key = sessionId`. The live session is the one with `endedAt`
undefined (at most one; §2.2). Reading BOTH shapes is the migration: a
legacy single-slot record answers as before, and closing it writes the
frozen record under its id.

The frozen record embeds the summary payload:

```
{
  ...CeremonySessionContent,        // as today, endedAt set
  summary: {
    topics: [{ nodeId, text, votes }],   // ranked, from post-freeze scene + tallies
    actionItems: [ActionItem],           // §3.3
    participants: string[],
    startedAt, endedAt,
  }
}
```

### 3.3 ActionItem (fixed now, consumed by the follow-up)

```
{
  actionId: string,
  text: string,
  ownerId?: string,
  dueAt?: number,
  status: "open" | "done",
  sourceSessionId: string,
  sourceNodeId: string,
}
```

Lifted at close from the Actions column's live nodes: `text` from the node,
`sourceNodeId` its id, `actionId` freshly generated, `status: "open"`,
owner and due date unset until the follow-up's UI assigns them.

### 3.4 Timeline cards

`m.room.message` with `msgtype: "us.teambespin.chat.retro.card"`, content
carrying `sessionId`, `phase: "started" | "ended"`, a plaintext `body`
fallback ("Retro started — open Activities to join"), and for `ended` the
rendered summary text. Clients that know the msgtype render the rich card;
everyone else reads the body.

## 4. Testing

- Race: two clients start concurrently against one room — one session
  exists, the loser joins it, exactly one board record, no orphans.
- Projection retry: delete/suppress the start card, a second client
  re-posts it from state; crash-after-close simulated by ending without
  posting — another client publishes the summary from the frozen record,
  byte-derived from state alone.
- Freeze: after step 1, a connected second client's write is refused by
  the relay (grant re-grade observed); the summary reflects a write that
  landed inside the propagation window.
- Hub: purpose-tagged boards absent from Boards and from tile actions;
  Retros section absent until a session exists; live section renders only
  while live.
- Migration: a legacy single-slot session reads, closes, and freezes
  correctly under the new keying.

## 5. Follow-up (named, not specced here)

The room-level open-actions register: carry-forward into the next retro's
opening phase, completion lifecycle, and preload — consuming §3.3 records
unchanged.
