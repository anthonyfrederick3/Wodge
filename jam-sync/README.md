# chat-jam-sync

The board sync relay: it reconciles Excalidraw documents between connected
clients and persists them.

Out of the workspace, like `acl-bridge` and `board-identity`, because it is a
service rather than a part of the app bundle. It gates itself — `npm run
test:standalone` at the repo root runs its typecheck and tests, and root ESLint
ignores this directory.

## Why tickets

A client authorises a socket with a **ticket**, not with its Matrix access token.
The token can read every room its owner is in; a relay whose job is merging
drawings has no business holding one for as long as a tab stays open. A ticket is
minted for one board, expires in seconds, and is refused after one use.

Tickets are signed with a key generated at startup, so a restart invalidates
every outstanding one. That is deliberate: spent-ticket tracking is in memory, and
a rollout would otherwise un-spend every ticket still inside its validity window.

## The service account

The relay signs into Matrix as an ordinary bot account — not an application
service, because an AS registration is a homeserver configuration change and a
restart, which an accredited deployment treats as change control rather than a
deploy. A deployment creates the account before enabling boards anywhere, and
configures the SAME user id on both sides:

- here, as the credential the relay holds (`CHAT_JAM_SERVICE_*`, Task 9), and
- in Chat, as `boardServiceUserId`, so enabling boards in a room invites it.

The invite is best-effort: a failed one never blocks enabling boards. The relay
runs no /sync loop to notice invites landing — instead it accepts a pending
invite at the moment it discovers it needs the room: the first ticket minted for
a board there, or the lifecycle sweep finding the room unreadable, whichever
comes first. An invite that lands while the relay is down heals the same way.

What remains is a room with NO invite to accept — never invited, the invite
revoked, or the service kicked. The relay lists that room as inaccessible on its
health endpoint, concludes nothing about its boards (a room it cannot read is
never evidence a board was deleted), and retries on every sweep. It is fixed
from Chat's board list, which offers a "Re-invite board service" action for
exactly the rooms that are enabled while the service is not a member; opening a
board there answers 503 (retryable, not a denial) until the re-invite lands.

## Deletion and retention

Deletion is **observed, never pushed**. Every sweep (15 minutes by default,
`sweepIntervalMs`), the relay asks the homeserver as the service account, for
each board it stores, whether that board's state event still exists and what
lifecycle it declares. A board that is gone, or whose lifecycle says `deleted`,
gets `deleted_at` stamped — once; repeated observations keep the first stamp, so
the window cannot slide. Chat pushes nothing: a browser cannot hold a credential
trusted to destroy other people's work, and a user-scoped denial is never
evidence — the ACL bridge makes 403 and 404 deliberately indistinguishable, so
"you cannot see it" and "it is gone" arrive as the same answer. The one push
path is the explicit, service-level `markDeleted`.

A room the service **cannot** read yields no conclusion at all: nothing is
stamped, the board is retried on every sweep, and the room is named in
`inaccessibleRooms` (above). `archived` stamps nothing either — archive is the
reversible transition, and the scene stays.

Deleted data is **retained for 30 days** (`DEFAULT_RETENTION_MS`; configure with
`retentionMs`) before `sweepRetention` purges it. Deletion is not always
intended, and the window is the only thing standing between a misclick — or a
compromised manager account — and unrecoverable loss. Within the window,
restoring the board in Matrix is a full undo: the next sweep sees it exists
again and clears the stamp. The purge itself empties the row and keeps it as a
tombstone (so writes in flight during the deletion still lose); the tombstone is
dropped one further window after the purge, when nothing can still be racing it.

Every purge and tombstone drop goes to the audit sink — by default a structured
stdout line (`{"audit":"jam-lifecycle",...}`) carrying the board, its room, the
stamp that started the window and the time of destruction, for the deployment's
log collector to ship.

> **Per-element Matrix redaction is not supported for jam scenes.** A redaction
> removes a Matrix event; a scene is rows in Postgres, and nothing in the Matrix
> model reaches them. Board deletion purges the whole scene, subject to the
> retention window. **Jam does not claim IL-4 readiness** until the retention
> policy and its audit behaviour are approved by the security officer.
