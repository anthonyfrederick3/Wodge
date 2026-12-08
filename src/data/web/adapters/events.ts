import { EventStatus, type MatrixEvent, type Room } from "matrix-js-sdk";
import type {
  EditStateDTO,
  EventDTO,
  MessageContentDTO,
  SendStatus,
} from "@chat/contracts/dtos/timeline";
import { RETRO_CARD_MSGTYPE } from "../../../board/ceremonies/matrix-events";
import { localpartOf } from "../../../lib/matrix-ids";
import { aggregateReactions, bundledAnnotations, type ReactionCache } from "./reactions";

/**
 * Map a `matrix-js-sdk` `MatrixEvent` into the contract-shaped `EventDTO`
 * the UI consumes. Returns `null` for events the timeline shouldn't render
 * (state events like `m.room.member`, `m.room.name`, etc.) so callers can
 * filter without inspecting the type.
 *
 * Status / txnId / failure are populated from the SDK's local-echo state
 * so the contract's reconciliation flow works: `sendMessage` returns a
 * `pending` DTO with a txnId, then the SDK fires `RoomEvent.Timeline`
 * (local echo) and `RoomEvent.LocalEchoUpdated` (server ack / failure)
 * which the bridge converts into `timeline.event` emissions carrying the
 * same txnId.
 *
 * Reactions are populated when a `ReactionCache` is supplied: bundled
 * `m.annotation` server counts merged with locally-known reaction events
 * (see `aggregateReactionsFor`). Callers that don't thread the cache get
 * `reactions: []`. Edits (`edit`) remain a placeholder until the edits chunk.
 * Undecryptable `m.room.encrypted` events are surfaced via the `encrypted`
 * MessageContentDTO variant (a "can't decrypt" placeholder) rather than dropped;
 * real decryption lands with crypto in M5.
 */
export function eventToDto(
  event: MatrixEvent,
  room: Room,
  reactions?: ReactionCache,
  myUserId?: string | null,
  baseUrl?: string,
): EventDTO | null {
  const id = event.getId();
  const sender = event.getSender();
  const roomId = event.getRoomId();
  // matrix-js-sdk's getters are typed as `| undefined` because partially-
  // constructed events exist in the wire; in practice anything reaching the
  // timeline has these set. Skip rather than fabricate.
  if (!id || !sender || !roomId) return null;

  // Render messages and undecryptable encrypted events (the latter as a graceful
  // "can't decrypt" placeholder). A redacted message keeps its `m.room.message`
  // type (only content is cleared), so this still surfaces deletions — but a
  // redacted *non-message* (e.g. a withdrawn m.reaction) must not become a
  // "deleted" bubble. A successfully-decrypted event reports its clear type
  // (`m.room.message`), so only events we *couldn't* decrypt are "m.room.encrypted".
  const type = event.getType();
  // A membership change (m.room.member) renders as an inline SYSTEM notice — so participants can
  // see who enters/leaves while sensitive material is discussed (parity with native). Profile-only
  // changes + noise return null (skipped).
  if (type === "m.room.member") {
    const membership = membershipContent(event);
    if (membership === null) return null;
    return {
      id,
      roomId,
      senderId: sender,
      senderDisplayName: extractSenderDisplayName(sender, room),
      ts: event.getTs(),
      content: membership,
      reactions: [],
      status: "sent",
    };
  }
  if (type !== "m.room.message" && type !== "m.room.encrypted") return null;
  // An m.replace edit event updates its target's content (which the SDK
  // aggregates onto the original); it must not render as its own bubble.
  if (event.getRelation()?.rel_type === "m.replace") return null;

  const content = extractContent(event);
  const status = mapEventStatus(event);
  const txnId = event.getTxnId();
  const failure = status === "failed" ? readFailure(event) : undefined;
  const edit = readEdit(event);

  // Normalize pending ids to `local:${txnId}`. matrix-js-sdk creates
  // local echo ids as `~${roomId}:${txnId}` internally, but the contract
  // (packages/contracts/src/dtos/timeline.ts:81 — "a `local:` prefix while
  // pending") and the InMemoryDataLayer's sendMessage both produce
  // `local:${txnId}`. Without this normalization, web timeline events
  // and the optimistic DTO returned by WebDataLayer.sendMessage carry
  // different ids for the same logical event, which breaks any
  // consumer keying on event.id for reconciliation.
  //
  // Once the SDK's LocalEchoUpdated fires the SENT transition, status
  // becomes "sent" and the canonical id flows through unchanged.
  const dtoId = status === "pending" && txnId !== undefined ? `local:${txnId}` : id;
  const senderAvatarUrl =
    baseUrl !== undefined ? extractSenderAvatarUrl(sender, room, baseUrl) : undefined;
  // Raw mxc for IL-4-clean blob display — independent of baseUrl (read straight
  // from the sender's membership state, not resolved to an HTTP URL).
  const senderAvatarMxc = room.getMember(sender)?.getMxcAvatarUrl() ?? undefined;

  return {
    id: dtoId,
    roomId,
    senderId: sender,
    senderDisplayName: extractSenderDisplayName(sender, room),
    ...(senderAvatarUrl !== undefined ? { senderAvatarUrl } : {}),
    ...(senderAvatarMxc !== undefined ? { senderAvatarMxc } : {}),
    ts: event.getTs(),
    content,
    reactions: aggregateReactionsFor(event, id, reactions, myUserId),
    status,
    ...(txnId !== undefined ? { txnId } : {}),
    ...(failure !== undefined ? { failure } : {}),
    ...(edit !== undefined ? { edit } : {}),
  };
}

