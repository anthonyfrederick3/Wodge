import { describe, it, expect } from "vitest";
import { EventStatus, type MatrixEvent, type Room, type RoomMember } from "matrix-js-sdk";
import { eventToDto } from "./events";
import { ReactionCache } from "./reactions";

interface StubEventOpts {
  id?: string | undefined;
  sender?: string | undefined;
  roomId?: string | undefined;
  type?: string;
  ts?: number;
  isRedacted?: boolean;
  content?: Record<string, unknown>;
  unsigned?: Record<string, unknown>;
  status?: EventStatus | null;
  txnId?: string | undefined;
  error?: { message?: unknown } | undefined;
  /** Bundled `m.annotation` reaction counts surfaced via getServerAggregatedRelation. */
  aggregatedReactions?: { key: string; count: number }[];
  /** `m.relates_to` returned by getRelation() (e.g. an m.replace edit event). */
  relation?: { rel_type: string; event_id?: string } | null;
  /** State key (for m.room.member, the target user id). */
  stateKey?: string;
  /** Previous content (for m.room.member, the prior membership). */
  prevContent?: Record<string, unknown>;
  /** When set, the event is an edited original: replacingEvent()/Date() + original content. */
  editedAt?: number;
  originalContent?: Record<string, unknown>;
}

function stubEvent(opts: StubEventOpts = {}): MatrixEvent {
  // Use `in` to distinguish "not set" from "explicitly undefined" — the
  // tests for missing-id / missing-sender / missing-roomId need the getter
  // to actually return undefined, not the default value.
  const stub = {
    getId: () => ("id" in opts ? opts.id : "$evt:server"),
    getSender: () => ("sender" in opts ? opts.sender : "@alice:server"),
    getRoomId: () => ("roomId" in opts ? opts.roomId : "!r:server"),
    getType: () => opts.type ?? "m.room.message",
    getTs: () => opts.ts ?? 1_000_000,
    isRedacted: () => opts.isRedacted ?? false,
    getContent: () => opts.content ?? {},
    getUnsigned: () => opts.unsigned ?? {},
    getTxnId: () => ("txnId" in opts ? opts.txnId : undefined),
    status: "status" in opts ? opts.status : null,
    error: opts.error,
    getServerAggregatedRelation: (relType: string) =>
      relType === "m.annotation" && opts.aggregatedReactions
        ? { chunk: opts.aggregatedReactions.map((a) => ({ type: "m.reaction", ...a })) }
        : undefined,
    getRelation: () => opts.relation ?? null,
    getStateKey: () => opts.stateKey,
    getPrevContent: () => opts.prevContent ?? {},
    getOriginalContent: () => opts.originalContent ?? opts.content ?? {},
    replacingEvent: () => (opts.editedAt !== undefined ? { getTs: () => opts.editedAt } : null),
    replacingEventDate: () => (opts.editedAt !== undefined ? new Date(opts.editedAt) : undefined),
  };
  return stub as unknown as MatrixEvent;
}

interface StubRoomOpts {
  /** Map of senderId → display name returned by getMember(senderId)?.name. */
  members?: Record<string, string>;
  /** Map of senderId → rawDisplayName fallback (used when `name` is missing). */
  rawDisplayNames?: Record<string, string>;
  /** Map of senderId → resolved avatar URL returned by getAvatarUrl. */
  avatars?: Record<string, string>;
  /** Map of senderId → raw mxc avatar returned by getMxcAvatarUrl. */
  avatarMxcs?: Record<string, string>;
}

function stubRoom(opts: StubRoomOpts = {}): Room {
  return {
    getMember: (senderId: string): RoomMember | null => {
      const name = opts.members?.[senderId];
      const raw = opts.rawDisplayNames?.[senderId];
      const avatar = opts.avatars?.[senderId];
      const mxc = opts.avatarMxcs?.[senderId];
      if (name === undefined && raw === undefined && avatar === undefined && mxc === undefined)
        return null;
      return {
        ...(name !== undefined ? { name } : {}),
        ...(raw !== undefined ? { rawDisplayName: raw } : {}),
        getAvatarUrl: () => avatar ?? null,
        getMxcAvatarUrl: () => mxc,
      } as unknown as RoomMember;
    },
  } as unknown as Room;
}

