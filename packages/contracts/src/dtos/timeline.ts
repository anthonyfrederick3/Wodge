/**
 * Tagged-union over the variants of rendered message content. The UI
 * pattern-matches on `kind`; TypeScript's exhaustiveness checks catch missing
 * branches.
 *
 * `redacted` and `unknown` are deliberate sentinel variants for content the
 * data layer cannot or should not render. Rendering them as message bubbles
 * (with appropriate placeholder text) is correct; throwing on them is not.
 */
export type MessageContentDTO =
  // Plain text only. A formatted (HTML) body is deliberately NOT carried: the app
  // renders `plain` as React text nodes, never HTML, and there is no sanitizer in
  // the tree — so parsing inbound `formatted_body` here would be a latent stored-XSS
  // sink for nothing. Reintroduce an `html` field only together with a sanitizer +
  // a tightened `script-src` (audit 2026-07-02, Low).
  | { kind: "text"; plain: string }
  | {
      kind: "image";
      url: string;
      mime: string;
      width: number;
      height: number;
      blurhash?: string;
      caption?: string;
    }
  | { kind: "file"; url: string; name: string; size: number; mime: string }
  | { kind: "redacted"; reason?: string }
  /**
   * An `m.room.encrypted` event the client couldn't decrypt — no crypto enabled
   * yet, or the keys aren't available (parallels search's `encryptedNoKeys`).
   * The UI shows a "🔒 can't decrypt" placeholder instead of dropping it.
   */
  | { kind: "encrypted" }
  /**
   * A membership change (`m.room.member`) rendered as an inline SYSTEM notice —
   * "Alice joined", "Bob left", "Carol was removed". Surfaced in the timeline (not
   * dropped) so participants can SEE who enters/leaves a room while sensitive
   * material is discussed — a security-awareness requirement, not chat chrome.
   * `userId`/`displayName` are the person whose membership changed (the target);
   * the event's `senderId` is who performed it (for kicks/bans/invites).
   */
  | {
      kind: "membership";
      change: "joined" | "left" | "invited" | "kicked" | "banned" | "unbanned" | "declined";
      userId: string;
      displayName: string;
    }
  | { kind: "unknown"; raw: string };

/**
 * Tagged-union over the variants the composer can send.
 *
 * MVP scope: text only. Composer attachments (images, files) are deferred per
 * the spec — incoming attachments still render (see the `image` and `file`
 * variants of `MessageContentDTO`), but the composer in MVP does not produce
 * them. When attachments land post-MVP, the right design is a two-step flow
 * (upload via a dedicated data-layer method that returns an `mxc://` URL, then
 * send a `MessageContentDTO`-shaped variant referencing that URL) so the
 * contract crosses the Tauri IPC boundary as plain JSON.
 */
export interface SendContentDTO {
  kind: "text";
  plain: string;
}

/**
 * A single emoji reaction aggregated across users in a room.
 */
export interface ReactionDTO {
  emoji: string;
  /** Total users who reacted with this emoji. */
  count: number;
  /** User ids who reacted. Capped at a reasonable size by the data layer. */
  userIds: string[];
  reactedByMe: boolean;
}

/**
 * Edit metadata attached to an event whose current content is an edit of an
 * earlier message. The UI shows an "edited" indicator and, on hover, the edit
 * timestamp.
 */
export interface EditStateDTO {
  editedAt: number;
  /** Original content, useful for "see original" affordances. */
  original?: MessageContentDTO;
}

/**
 * Delivery status of an outbound event. Inbound events from sync always carry
 * `"sent"`.
 *
 * - `pending` — local echo; not yet acknowledged by the homeserver
 * - `sent`    — homeserver acknowledged; canonical event id present
 * - `failed`  — send failed; `failure` populated; user can retry
 */
export type SendStatus = "pending" | "sent" | "failed";

/**
 * A single timeline event as the UI consumes it. `txnId` is required for
 * pending local echoes so the central event router can reconcile the
 * canonical event by `txnId` rather than appending a duplicate.
 */
/**
 * Authenticity verdict for a decrypted event (E2EE, M5 follow-up): rendered as
 * a small warning "shield" on the message. ABSENT means nothing to warn about —
 * the event is authentic, or it isn't encrypted at all. `red` is a serious
 * problem, `grey` a caveat (mirroring the SDK's shield colours); `code` is a
 * stable reason the UI maps to copy.
 */
export interface EventShieldDTO {
  colour: "red" | "grey";
  code:
    | "unverified_identity"
    | "unsigned_device"
    | "unknown_device"
    | "authenticity_not_guaranteed"
    | "verification_violation"
    | "mismatched_sender"
    // A cleartext message in an encrypted room, sent AFTER encryption was
    // enabled — it should have been encrypted, so its authenticity can't be
    // trusted (a homeserver could inject spoofed plaintext).
    | "sent_in_clear"
    | "unknown";
}

export interface EventDTO {
  /** Canonical event id once `status` is `"sent"`; a `local:` prefix while pending. */
  id: string;
  roomId: string;
  senderId: string;
  senderDisplayName: string;
  /** HTTP URL for the sender's avatar, or absent (the UI falls back to initials). */
  senderAvatarUrl?: string;
  /**
   * Raw `mxc://` avatar URI for the sender, for IL-4-clean blob display (fetch →
   * object URL, no browser disk cache). Prefer this over `senderAvatarUrl`.
   */
  senderAvatarMxc?: string;
  ts: number;
  content: MessageContentDTO;
  reactions: ReactionDTO[];
  edit?: EditStateDTO;
  status: SendStatus;
  /** Present on pending and on locally-originated `"sent"` echoes. */
  txnId?: string;
  /** Populated when `status === "failed"`. */
  failure?: { reason: string };
  /** Authenticity warning for a decrypted event; absent = nothing to warn about. */
  shield?: EventShieldDTO;
}

/**
 * A page of timeline events for a single room, anchored by cursors.
 *
 * `prevCursor` points further into the past; `nextCursor` points toward the
 * present. `null` means the data layer believes no further pagination is
 * available in that direction.
 */
export interface TimelineDTO {
  roomId: string;
  events: EventDTO[];
  prevCursor: string | null;
  nextCursor: string | null;
}