/**
 * Compute the membership content for an `m.room.member` event, or `null` for a profile-only change
 * (display name / avatar with no membership transition) or noise. Mirrors the transitions
 * matrix-sdk-ui derives natively so both layers show the same system notices.
 */
function membershipContent(
  event: MatrixEvent,
): Extract<MessageContentDTO, { kind: "membership" }> | null {
  const content = event.getContent();
  const prev = event.getPrevContent();
  const membership = content.membership;
  const prevMembership = prev.membership;
  const sender = event.getSender();
  const target = event.getStateKey(); // the member whose state changed
  if (target === undefined || target === "") return null;
  const displayName =
    typeof content.displayname === "string" && content.displayname !== ""
      ? content.displayname
      : target;

  let change: Extract<MessageContentDTO, { kind: "membership" }>["change"] | null = null;
  if (membership === "join") {
    if (prevMembership === "join") return null; // profile change, not a join
    change = "joined";
  } else if (membership === "invite") {
    change = "invited";
  } else if (membership === "ban") {
    change = "banned";
  } else if (membership === "leave") {
    if (prevMembership === "ban") change = "unbanned";
    else if (prevMembership === "invite") change = "declined";
    else if (target !== sender) change = "kicked";
    else change = "left";
  }
  if (change === null) return null;
  return { kind: "membership", change, userId: target, displayName };
}

/** The sender's avatar as an HTTP URL (mxc resolved), or undefined. */
function extractSenderAvatarUrl(senderId: string, room: Room, baseUrl: string): string | undefined {
  const member = room.getMember(senderId);
  return member?.getAvatarUrl(baseUrl, 96, 96, "crop", false, false) ?? undefined;
}

/**
 * Edit metadata for an event the SDK has aggregated a replacement onto.
 * `getContent()` already returns the edited content; this surfaces the
 * "(edited)" marker's timestamp and keeps the pre-edit content available for a
 * future "view original" affordance.
 */
function readEdit(event: MatrixEvent): EditStateDTO | undefined {
  const replacing = event.replacingEvent();
  if (!replacing) return undefined;
  const editedAt = event.replacingEventDate()?.getTime() ?? replacing.getTs();
  return { editedAt, original: rawToMessageContent(event.getOriginalContent()) };
}

/**
 * Merge the event's bundled `m.annotation` counts with the hydrated-relation
 * cache for this target. Returns `[]` when no cache is supplied (callers that
 * don't yet thread the cache get today's behavior).
 */
function aggregateReactionsFor(
  event: MatrixEvent,
  id: string,
  reactions: ReactionCache | undefined,
  myUserId: string | null | undefined,
): EventDTO["reactions"] {
  if (!reactions) return [];
  const entry = reactions.entry(id);
  return aggregateReactions(
    bundledAnnotations(event),
    entry.reactions,
    entry.coveredKeys,
    myUserId ?? null,
  );
}

/**
 * Translate matrix-js-sdk's EventStatus into the contract's SendStatus.
 *
 *   null / SENT          → "sent"    (received from /sync, or ack'd echo)
 *   SENDING / ENCRYPTING
 *     / QUEUED           → "pending" (locally-originated, in flight)
 *   NOT_SENT / CANCELLED → "failed"
 *
 * Any future EventStatus member falls back to "sent" so the timeline still
 * renders; the right place to add a mapping is here, not at the consumer.
 */
function mapEventStatus(event: MatrixEvent): SendStatus {
  const status = event.status;
  if (status === null) return "sent";
  switch (status) {
    case EventStatus.SENT:
      return "sent";
    case EventStatus.SENDING:
    case EventStatus.ENCRYPTING:
    case EventStatus.QUEUED:
      return "pending";
    case EventStatus.NOT_SENT:
    case EventStatus.CANCELLED:
      return "failed";
  }
}