describe("eventToDto", () => {
  it("resolves the sender's avatar to senderAvatarUrl when a baseUrl is given", () => {
    const event = stubEvent({ sender: "@bob:hs", content: { msgtype: "m.text", body: "hi" } });
    const room = stubRoom({ avatars: { "@bob:hs": "https://hs/_matrix/media/bob.png" } });
    expect(eventToDto(event, room, undefined, null, "https://hs")?.senderAvatarUrl).toBe(
      "https://hs/_matrix/media/bob.png",
    );
  });

  it("omits senderAvatarUrl when no baseUrl is provided", () => {
    const event = stubEvent({ sender: "@bob:hs", content: { msgtype: "m.text", body: "hi" } });
    const room = stubRoom({ avatars: { "@bob:hs": "https://hs/bob.png" } });
    expect(eventToDto(event, room)?.senderAvatarUrl).toBeUndefined();
  });

  it("omits senderAvatarUrl when the sender has no avatar", () => {
    const event = stubEvent({ sender: "@bob:hs", content: { msgtype: "m.text", body: "hi" } });
    const room = stubRoom({ members: { "@bob:hs": "Bob" } }); // member present, no avatar
    expect(eventToDto(event, room, undefined, null, "https://hs")?.senderAvatarUrl).toBeUndefined();
  });

  it("surfaces an undecryptable encrypted event as kind 'encrypted' (not dropped)", () => {
    const event = stubEvent({
      type: "m.room.encrypted",
      content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "opaque" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto).not.toBeNull();
    expect(dto?.content).toEqual({ kind: "encrypted" });
  });

  it("surfaces a decryption FAILURE (m.bad.encrypted msgtype) as 'encrypted', not 'unknown'", () => {
    // matrix-js-sdk rewrites an event it couldn't decrypt into a message with this msgtype; it must
    // read as the graceful "can't be shown (no keys)" placeholder, not "unsupported message type".
    const event = stubEvent({
      type: "m.room.message",
      content: { msgtype: "m.bad.encrypted", body: "** Unable to decrypt **" },
    });
    expect(eventToDto(event, stubRoom())?.content).toEqual({ kind: "encrypted" });
  });

  it("reads the sender's raw mxc avatar (for blob display, independent of baseUrl)", () => {
    const event = stubEvent({ sender: "@bob:hs", content: { msgtype: "m.text", body: "hi" } });
    const room = stubRoom({ avatarMxcs: { "@bob:hs": "mxc://hs/bob" } });
    // No baseUrl passed — the mxc is still surfaced.
    expect(eventToDto(event, room)?.senderAvatarMxc).toBe("mxc://hs/bob");
  });

  it("omits senderAvatarMxc when the sender has no avatar", () => {
    const event = stubEvent({ sender: "@bob:hs", content: { msgtype: "m.text", body: "hi" } });
    const room = stubRoom({ members: { "@bob:hs": "Bob" } });
    expect(eventToDto(event, room)?.senderAvatarMxc).toBeUndefined();
  });

  it("converts a plain m.text message into a text-content EventDTO", () => {
    const event = stubEvent({
      content: { msgtype: "m.text", body: "hello world" },
    });
    const dto = eventToDto(event, stubRoom());

    expect(dto).not.toBeNull();
    expect(dto?.content).toEqual({ kind: "text", plain: "hello world" });
    expect(dto?.status).toBe("sent");
    expect(dto?.reactions).toEqual([]);
    expect(dto?.edit).toBeUndefined();
  });

  it("ignores inbound formatted_body — no untrusted HTML enters the DTO (plain only)", () => {
    // Deliberate: nothing renders HTML and there's no sanitizer, so parsing
    // org.matrix.custom.html formatted_body would be a latent stored-XSS sink.
    // The DTO carries the plain body only. See MessageContentDTO's note.
    const event = stubEvent({
      content: {
        msgtype: "m.text",
        body: "hi",
        format: "org.matrix.custom.html",
        formatted_body: "<b>hi</b>",
      },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({ kind: "text", plain: "hi" });
  });

  it("handles a non-string body defensively (empty plain)", () => {
    const event = stubEvent({ content: { msgtype: "m.text", body: 42 } });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({ kind: "text", plain: "" });
  });

  it("emits the unknown content variant for unsupported msgtypes (m.image etc.)", () => {
    const event = stubEvent({
      content: { msgtype: "m.image", body: "pic.png", url: "mxc://server/abc" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({ kind: "unknown", raw: "m.image" });
  });

  it("emits unknown with raw '(none)' when msgtype is missing", () => {
    const event = stubEvent({ content: { body: "no msgtype" } });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({ kind: "unknown", raw: "(none)" });
  });

  it("renders a retro card's BODY as text — the §3.4 fallback, in this client too", () => {
    // The card msgtype exists for a future rich rendering; meanwhile the body
    // is the announcement, and "[unsupported message type]" in the meeting's
    // own room would be the adapter forgetting its own wire format.
    const event = stubEvent({
      content: {
        msgtype: "us.teambespin.chat.retro.card",
        body: "Retro started — open Activities to join",
        sessionId: "s1",
        phase: "started",
      },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({
      kind: "text",
      plain: "Retro started — open Activities to join",
    });
  });

  it("emits the redacted content variant when the event is redacted, even without a reason", () => {
    const event = stubEvent({ isRedacted: true, content: {} });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({ kind: "redacted" });
  });

  it("includes the redaction reason from unsigned.redacted_because.content.reason", () => {
    const event = stubEvent({
      isRedacted: true,
      content: {},
      unsigned: {
        redacted_because: { content: { reason: "spam" } },
      },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({ kind: "redacted", reason: "spam" });
  });

  it("ignores non-string redaction reasons (defensive)", () => {
    const event = stubEvent({
      isRedacted: true,
      content: {},
      unsigned: { redacted_because: { content: { reason: { junk: true } } } },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({ kind: "redacted" });
  });

  it("returns null for non-message, non-membership state events (drops them from the timeline)", () => {
    const event = stubEvent({ type: "m.room.name", content: { name: "New name" } });
    expect(eventToDto(event, stubRoom())).toBeNull();
  });

  it("maps an m.room.member JOIN to a membership system notice", () => {
    const event = stubEvent({
      type: "m.room.member",
      sender: "@bob:server",
      stateKey: "@bob:server",
      content: { membership: "join", displayname: "Bob" },
    });
    expect(eventToDto(event, stubRoom())?.content).toEqual({
      kind: "membership",
      change: "joined",
      userId: "@bob:server",
      displayName: "Bob",
    });
  });

  it("maps a leave by a DIFFERENT user (state key != sender) to a 'kicked' notice", () => {
    const event = stubEvent({
      type: "m.room.member",
      sender: "@admin:server",
      stateKey: "@carol:server",
      content: { membership: "leave", displayname: "Carol" },
      prevContent: { membership: "join" },
    });
    expect(eventToDto(event, stubRoom())?.content).toMatchObject({
      kind: "membership",
      change: "kicked",
      userId: "@carol:server",
    });
  });

  it("returns null for a profile-only change (join → join, no membership transition)", () => {
    const event = stubEvent({
      type: "m.room.member",
      sender: "@bob:server",
      stateKey: "@bob:server",
      content: { membership: "join", displayname: "Bobby" },
      prevContent: { membership: "join", displayname: "Bob" },
    });
    expect(eventToDto(event, stubRoom())).toBeNull();
  });

  it("returns null for a redacted non-message event (e.g. a withdrawn reaction)", () => {
    // Un-reacting redacts the m.reaction; it must NOT surface as a deleted-message
    // bubble in the timeline.
    const event = stubEvent({ type: "m.reaction", isRedacted: true });
    expect(eventToDto(event, stubRoom())).toBeNull();
  });

  it("returns null when the event is missing an id (skips partial events)", () => {
    const event = stubEvent({ id: undefined });
    expect(eventToDto(event, stubRoom())).toBeNull();
  });

  it("returns null when the event is missing a sender", () => {
    const event = stubEvent({ sender: undefined });
    expect(eventToDto(event, stubRoom())).toBeNull();
  });

  it("returns null when the event is missing a roomId", () => {
    const event = stubEvent({ roomId: undefined });
    expect(eventToDto(event, stubRoom())).toBeNull();
  });

  it("uses the room member's name for senderDisplayName when available", () => {
    const event = stubEvent({
      sender: "@bob:server",
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom({ members: { "@bob:server": "Bob" } }));
    expect(dto?.senderDisplayName).toBe("Bob");
  });

  it("falls back to rawDisplayName when name is missing", () => {
    const event = stubEvent({
      sender: "@carol:server",
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom({ rawDisplayNames: { "@carol:server": "Carol_raw" } }));
    expect(dto?.senderDisplayName).toBe("Carol_raw");
  });

  it("falls back to the senderId localpart when no member is known", () => {
    const event = stubEvent({
      sender: "@dave:server",
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.senderDisplayName).toBe("dave");
  });

  it("falls back to the raw senderId when the localpart can't be parsed", () => {
    const event = stubEvent({
      sender: "weirdsender",
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    // No ':' and no '@' — localpart parsing yields "weirdsender" itself.
    expect(dto?.senderDisplayName).toBe("weirdsender");
  });

  it("populates id / roomId / ts from the SDK getters", () => {
    const event = stubEvent({
      id: "$abc:s",
      roomId: "!room:s",
      ts: 42_000,
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.id).toBe("$abc:s");
    expect(dto?.roomId).toBe("!room:s");
    expect(dto?.ts).toBe(42_000);
  });

  // ─── Status / txnId / failure (optimistic-send contract) ────────────

  it("maps null event.status to SendStatus 'sent' (received from /sync)", () => {
    const event = stubEvent({ status: null, content: { msgtype: "m.text", body: "hi" } });
    expect(eventToDto(event, stubRoom())?.status).toBe("sent");
  });

  it("maps EventStatus.SENT to 'sent'", () => {
    const event = stubEvent({
      status: EventStatus.SENT,
      content: { msgtype: "m.text", body: "hi" },
    });
    expect(eventToDto(event, stubRoom())?.status).toBe("sent");
  });

  it("maps EventStatus.SENDING / ENCRYPTING / QUEUED to 'pending'", () => {
    for (const s of [EventStatus.SENDING, EventStatus.ENCRYPTING, EventStatus.QUEUED]) {
      const event = stubEvent({ status: s, content: { msgtype: "m.text", body: "hi" } });
      expect(eventToDto(event, stubRoom())?.status).toBe("pending");
    }
  });

  it("maps EventStatus.NOT_SENT / CANCELLED to 'failed'", () => {
    for (const s of [EventStatus.NOT_SENT, EventStatus.CANCELLED]) {
      const event = stubEvent({ status: s, content: { msgtype: "m.text", body: "hi" } });
      expect(eventToDto(event, stubRoom())?.status).toBe("failed");
    }
  });

  it("carries txnId when the SDK's getTxnId returns a string", () => {
    const event = stubEvent({
      txnId: "chat-abc-123",
      status: EventStatus.SENDING,
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.txnId).toBe("chat-abc-123");
  });

  it("omits txnId when the SDK reports none (received event)", () => {
    const event = stubEvent({ content: { msgtype: "m.text", body: "hi" } });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.txnId).toBeUndefined();
    expect(dto && "txnId" in dto).toBe(false);
  });

  it("populates failure.reason from event.error.message on NOT_SENT", () => {
    const event = stubEvent({
      status: EventStatus.NOT_SENT,
      error: { message: "M_FORBIDDEN: not allowed" },
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.status).toBe("failed");
    expect(dto?.failure).toEqual({ reason: "M_FORBIDDEN: not allowed" });
  });

  it("falls back to a generic failure reason when event.error is absent", () => {
    const event = stubEvent({
      status: EventStatus.CANCELLED,
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.failure).toEqual({ reason: "Send failed" });
  });

  it("omits failure when status is not 'failed'", () => {
    const event = stubEvent({
      status: EventStatus.SENT,
      error: { message: "ignored" },
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.failure).toBeUndefined();
    expect(dto && "failure" in dto).toBe(false);
  });

  // ─── Id normalization (pending echoes carry `local:` prefix) ───────

  it("normalizes a pending echo's id to `local:${txnId}` (overriding the SDK's ~roomId:txnId shape)", () => {
    // matrix-js-sdk creates local echo ids as `~${roomId}:${txnId}`. The
    // contract (packages/contracts/src/dtos/timeline.ts:81) says pending events
    // carry a `local:` prefix; the InMemoryDataLayer's sendMessage
    // returns `local:${txnId}`. eventToDto must converge the two so the
    // optimistic DTO from WebDataLayer.sendMessage and the
    // timeline.event emitted by the bridge for the same echo share an
    // id (otherwise reconciliation in the cache layer can't dedupe).
    const event = stubEvent({
      id: "~!room:server:txn-abc", // SDK's internal local-echo id shape
      status: EventStatus.SENDING,
      txnId: "txn-abc",
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.id).toBe("local:txn-abc");
    expect(dto?.status).toBe("pending");
  });

  it("does not normalize a pending event with no txnId (falls back to the SDK id)", () => {
    // Defensive: a pending event with no txnId can't be reconciled
    // anyway; preserve whatever id the SDK gave us so downstream
    // consumers at least have something stable.
    const event = stubEvent({
      id: "~weird:without:txnid",
      status: EventStatus.SENDING,
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.id).toBe("~weird:without:txnid");
  });

  it("preserves the canonical id on a SENT event even when the SDK still carries a txnId", () => {
    // After server ack the SDK keeps the txnId on the echo (for the
    // consumer's reconciliation) but the id is now the canonical
    // homeserver id. status="sent" should pass that id through; only
    // status="pending" rewrites.
    const event = stubEvent({
      id: "$canonical:server",
      status: EventStatus.SENT,
      txnId: "txn-abc",
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.id).toBe("$canonical:server");
    expect(dto?.txnId).toBe("txn-abc");
  });

  it("preserves the id on a FAILED event even when it carries a txnId", () => {
    // status="failed" needs the same passthrough — the consumer
    // dedupes by txnId, not by id, so rewriting failed ids would just
    // muddle telemetry.
    const event = stubEvent({
      id: "~!room:server:txn-fail",
      status: EventStatus.NOT_SENT,
      txnId: "txn-fail",
      content: { msgtype: "m.text", body: "hi" },
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.id).toBe("~!room:server:txn-fail");
    expect(dto?.status).toBe("failed");
  });
});

describe("eventToDto reactions", () => {
  it("uses bundled counts when the cache has no children", () => {
    const event = stubEvent({ id: "$m", aggregatedReactions: [{ key: "👍", count: 2 }] });
    const cache = new ReactionCache();
    const dto = eventToDto(event, stubRoom(), cache, "@alice:server");
    expect(dto?.reactions).toEqual([{ emoji: "👍", count: 2, userIds: [], reactedByMe: false }]);
  });

  it("cache children override bundled and set reactedByMe", () => {
    const event = stubEvent({ id: "$m", aggregatedReactions: [{ key: "👍", count: 2 }] });
    const cache = new ReactionCache();
    cache.seedReaction("$m", {
      reactionId: "$x",
      sender: "@alice:server",
      key: "👍",
      pending: false,
    });
    const dto = eventToDto(event, stubRoom(), cache, "@alice:server");
    expect(dto?.reactions).toEqual([
      { emoji: "👍", count: 1, userIds: ["@alice:server"], reactedByMe: true },
    ]);
  });

  it("defaults to [] when no cache is provided", () => {
    const event = stubEvent({ id: "$m", aggregatedReactions: [{ key: "👍", count: 2 }] });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.reactions).toEqual([]);
  });
});

describe("eventToDto edits", () => {
  it("drops the m.replace edit event itself (it updates its target, not a new bubble)", () => {
    const event = stubEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "* edited" },
      relation: { rel_type: "m.replace", event_id: "$orig" },
    });
    expect(eventToDto(event, stubRoom())).toBeNull();
  });

  it("adds edit metadata and shows edited content on an edited original", () => {
    const event = stubEvent({
      id: "$orig",
      content: { msgtype: "m.text", body: "new text" },
      originalContent: { msgtype: "m.text", body: "old text" },
      editedAt: 1_700_000,
    });
    const dto = eventToDto(event, stubRoom());
    expect(dto?.content).toEqual({ kind: "text", plain: "new text" });
    expect(dto?.edit).toEqual({
      editedAt: 1_700_000,
      original: { kind: "text", plain: "old text" },
    });
  });

  it("omits edit metadata on an unedited message", () => {
    const event = stubEvent({ content: { msgtype: "m.text", body: "hi" } });
    expect(eventToDto(event, stubRoom())?.edit).toBeUndefined();
  });
});