/**
 * Read the failure reason from a NOT_SENT/CANCELLED local echo. The SDK
 * attaches the underlying MatrixError to `event.error`; if it's absent
 * we fall back to a generic reason so the field always populates when
 * `status === "failed"`.
 */
function readFailure(event: MatrixEvent): { reason: string } {
  // MatrixEvent.error is the typed MatrixError (same field sdk-event-bridge reads
  // for httpStatus) — no cast needed.
  return { reason: event.error?.message ?? "Send failed" };
}

/**
 * Map a Matrix event's content to the discriminated `MessageContentDTO`
 * union. Handles the MVP scope (text + redacted) and falls back to the
 * `unknown` variant so unsupported msgtypes still render with a placeholder
 * rather than disappearing.
 */
function extractContent(event: MatrixEvent): MessageContentDTO {
  if (event.isRedacted()) {
    const reason = readRedactionReason(event);
    return reason === undefined ? { kind: "redacted" } : { kind: "redacted", reason };
  }
  // Still an m.room.encrypted event → we couldn't decrypt it (no crypto, or no
  // keys). Surface a placeholder rather than its opaque ciphertext content.
  if (event.getType() === "m.room.encrypted") return { kind: "encrypted" };
  return rawToMessageContent(event.getContent());
}

/**
 * Map a raw `m.room.message` content object to the `MessageContentDTO` union.
 * Shared by `extractContent` (current content) and `readEdit` (pre-edit
 * original content, via `getOriginalContent()`).
 */
function rawToMessageContent(raw: { msgtype?: string; body?: string }): MessageContentDTO {
  if (raw.msgtype === "m.text") {
    // Plain body only — we deliberately do NOT read `formatted_body` (untrusted
    // inbound HTML) into the DTO; nothing renders HTML and there's no sanitizer.
    // See MessageContentDTO's note.
    const plain = typeof raw.body === "string" ? raw.body : "";
    return { kind: "text", plain };
  }

  // A DECRYPTION FAILURE: matrix-js-sdk replaces an event it couldn't decrypt with a message whose
  // msgtype is "m.bad.encrypted" (distinct from a still-m.room.encrypted event, which extractContent
  // catches by type). Surface the graceful "can't be shown (no keys)" placeholder, not a confusing
  // "unsupported message type: m.bad.encrypted".
  if (raw.msgtype === "m.bad.encrypted") return { kind: "encrypted" };

  // A retro timeline card (room-activities design §3.4). The msgtype exists so
  // a future rich card can render; the BODY is the fallback every client must
  // show meanwhile — this one included. Falling through to `unknown` would
  // announce each meeting as "[unsupported message type]" in its own room.
  if (raw.msgtype === RETRO_CARD_MSGTYPE) {
    return { kind: "text", plain: typeof raw.body === "string" ? raw.body : "" };
  }

  // Image, file, sticker, video, audio, location, notice, emote — not yet handled. Surface them so
  // the UI can show "[unsupported message type]" rather than gapping the timeline.
  return { kind: "unknown", raw: typeof raw.msgtype === "string" ? raw.msgtype : "(none)" };
}

/**
 * The replacement content carried by an `m.replace` edit event, mapped to the
 * `MessageContentDTO` union. Reads `m.new_content` (the real new content),
 * falling back to the event's own content if absent.
 */
export function newContentFromEdit(event: MatrixEvent): MessageContentDTO {
  const raw = event.getContent<{
    "m.new_content"?: { msgtype?: string; body?: string };
    msgtype?: string;
    body?: string;
  }>();
  return rawToMessageContent(raw["m.new_content"] ?? raw);
}

function readRedactionReason(event: MatrixEvent): string | undefined {
  // matrix-js-sdk attaches the redaction event to `event.replacedBy()` once
  // the redacting event arrives. Pull the reason from there if present.
  const unsigned = event.getUnsigned() as { redacted_because?: { content?: { reason?: unknown } } };
  const reason = unsigned.redacted_because?.content?.reason;
  return typeof reason === "string" ? reason : undefined;
}

function extractSenderDisplayName(senderId: string, room: Room): string {
  const member = room.getMember(senderId);
  if (member?.name) return member.name;
  if (member?.rawDisplayName) return member.rawDisplayName;
  // Fall back to the localpart (everything between `@` and `:`); if even that
  // can't be parsed (malformed sender), return the raw id.
  const localpart = localpartOf(senderId);
  return localpart.length > 0 ? localpart : senderId;
}
