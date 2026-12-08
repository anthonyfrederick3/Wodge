import { vi } from "vitest";
import {
  EventStatus,
  ReceiptType,
  RoomEvent,
  RoomMemberEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomMember,
} from "matrix-js-sdk";
import { WebDataLayer } from "../web/WebDataLayer";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { ContractHarness } from "./reaction-contract";
import type { OutboundContractHarness } from "./outbound-contract";
import type { MembersContractHarness } from "./members-contract";
import type { TimelinePaginationHarness } from "./timeline-pagination-contract";
import type { ReadReceiptHarness } from "./read-receipt-contract";
import type { TypingHarness } from "./typing-contract";
import type { ModerationHarness } from "./moderation-contract";
import type { MembershipHarness } from "./membership-contract";
import type { DmHarness } from "./dm-contract";
import type { PublicRoomsHarness } from "./public-rooms-contract";
import type { PublicSpacesHarness } from "./public-spaces-contract";
import type { BannedMembersHarness } from "./banned-members-contract";
import type { BoardsHarness } from "./boards-contract";
import type { InvitesHarness } from "./invites-contract";
import type { CreateRoomHarness } from "./create-room-contract";
import type { CreateSpaceHarness } from "./create-space-contract";
import type { AvatarHarness } from "./avatar-contract";
import type { ProfileAvatarHarness } from "./profile-avatar-contract";
import type { AuditHarness } from "./audit-contract";
import { AuditRecorder } from "../web/audit-recorder";
import type { InviteUserHarness } from "./invite-user-contract";
import type { InvitePolicyHarness } from "./invite-policy-contract";
import type { SpaceChildrenHarness } from "./space-children-contract";
import type { SpaceRoomsHarness } from "./space-rooms-contract";
import type { SpacesHarness } from "./spaces-contract";
import type { UpdateRoomHarness } from "./update-room-contract";
import { spaceRoomFake } from "../../test-utils/sdk-room-fakes";

const WEB_SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

interface RelatesTo {
  "m.relates_to": { rel_type: string; event_id: string; key?: string };
}

const ME = "@alice:agency.gov";

/**
 * A reaction-scoped fake matrix-js-sdk client: enough surface for the reaction
 * contract block (rooms, findEventById, sendEvent, redactEvent, relations
 * pagination, event emitter). NOT a full MatrixClient — only the reaction path
 * is exercised, which is why Web is not added to the full-suite IMPLEMENTATIONS.
 */
export function makeWebContractHarness(): ContractHarness {
  type Listener = (...args: unknown[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  const reactions: {
    id: string;
    sender: string;
    target: string;
    key: string;
    redacted: boolean;
  }[] = [];
  const messages = new Map<string, { sender: string; plain: string }>();
  let seq = 0;

  // A full `m.room.message` event, sufficient for eventToDto + edit preflight.
  function messageEvent(id: string, sender: string, plain: string): MatrixEvent {
    return {
      getId: () => id,
      getSender: () => sender,
      getRoomId: () => "!r:agency.gov",
      getType: () => "m.room.message",
      getTs: () => 1000,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: plain }),
      getOriginalContent: () => ({ msgtype: "m.text", body: plain }),
      getUnsigned: () => ({}),
      getTxnId: () => undefined,
      status: null,
      getServerAggregatedRelation: () => undefined,
      getRelation: () => null,
      replacingEvent: () => null,
      replacingEventDate: () => undefined,
    } as unknown as MatrixEvent;
  }

  // Full enough for roomToDto (the bridge emits room.updated on every reaction).
  const room = {
    roomId: "!r:agency.gov",
    name: "Room",
    findEventById: (id: string) => {
      const m = messages.get(id);
      return m ? messageEvent(id, m.sender, m.plain) : null;
    },
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({ getEvents: () => [] }) }),
    getJoinedMemberCount: () => 2,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    getAvatarUrl: () => null,
    getMxcAvatarUrl: () => undefined,
    getMember: () => null,
    // The bridge attaches a per-room UnreadNotifications listener at attach.
    on: () => undefined,
    off: () => undefined,
  };

  const emit = (type: string, ...args: unknown[]) => {
    for (const l of listeners.get(type) ?? []) l(...args);
  };
  const ensure = (type: string): Set<Listener> => {
    const existing = listeners.get(type);
    if (existing) return existing;
    const fresh = new Set<Listener>();
    listeners.set(type, fresh);
    return fresh;
  };

  function reactionView(
    id: string,
    sender: string,
    target: string,
    key: string,
    status: EventStatus | null,
    redacted: boolean,
  ): MatrixEvent {
    return {
      getType: () => "m.reaction",
      getId: () => id,
      getSender: () => sender,
      isRedacted: () => redacted,
      status,
      getRelation: () => ({ rel_type: "m.annotation", event_id: target, key }),
    } as unknown as MatrixEvent;
  }

  const client = {
    getUserId: () => ME,
    getRooms: () => [room],
    // edit/redact/react all resolve the room via getRoom(roomId) now (no more
    // scanning getRooms for the event), then findEventById on the room.
    getRoom: (id: string) => (id === room.roomId ? room : null),
    on: (type: string, l: Listener) => {
      ensure(type).add(l);
      return client;
    },
    off: (type: string, l: Listener) => {
      listeners.get(type)?.delete(l);
      return client;
    },
    makeTxnId: () => `txn-${String(seq++)}`,
    sendEvent: (_roomId: string, _type: string, content: RelatesTo) => {
      const rel = content["m.relates_to"];
      // Edits: editMessage builds its return value from the pre-edit DTO, so the
      // contract only needs the send to resolve; no reaction bookkeeping.
      if (rel.rel_type === "m.replace") {
        return Promise.resolve({ event_id: `$edit-${String(seq++)}` });
      }
      const id = `$react-${String(seq++)}`;
      reactions.push({ id, sender: ME, target: rel.event_id, key: rel.key ?? "", redacted: false });
      // Simulate the SDK firing a timeline event for the local echo.
      emit(
        RoomEvent.Timeline,
        reactionView(id, ME, rel.event_id, rel.key ?? "", EventStatus.SENT, false),
        room,
        undefined,
        false,
      );
      return Promise.resolve({ event_id: id });
    },
    redactEvent: (_roomId: string, id: string) => {
      const r = reactions.find((x) => x.id === id);
      if (r) r.redacted = true;
      emit(RoomEvent.Redaction, { event: { redacts: id } }, room);
      return Promise.resolve({});
    },
    relations: (_roomId: string, eventId: string) =>
      Promise.resolve({
        events: reactions
          .filter((r) => r.target === eventId && !r.redacted)
          .map((r) => reactionView(r.id, r.sender, r.target, r.key, EventStatus.SENT, false)),
        nextBatch: null,
      }),
  };

  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  // Attach the bridge so addReaction → sendEvent → timeline → timeline.reaction.
  layer.attachForTest(sdk);

  return {
    layer,
    seedMessage: (_roomId, event: EventDTO) => {
      const plain = event.content.kind === "text" ? event.content.plain : "";
      messages.set(event.id, { sender: event.senderId, plain });
    },
  };
}

/**
 * Outbound-scoped fake client for the resend/cancel contract. Holds a mutable
 * list of unsent local echoes in the live timeline (addressable by txnId) and
 * drives the bridge on resend/cancel: `resendEvent` fires LocalEchoUpdated and
 * `cancelPendingEvent` fires a removed Timeline event, both of which the bridge
 * forwards as `timeline.event`.
 */
export function makeWebOutboundHarness(): OutboundContractHarness {
  type Listener = (...args: unknown[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  const pending: MatrixEvent[] = [];

  function echoEvent(txnId: string): MatrixEvent {
    return {
      getId: () => `~!r:agency.gov:${txnId}`,
      getSender: () => ME,
      getRoomId: () => "!r:agency.gov",
      getType: () => "m.room.message",
      getTs: () => 1000,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: "queued" }),
      getOriginalContent: () => ({ msgtype: "m.text", body: "queued" }),
      getUnsigned: () => ({}),
      getTxnId: () => txnId,
      status: EventStatus.NOT_SENT,
      getServerAggregatedRelation: () => undefined,
      getRelation: () => null,
      replacingEvent: () => null,
      replacingEventDate: () => undefined,
    } as unknown as MatrixEvent;
  }

  const room = {
    roomId: "!r:agency.gov",
    name: "Room",
    findEventById: () => null,
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({ getEvents: () => [] }) }),
    getJoinedMemberCount: () => 2,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({
      getState: () => ({ getStateEvents: () => null }),
      getEvents: () => pending,
    }),
    getAvatarUrl: () => null,
    getMxcAvatarUrl: () => undefined,
    getMember: () => null,
    on: () => undefined,
    off: () => undefined,
  };

  const emit = (type: string, ...args: unknown[]) => {
    for (const l of listeners.get(type) ?? []) l(...args);
  };
  const ensure = (type: string): Set<Listener> => {
    const existing = listeners.get(type);
    if (existing) return existing;
    const fresh = new Set<Listener>();
    listeners.set(type, fresh);
    return fresh;
  };

  const client = {
    getUserId: () => ME,
    getRooms: () => [room],
    getRoom: (id: string) => (id === "!r:agency.gov" ? room : null),
    on: (type: string, l: Listener) => {
      ensure(type).add(l);
      return client;
    },
    off: (type: string, l: Listener) => {
      listeners.get(type)?.delete(l);
      return client;
    },
    resendEvent: (event: MatrixEvent, _room: unknown) => {
      // Re-queues the same echo; the SDK fires LocalEchoUpdated, which the
      // bridge forwards as timeline.event.
      emit(RoomEvent.LocalEchoUpdated, event, room, event.getTxnId(), "not_sent");
      return Promise.resolve({ event_id: "$resent" });
    },
    cancelPendingEvent: (event: MatrixEvent) => {
      const i = pending.indexOf(event);
      if (i >= 0) pending.splice(i, 1);
      // Removed from the timeline; the bridge emits timeline.event so the page
      // refetches and the bubble disappears.
      emit(RoomEvent.Timeline, event, room, false, true, {});
    },
  };

  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  layer.attachForTest(sdk);

  return {
    layer,
    seedFailedEcho: (_roomId, txnId) => {
      pending.push(echoEvent(txnId));
    },
  };
}

/**
 * Members-scoped fake client for the members / power-levels contract. A single
 * room exposes its joined members and `m.room.power_levels` state; `seedRoom`
 * swaps both. Read-only path — no bridge attach needed.
 */
export function makeWebMembersHarness(): MembersContractHarness {
  let roomMembers: RoomMember[] = [];
  let powerLevelsContent: object | null = null;

  const room = {
    roomId: "!r:agency.gov",
    getJoinedMembers: () => roomMembers,
    getLiveTimeline: () => ({
      getState: () => ({
        getStateEvents: (type: string) =>
          type === "m.room.power_levels" && powerLevelsContent
            ? { getContent: () => powerLevelsContent }
            : null,
      }),
    }),
  };

  const client = {
    baseUrl: "https://chat.agency.gov",
    getUserId: () => ME,
    getUser: () => null,
    getRoom: (id: string) => (id === room.roomId ? room : null),
  };

  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;

  return {
    layer,
    seedRoom: (_roomId, { members, usersDefault, ownLevel }) => {
      roomMembers = members.map(
        (m) =>
          ({
            userId: m.userId,
            name: m.displayName,
            rawDisplayName: m.displayName,
            powerLevel: m.powerLevel,
            getAvatarUrl: () => null,
            getMxcAvatarUrl: () => undefined,
          }) as unknown as RoomMember,
      );
      powerLevelsContent = {
        users_default: usersDefault ?? 0,
        events: {},
        users: { [ME]: ownLevel ?? usersDefault ?? 0 },
      };
    },
  };
}

/**
 * Timeline-scoped fake client for the pagination contract. The live timeline
 * holds all seeded events (fully loaded — pagination is pure slicing here; the
 * server-backfill path is covered by WebDataLayer.timeline.test.ts).
 */
export function makeWebTimelineHarness(): TimelinePaginationHarness {
  let events: MatrixEvent[] = [];

  function messageEvent(id: string, ts: number): MatrixEvent {
    return {
      getId: () => id,
      getSender: () => "@bob:agency.gov",
      getRoomId: () => "!r:agency.gov",
      getType: () => "m.room.message",
      getTs: () => ts,
      isRedacted: () => false,
      getContent: () => ({ msgtype: "m.text", body: id }),
      getOriginalContent: () => ({ msgtype: "m.text", body: id }),
      getUnsigned: () => ({}),
      getTxnId: () => undefined,
      status: null,
      getServerAggregatedRelation: () => undefined,
      getRelation: () => null,
      replacingEvent: () => null,
      replacingEventDate: () => undefined,
    } as unknown as MatrixEvent;
  }

  const room = {
    roomId: "!r:agency.gov",
    getLiveTimeline: () => ({
      getEvents: () => events,
      getState: () => ({ getStateEvents: () => null }),
      getPaginationToken: () => null,
    }),
    getMember: () => null,
  };

  const client = {
    baseUrl: "https://chat.agency.gov",
    getUserId: () => ME,
    getRoom: (id: string) => (id === room.roomId ? room : null),
    relations: () => Promise.resolve({ events: [], nextBatch: null }),
    paginateEventTimeline: () => Promise.resolve(false),
  };

  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;

  return {
    layer,
    seedTimeline: (_roomId, ids) => {
      events = ids.map((id, i) => messageEvent(id, i + 1));
    },
  };
}

/**
 * Receipts-scoped fake client for the read-receipt contract. A single room
 * resolves seeded event ids via findEventById; sendReadReceipt is a no-op spy.
 */
export function makeWebReceiptsHarness(): ReadReceiptHarness {
  const events = new Map<string, MatrixEvent>();
  let readUpToId: string | null = null;
  let lastReceiptType: "read" | "read.private" | null = null;
  const room = {
    roomId: "!r:agency.gov",
    findEventById: (id: string) => events.get(id) ?? null,
    // Mirrors the SDK: sendReadReceipt advances what getEventReadUpTo reports.
    getEventReadUpTo: () => readUpToId,
  };
  const client = {
    getUserId: () => ME,
    getRoom: (id: string) => (id === room.roomId ? room : null),
    sendReadReceipt: (event: { getId: () => string }, receiptType?: ReceiptType) => {
      readUpToId = event.getId();
      // Normalised to the contract vocabulary; the SDK default is m.read.
      lastReceiptType = receiptType === ReceiptType.ReadPrivate ? "read.private" : "read";
      return Promise.resolve({});
    },
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedRoom: (_roomId, eventId) => {
      events.set(eventId, { getId: () => eventId } as unknown as MatrixEvent);
    },
    lastReceiptType: () => lastReceiptType,
  };
}

/**
 * Typing-scoped fake client. One room (once seeded) whose member set carries
 * mutable `typing` flags; `simulateTyping` flips the flags to match the given
 * REPLACE-semantics list and fires RoomMemberEvent.Typing, exactly what the
 * SDK does when an m.typing ephemeral event lands. `sendTyping` is a spy so
 * the contract sees setTyping reach the SDK (30s timeout included).
 */
export function makeWebTypingHarness(): TypingHarness {
  type Listener = (...args: unknown[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  let roomKnown = false;
  const typingCalls: { roomId: string; typing: boolean }[] = [];
  const members = [
    { userId: "@bob:agency.gov", roomId: "!r:agency.gov", typing: false },
    { userId: "@carol:agency.gov", roomId: "!r:agency.gov", typing: false },
  ];

  const room = {
    roomId: "!r:agency.gov",
    getMembers: () => members,
    // The bridge attaches a per-room UnreadNotifications listener at attach.
    on: () => undefined,
    off: () => undefined,
  };
  const emit = (type: string, ...args: unknown[]) => {
    for (const l of listeners.get(type) ?? []) l(...args);
  };
  const ensure = (type: string): Set<Listener> => {
    const existing = listeners.get(type);
    if (existing) return existing;
    const fresh = new Set<Listener>();
    listeners.set(type, fresh);
    return fresh;
  };
  const client = {
    getUserId: () => ME,
    getRooms: () => (roomKnown ? [room] : []),
    getRoom: (id: string) => (roomKnown && id === room.roomId ? room : null),
    on: (type: string, l: Listener) => {
      ensure(type).add(l);
      return client;
    },
    off: (type: string, l: Listener) => {
      listeners.get(type)?.delete(l);
      return client;
    },
    sendTyping: (roomId: string, typing: boolean, _timeoutMs: number) => {
      typingCalls.push({ roomId, typing });
      return Promise.resolve({});
    },
  };

  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  // Attach the bridge so simulateTyping → RoomMemberEvent.Typing → typing.changed.
  layer.attachForTest(sdk);

  return {
    layer,
    seedRoom: () => {
      roomKnown = true;
    },
    simulateTyping: (_roomId, userIds) => {
      for (const member of members) member.typing = userIds.includes(member.userId);
      // The bridge re-reads the whole member set; one notification suffices.
      // (The SDK fires per changed member — the payload here is unused.)
      emit(RoomMemberEvent.Typing, {}, members[0]);
    },
    typingCalls: () => typingCalls,
  };
}

/**
 * Moderation-scoped fake client. A single room exists once seeded; the admin
 * actions are no-op spies that resolve (the homeserver would authorize for real).
 */
export function makeWebModerationHarness(): ModerationHarness {
  let room: { roomId: string } | null = null;
  const client = {
    getUserId: () => ME,
    getRoom: (id: string) => (id === room?.roomId ? room : null),
    setPowerLevel: () => Promise.resolve({}),
    kick: () => Promise.resolve({}),
    ban: () => Promise.resolve({}),
    unban: () => Promise.resolve({}),
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedModeratableRoom: (roomId) => {
      room = { roomId };
    },
  };
}

/**
 * Membership-scoped fake client. joinRoom returns a minimal Room for the
 * requested id; leave resolves; getRoom returns seeded rooms (so leaveRoom
 * isn't a no-op). joinRoom/leaveRoom emit via the layer itself (no bridge).
 */
export function makeWebMembershipHarness(): MembershipHarness {
  const rooms = new Map<string, { roomId: string }>();
  const client = {
    getUserId: () => ME,
    getRoom: (id: string) => rooms.get(id) ?? null,
    joinRoom: (idOrAlias: string) => {
      const room = {
        roomId: idOrAlias,
        name: "Joined",
        getJoinedMemberCount: () => 1,
        isSpaceRoom: () => false,
        getLastActiveTimestamp: () => 1000,
        getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
        getAvatarUrl: () => null,
        getMxcAvatarUrl: () => undefined,
      };
      rooms.set(idOrAlias, room);
      return Promise.resolve(room);
    },
    leave: () => Promise.resolve({}),
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedRoom: (roomId) => {
      rooms.set(roomId, { roomId });
    },
  };
}

/**
 * DM-scoped fake client. Rooms live in a map; m.direct is a mutable map so
 * roomToDto derives isDm. createRoom mints a new id, setAccountData updates
 * m.direct, getRoom returns the created room so createDm's DTO is a real one.
 */
export function makeWebDmHarness(): DmHarness {
  const rooms = new Map<string, unknown>();
  const direct: Record<string, string[]> = {};
  let seq = 0;

  function roomFake(roomId: string): unknown {
    return {
      roomId,
      name: roomId,
      getJoinedMemberCount: () => 2,
      isSpaceRoom: () => false,
      getLastActiveTimestamp: () => 1000,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
    };
  }

  const client = {
    getUserId: () => ME,
    getRooms: () => [...rooms.values()],
    getRoom: (id: string) => rooms.get(id) ?? null,
    getAccountData: (type: string) =>
      type === "m.direct" ? { getContent: () => direct } : undefined,
    setAccountData: (_type: string, content: Record<string, string[]>) => {
      for (const [k, v] of Object.entries(content)) direct[k] = v;
      return Promise.resolve({});
    },
    createRoom: () => {
      const roomId = `!dm-${String(seq++)}:agency.gov`;
      rooms.set(roomId, roomFake(roomId));
      return Promise.resolve({ room_id: roomId });
    },
  };

  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;

  return {
    layer,
    seedDmRoom: (partner, roomId) => {
      rooms.set(roomId, roomFake(roomId));
      direct[partner] = [...(direct[partner] ?? []), roomId];
    },
    seedNormalRoom: (roomId) => {
      rooms.set(roomId, roomFake(roomId));
    },
  };
}

/**
 * Public-rooms-scoped fake client. publicRooms filters a seeded directory by the
 * generic_search_term the way a homeserver would, so the contract exercises the
 * WebDataLayer mapping + search wiring.
 */
export function makeWebPublicRoomsHarness(): PublicRoomsHarness {
  let directory: { id: string; name: string; topic?: string }[] = [];
  const client = {
    getUserId: () => ME,
    publicRooms: (opts?: { filter?: { generic_search_term?: string } }) => {
      const term = opts?.filter?.generic_search_term?.toLowerCase() ?? "";
      const chunk = directory
        .filter(
          (r) =>
            term === "" ||
            r.name.toLowerCase().includes(term) ||
            (r.topic?.toLowerCase().includes(term) ?? false),
        )
        .map((r) => ({
          room_id: r.id,
          name: r.name,
          ...(r.topic !== undefined ? { topic: r.topic } : {}),
          num_joined_members: 1,
          world_readable: true,
          guest_can_join: false,
        }));
      return Promise.resolve({ chunk });
    },
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedDirectory: (rooms) => {
      directory = rooms;
    },
  };
}

/**
 * Invites-scoped fake client. getRooms returns invite rooms (membership
 * "invite"); roomToInviteDto reads the inviter from `getDMInviter` (DM invites)
 * or the sender of our own stripped `m.room.member` event (plain invites).
 */
export function makeWebInvitesHarness(): InvitesHarness {
  const rooms: Room[] = [];
  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getRooms: () => rooms,
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedInvite: ({ roomId, name, inviterId, isDm }) => {
      const memberEvent = { getSender: () => inviterId };
      rooms.push({
        roomId,
        name,
        getMyMembership: () => "invite",
        getDMInviter: () => (isDm ? inviterId : undefined),
        getMember: () => null,
        getAvatarUrl: () => null,
        getMxcAvatarUrl: () => undefined,
        // roomToInviteDto now reads isSpace(room) → guard the SDK call.
        isSpaceRoom: () => false,
        getLiveTimeline: () => ({
          // Type-aware: the member event drives inviterOf; everything else
          // (create, avatar) is absent so hasCreateEvent / roomAvatarMxc no-op.
          getState: () => ({
            getStateEvents: (type: string) => (type === "m.room.member" ? memberEvent : null),
          }),
        }),
      } as unknown as Room);
    },
  };
}

/**
 * Create-room-scoped fake client. createRoom mints an id and stores a room so
 * getRoom returns the created room (exercising the WebDataLayer mapping path).
 */
export function makeWebCreateRoomHarness(
  opts: { crypto?: "ready" | "incomplete" | "off" } = {},
): CreateRoomHarness {
  const crypto = opts.crypto ?? "ready";
  const rooms = new Map<string, unknown>();
  let seq = 0;
  const roomFake = (roomId: string, name: string): unknown => ({
    roomId,
    name,
    getJoinedMemberCount: () => 1,
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => 1000,
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
    getAvatarUrl: () => null,
    getMxcAvatarUrl: () => undefined,
  });
  // Crypto that getEncryptionState reads: "ready" = fully set up (encrypted create
  // allowed), "incomplete" = crypto up but cross-signing/backup not ready (must be
  // rejected), "off" = no crypto at all. createRoom reflects the encryption in its
  // returned DTO directly (state may not have synced yet).
  const readyCryptoApi = {
    isCrossSigningReady: () => Promise.resolve(crypto === "ready"),
    // Server-authoritative "account is set up" check (drives needsRecovery + the bootstrap
    // data-loss guard). "ready" = set up; "incomplete"/"off" = not (so bootstrap proceeds).
    userHasCrossSigningKeys: () => Promise.resolve(crypto === "ready"),
    getActiveSessionBackupVersion: () => Promise.resolve(crypto === "ready" ? "1" : null),
    getSecretStorageStatus: () =>
      Promise.resolve({
        ready: crypto === "ready",
        defaultKeyId: crypto === "ready" ? "ss-key" : null,
        secretStorageKeyValidityMap: {},
      }),
  };
  const client = {
    getUserId: () => ME,
    ...(crypto === "off" ? {} : { getCrypto: () => readyCryptoApi }),
    getRoom: (id: string) => rooms.get(id) ?? null,
    createRoom: (opts: { name?: string }) => {
      const roomId = `!new-${String(seq++)}:agency.gov`;
      rooms.set(roomId, roomFake(roomId, opts.name ?? roomId));
      return Promise.resolve({ room_id: roomId });
    },
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return { layer };
}

/**
 * Spaces-scoped fake client. A seeded space room exposes its `m.space.child`
 * state events; child rooms live in the store so getSpaceTree can resolve their
 * names + kind. getStateEvents serves the create event (so isSpace passes), the
 * child list, and null for everything else.
 */
export function makeWebSpacesHarness(): SpacesHarness {
  const rooms = new Map<string, Room>();
  let childEvents: MatrixEvent[] = [];
  let spaceId = "";

  const childEvent = (roomId: string, suggested: boolean): MatrixEvent =>
    ({
      getStateKey: () => roomId,
      getContent: () => ({ via: ["agency.gov"], suggested }),
    }) as unknown as MatrixEvent;

  const makeRoom = (roomId: string, name: string, space: boolean): Room =>
    ({
      roomId,
      name,
      isSpaceRoom: () => space,
      getMyMembership: () => "join",
      getJoinedMemberCount: () => 1,
      getLastActiveTimestamp: () => 1000,
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
      getLiveTimeline: () => ({
        getState: () => ({
          getStateEvents: (type: string, key?: string) => {
            if (type === "m.space.child") return roomId === spaceId ? childEvents : [];
            // hasCreateEvent reads (m.room.create, "") and wants a non-null event.
            if (type === "m.room.create") return key === undefined ? [{}] : {};
            return key === undefined ? [] : null;
          },
        }),
      }),
    }) as unknown as Room;

  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getRooms: () => [...rooms.values()],
    getRoom: (id: string) => rooms.get(id) ?? null,
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;

  return {
    layer,
    seedSpace: ({ spaceId: sid, name, children }) => {
      spaceId = sid;
      rooms.set(sid, makeRoom(sid, name, true));
      childEvents = children.map((c) => childEvent(c.roomId, c.suggested ?? false));
      for (const c of children) rooms.set(c.roomId, makeRoom(c.roomId, c.name, c.isSpace ?? false));
    },
  };
}

/**
 * Create-space-scoped fake client. createRoom registers an `m.space`-type room
 * (joined, with a create event so isSpace passes) into the store, so listSpaces
 * surfaces the new space and roomToDto/spaceToDto resolve against it.
 */
export function makeWebCreateSpaceHarness(): CreateSpaceHarness {
  const rooms = new Map<string, Room>();
  let seq = 0;
  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getRooms: () => [...rooms.values()],
    getRoom: (id: string) => rooms.get(id) ?? null,
    createRoom: (opts: { name?: string }) => {
      const roomId = `!space-${String(seq++)}:agency.gov`;
      rooms.set(roomId, spaceRoomFake(roomId, opts.name ?? roomId));
      return Promise.resolve({ room_id: roomId });
    },
    // createSpace attaches a default channel via m.space.child — accept it.
    sendStateEvent: () => Promise.resolve({ event_id: "$s" }),
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return { layer };
}

/**
 * Space-children-scoped fake client. `sendStateEvent(space, m.space.child, …,
 * childId)` records (or, for empty/via-less content, tombstones) the child so
 * the space room's `getStateEvents("m.space.child")` — and thus getSpaceTree —
 * reflects add/remove writes.
 */
export function makeWebSpaceChildrenHarness(): SpaceChildrenHarness {
  const rooms = new Map<string, Room>();
  const childrenBySpace = new Map<string, Map<string, MatrixEvent>>();

  const childEvent = (childId: string, content: object): MatrixEvent =>
    ({ getStateKey: () => childId, getContent: () => content }) as unknown as MatrixEvent;

  const spaceRoom = (spaceId: string): Room =>
    ({
      roomId: spaceId,
      name: "Space",
      isSpaceRoom: () => true,
      getMyMembership: () => "join",
      getJoinedMemberCount: () => 1,
      getLastActiveTimestamp: () => 1000,
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
      getLiveTimeline: () => ({
        getState: () => ({
          getStateEvents: (type: string, key?: string) => {
            if (type === "m.space.child")
              return [...(childrenBySpace.get(spaceId)?.values() ?? [])];
            if (type === "m.room.create") return key === undefined ? [{}] : {};
            return key === undefined ? [] : null;
          },
        }),
      }),
    }) as unknown as Room;

  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getRooms: () => [...rooms.values()],
    getRoom: (id: string) => rooms.get(id) ?? null,
    sendStateEvent: (roomId: string, _type: string, content: object, stateKey: string) => {
      const map = childrenBySpace.get(roomId) ?? new Map<string, MatrixEvent>();
      const via = (content as { via?: unknown }).via;
      if (Array.isArray(via) && via.length > 0) map.set(stateKey, childEvent(stateKey, content));
      else map.delete(stateKey); // empty/via-less content = tombstone
      childrenBySpace.set(roomId, map);
      return Promise.resolve({ event_id: "$s" });
    },
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedSpace: (spaceId) => {
      rooms.set(spaceId, spaceRoom(spaceId));
      childrenBySpace.set(spaceId, new Map());
    },
  };
}

/**
 * Avatar-scoped fake client. uploadContent + sendStateEvent resolve as no-ops so
 * setRoomAvatar reaches its room.updated emit; getRoom resolves the seeded room.
 */
export function makeWebAvatarHarness(): AvatarHarness {
  const rooms = new Map<string, Room>();
  const makeRoom = (id: string): Room =>
    ({
      roomId: id,
      name: "Room",
      getJoinedMemberCount: () => 1,
      isSpaceRoom: () => false,
      getLastActiveTimestamp: () => 1000,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
    }) as unknown as Room;
  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getRoom: (id: string) => rooms.get(id) ?? null,
    uploadContent: () => Promise.resolve({ content_uri: "mxc://agency.gov/abc" }),
    sendStateEvent: () => Promise.resolve({ event_id: "$s" }),
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedRoom: (roomId) => {
      rooms.set(roomId, makeRoom(roomId));
    },
  };
}

/**
 * Invite-user-scoped fake client. invite() resolves as a spy; getRoom resolves
 * a seeded room so requireRoom passes and roomToDto can build the emit payload.
 */
export function makeWebInviteUserHarness(): InviteUserHarness {
  const rooms = new Map<string, Room>();
  const makeRoom = (id: string): Room =>
    ({
      roomId: id,
      name: "Room",
      getJoinedMemberCount: () => 1,
      isSpaceRoom: () => false,
      getLastActiveTimestamp: () => 1000,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
    }) as unknown as Room;
  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getRoom: (id: string) => rooms.get(id) ?? null,
    invite: () => Promise.resolve({}),
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedRoom: (roomId) => {
      rooms.set(roomId, makeRoom(roomId));
    },
  };
}

/**
 * Space-rooms-scoped fake client. getRoomHierarchy returns a fixed hierarchy:
 * the space (with m.space.child relations carrying `suggested`) + a joined child
 * "Alpha" and an unjoined child "Beta". getRoom resolves the space (so isSpace
 * passes) and the joined child only, so `joined` is true for Alpha, false for Beta.
 */
export function makeWebSpaceRoomsHarness(): SpaceRoomsHarness {
  const SPACE = "!space:agency.gov";
  const ALPHA = "!alpha:agency.gov";
  const BETA = "!beta:agency.gov";
  const localRooms = new Map<string, Room>();
  localRooms.set(SPACE, spaceRoomFake(SPACE, "Space"));
  localRooms.set(ALPHA, { roomId: ALPHA, getMyMembership: () => "join" } as unknown as Room);

  const hierarchy = {
    rooms: [
      {
        room_id: SPACE,
        name: "Space",
        num_joined_members: 1,
        room_type: "m.space",
        children_state: [
          {
            type: "m.space.child",
            state_key: ALPHA,
            sender: ME,
            origin_server_ts: 0,
            content: { via: ["agency.gov"], suggested: false },
          },
          {
            type: "m.space.child",
            state_key: BETA,
            sender: ME,
            origin_server_ts: 0,
            content: { via: ["agency.gov"], suggested: true },
          },
        ],
      },
      { room_id: ALPHA, name: "Alpha", num_joined_members: 3, children_state: [] },
      {
        room_id: BETA,
        name: "Beta",
        topic: "Beta topic",
        num_joined_members: 5,
        children_state: [],
      },
    ],
  };

  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getRoom: (id: string) => localRooms.get(id) ?? null,
    getRooms: () => [...localRooms.values()],
    getRoomHierarchy: () => Promise.resolve(hierarchy),
    mxcUrlToHttp: (mxc: string) => `https://hs/${mxc}`,
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return { layer, seed: () => ({ spaceId: SPACE }) };
}

/**
 * Update-room-scoped fake client. setRoomName mutates the stored room so getRoom
 * reflects the change; topic/join-rule/directory calls resolve as no-op spies.
 */
export function makeWebUpdateRoomHarness(): UpdateRoomHarness {
  const rooms = new Map<string, Room>();
  // Per-room encryption algorithm once set (present ⇒ encrypted). Drives both the
  // guard (hasEncryptionStateEvent) and the DTO derivation (m.room.encryption
  // state event → extractEncryption), so enableRoomEncryption round-trips here.
  const encAlgorithm = new Map<string, string>();
  const makeRoom = (id: string, name: string): Room =>
    ({
      roomId: id,
      name,
      getJoinedMemberCount: () => 2,
      isSpaceRoom: () => false,
      getLastActiveTimestamp: () => 1000,
      hasEncryptionStateEvent: () => encAlgorithm.has(id),
      getLiveTimeline: () => ({
        getState: () => ({
          getStateEvents: (type: string, key?: string) =>
            type === "m.room.encryption" && key === "" && encAlgorithm.has(id)
              ? { getContent: () => ({ algorithm: encAlgorithm.get(id) }) }
              : null,
        }),
      }),
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
    }) as unknown as Room;
  const client = {
    getUserId: () => ME,
    // Fully-set-up crypto so getEncryptionState reports ready — enableRoomEncryption
    // now guards on it (parity with createRoom).
    getCrypto: () => ({
      isCrossSigningReady: () => Promise.resolve(true),
      userHasCrossSigningKeys: () => Promise.resolve(true),
      getActiveSessionBackupVersion: () => Promise.resolve("1"),
      getSecretStorageStatus: () =>
        Promise.resolve({ ready: true, defaultKeyId: "ss-key", secretStorageKeyValidityMap: {} }),
    }),
    getRoom: (id: string) => rooms.get(id) ?? null,
    setRoomName: (id: string, newName: string) => {
      const room = rooms.get(id);
      if (room) (room as unknown as { name: string }).name = newName;
      return Promise.resolve({});
    },
    setRoomTopic: () => Promise.resolve({}),
    sendStateEvent: (id: string, type: string, content: { algorithm?: string }) => {
      if (type === "m.room.encryption" && typeof content.algorithm === "string") {
        encAlgorithm.set(id, content.algorithm);
      }
      return Promise.resolve({ event_id: "$s" });
    },
    setRoomDirectoryVisibility: () => Promise.resolve({}),
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedRoom: ({ id, name }) => {
      rooms.set(id, makeRoom(id, name));
    },
  };
}

/**
 * Banned-members-scoped fake client. ban/unban mutate a banned list that
 * getMembersWithMembership("ban") returns, so listBannedMembers reflects them.
 */
export function makeWebBannedMembersHarness(): BannedMembersHarness {
  let banned: RoomMember[] = [];
  function bannedMember(userId: string): RoomMember {
    return {
      userId,
      name: userId,
      rawDisplayName: "",
      powerLevel: 0,
      getAvatarUrl: () => null,
      getMxcAvatarUrl: () => undefined,
    } as unknown as RoomMember;
  }
  const room = {
    roomId: "!r:agency.gov",
    getMembersWithMembership: (m: string) => (m === "ban" ? banned : []),
    getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => null }) }),
  };
  const client = {
    getUserId: () => ME,
    getUser: () => null,
    getRoom: (id: string) => (id === room.roomId ? room : null),
    ban: (_roomId: string, userId: string) => {
      banned.push(bannedMember(userId));
      return Promise.resolve({});
    },
    unban: (_roomId: string, userId: string) => {
      banned = banned.filter((m) => m.userId !== userId);
      return Promise.resolve({});
    },
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    // The room always exists in this fake; nothing else to seed.
    seedModeratableRoom: () => undefined,
  };
}

/**
 * Profile-avatar-scoped fake client. uploadContent + setAvatarUrl resolve as
 * spies; getUser returns null so currentSession falls back to the eagerly-stored
 * avatarMxc.
 */
export function makeWebProfileAvatarHarness(): ProfileAvatarHarness {
  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getUser: () => null,
    uploadContent: () => Promise.resolve({ content_uri: "mxc://agency.gov/me" }),
    setAvatarUrl: () => Promise.resolve({}),
    setDisplayName: () => Promise.resolve({}),
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  return {
    layer,
    signIn: () => {
      internal.session = WEB_SESSION;
    },
  };
}

/**
 * Audit-scoped harness. Seeds entries through a real AuditRecorder (the same one
 * WebDataLayer uses), then reads them back via getAuditLog.
 */
export function makeWebAuditHarness(): AuditHarness {
  const layer = new WebDataLayer({ createClient: () => ({}) as unknown as MatrixClient });
  const internal = layer as unknown as {
    client: MatrixClient | null;
    session: SessionDTO | null;
    auditRecorder: AuditRecorder | null;
  };
  internal.client = { getUserId: () => ME } as unknown as MatrixClient;
  internal.session = WEB_SESSION;
  const recorder = new AuditRecorder({ userId: ME, deviceId: "DEV1" }, "sess");
  internal.auditRecorder = recorder;
  return {
    layer,
    seed: async (entries) => {
      for (const e of entries) {
        await recorder.record({
          action: e.action,
          result: "success",
          ...(e.roomId !== undefined ? { target: { roomId: e.roomId } } : {}),
        });
      }
    },
  };
}

/**
 * Public-spaces-scoped fake client. publicRooms returns space-typed entries only
 * when the caller filters for `room_types: [m.space]` (mirroring a homeserver),
 * so WebDataLayer.searchPublicSpaces' server-side filter is exercised.
 */
export function makeWebPublicSpacesHarness(): PublicSpacesHarness {
  let directory: { id: string; name: string; topic?: string }[] = [];
  const client = {
    getUserId: () => ME,
    publicRooms: (opts?: {
      filter?: { room_types?: (string | null)[]; generic_search_term?: string };
    }) => {
      const wantsSpaces = opts?.filter?.room_types?.includes("m.space") ?? false;
      const term = opts?.filter?.generic_search_term?.toLowerCase() ?? "";
      const chunk = (wantsSpaces ? directory : [])
        .filter(
          (r) =>
            term === "" ||
            r.name.toLowerCase().includes(term) ||
            (r.topic?.toLowerCase().includes(term) ?? false),
        )
        .map((r) => ({
          room_id: r.id,
          name: r.name,
          ...(r.topic !== undefined ? { topic: r.topic } : {}),
          room_type: "m.space",
          num_joined_members: 1,
          world_readable: true,
          guest_can_join: false,
        }));
      return Promise.resolve({ chunk });
    },
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedDirectory: (spaces) => {
      directory = spaces;
    },
  };
}

/**
 * Board state over a fake `MatrixClient`.
 *
 * Room state is modelled as a real map keyed by `type|stateKey`, and
 * `sendStateEvent` writes into it, so `listBoardEvents` reads back what
 * `putBoardEvent` actually wrote rather than a canned fixture. `enableBoards`
 * therefore has to survive a genuine read-modify-write of
 * `m.room.power_levels`.
 */
export function makeWebBoardsHarness(): BoardsHarness {
  const roomState = new Map<string, Record<string, unknown>>();
  /** userId → membership string; `room.getMember` answers from it. */
  const memberships = new Map<string, string>();
  /** Timeline events, as `sendEvent` appends them and `getEvents` reads them. */
  const timeline: {
    getType: () => string;
    getId: () => string;
    getSender: () => string;
    getTs: () => number;
    isRedacted: () => boolean;
    getContent: () => Record<string, unknown>;
  }[] = [];
  roomState.set("m.room.power_levels|", {
    users_default: 0,
    state_default: 50,
    users: { "@alice:agency.gov": 100 },
    events: { "m.room.name": 50 },
    redact: 50,
  });

  const stateEvent = (type: string, stateKey: string, content: Record<string, unknown>) => ({
    getType: () => type,
    getStateKey: () => stateKey,
    getContent: () => content,
  });

  const room = {
    roomId: "!r:agency.gov",
    // Unencrypted, so the comment crawl can filter server-side.
    hasEncryptionStateEvent: () => false,
    getLiveTimeline: () => ({
      getEvents: () => timeline,
      getState: () => ({
        getStateEvents: (type: string, stateKey?: string) => {
          if (stateKey !== undefined) {
            const content = roomState.get(`${type}|${stateKey}`);
            return content === undefined ? null : stateEvent(type, stateKey, content);
          }
          return [...roomState.entries()]
            .filter(([composite]) => composite.startsWith(`${type}|`))
            .map(([composite, content]) =>
              stateEvent(type, composite.slice(type.length + 1), content),
            );
        },
        getMember: () => null,
      }),
    }),
    getMyMembership: () => "join",
    getJoinedMembers: () => [],
    // Null for unknown users, as the SDK answers when the room's state carries
    // no m.room.member event for them — the contract's null case rides on it.
    getMember: (userId: string) => {
      const membership = memberships.get(userId);
      return membership === undefined ? null : ({ membership } as unknown as RoomMember);
    },
    currentState: {
      getStateEvents: (type: string, stateKey?: string) => {
        if (stateKey !== undefined) {
          const content = roomState.get(`${type}|${stateKey}`);
          return content === undefined ? null : stateEvent(type, stateKey, content);
        }
        return [];
      },
    },
  };

  const client = {
    getUserId: () => WEB_SESSION.userId,
    // The mint sends this in a header. Present so the contract's ticket cases
    // exercise the request rather than the missing-credential guard.
    getAccessToken: () => "user-token",
    // The SERVER's answer for one member's state event — which is what the real
    // layer asks, because lazily-loaded local state omits quiet joiners. Absence
    // is the SDK's M_NOT_FOUND rejection, not a null.
    getStateEvent: (_roomId: string, _type: string, userId: string) => {
      const membership = memberships.get(userId);
      if (membership === undefined) {
        return Promise.reject(
          Object.assign(new Error("Event not found."), { errcode: "M_NOT_FOUND" }),
        );
      }
      return Promise.resolve({ membership });
    },
    getRoom: (id: string) => (id === room.roomId ? room : null),
    /**
     * The comment history's window crawl, answering from the same events the
     * timeline holds.
     *
     * NEWEST FIRST and in wire shape, because that is what `/messages` returns
     * walking backwards — the crawl reverses it. No continuation, so the first
     * window reaches the room's start: this harness has no history beyond what
     * it was given.
     */
    createMessagesRequest: () =>
      Promise.resolve({
        chunk: [...timeline].reverse().map((event) => ({
          event_id: event.getId(),
          sender: event.getSender(),
          origin_server_ts: event.getTs(),
          type: event.getType(),
          content: event.getContent(),
        })),
      }),
    decryptEventIfNeeded: () => Promise.resolve(undefined),
    sendStateEvent: (
      _roomId: string,
      type: string,
      content: Record<string, unknown>,
      stateKey: string,
    ) => {
      roomState.set(`${type}|${stateKey}`, content);
      return Promise.resolve({ event_id: `$s${String(roomState.size)}` });
    },
    sendEvent: (_roomId: string, type: string, content: Record<string, unknown>) => {
      const eventId = `$t${String(timeline.length + 1)}:agency.gov`;
      timeline.push({
        getType: () => type,
        getId: () => eventId,
        getSender: () => WEB_SESSION.userId,
        getTs: () => timeline.length,
        isRedacted: () => false,
        getContent: () => content,
      });
      return Promise.resolve({ event_id: eventId });
    },
  };

  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  // Same pattern as the other web harnesses: inject the signed-in state
  // directly rather than driving a login flow that has nothing to do with
  // boards.
  const internal = layer as unknown as {
    client: MatrixClient | null;
    session: SessionDTO | null;
  };
  internal.client = sdk;
  internal.session = WEB_SESSION;
  return {
    layer,
    seedRoom: () => undefined,
    // The fake holds one room, so the roomId selects nothing here — writing
    // into the shared map is exactly how a member event lands in its state.
    seedMember: (_roomId, userId, membership) => {
      memberships.set(userId, membership);
    },
    seedRaisedStateDefaultRoom: () => {
      // No events entry for m.room.power_levels: state_default governs.
      roomState.set("m.room.power_levels|", {
        users_default: 0,
        state_default: 100,
        users: { "@alice:agency.gov": 50 },
        events: {},
        redact: 50,
      });
    },
    seedPreCeremonyProvisionedRoom: () => {
      // What enableBoards wrote before the ceremony overrides existed.
      roomState.set("m.room.power_levels|", {
        users_default: 0,
        state_default: 50,
        users: { "@alice:agency.gov": 100 },
        events: {
          "m.room.name": 50,
          "us.teambespin.chat.board": 0,
          "us.teambespin.chat.board.thumbnail": 0,
        },
        redact: 50,
      });
    },
    seedUnreconfigurableRoom: () => {
      // May send m.room.power_levels (50 >= 50) but cannot lower a board entry
      // currently set to 100.
      roomState.set("m.room.power_levels|", {
        users_default: 0,
        state_default: 50,
        users: { "@alice:agency.gov": 50 },
        events: { "m.room.power_levels": 50, "us.teambespin.chat.board": 100 },
        redact: 50,
      });
    },
    // Writes straight into the fake room state, as another client would.
    writeRawBoardEvent: (_roomId, boardId, content) => {
      roomState.set(`us.teambespin.chat.board|${boardId}`, content as Record<string, unknown>);
    },
    // The relay is HTTP for this layer, so the answer is staged as a response.
    // What it means is the contract's business; how it arrives is this layer's.
    stageSyncTicket: (outcome) => {
      // The granted body carries the design fields too (expiresAt, target) so the
      // ONE stub serves both boardSyncTicket — which reads only `ticket` — and
      // designTicket. Harmless to jam, and it keeps the two mints staged the same.
      const reply = {
        granted: {
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              ticket: "web-ticket",
              expiresAt: 2_000_000_000_000,
              target: { fileId: "web-file", pageId: "web-page", teamId: "web-team" },
            }),
        },
        refused: { ok: false, status: 403, json: () => Promise.resolve({ error: "no" }) },
        deleted: { ok: false, status: 410, json: () => Promise.resolve({ error: "gone" }) },
        unavailable: { ok: false, status: 503, json: () => Promise.resolve({ error: "down" }) },
      }[outcome];
      vi.stubGlobal("fetch", () => Promise.resolve(reply));
    },
  };
}

/**
 * Workspace pads over a fake `MatrixClient`.
 *
 * Each seeded room owns a real timeline array: `sendEvent` appends to it and
 * `getLiveTimeline().getEvents()` reads it back, so `listWorkspacePads` sees what
 * `putWorkspacePad` actually wrote rather than a canned fixture. The room's
 * `hasEncryptionStateEvent()` is what the fail-closed guard reads — a plaintext
 * room refuses the write exactly as the real SDK's send path would, instead of
 * encrypting-that-isn't.
 */
/**
 * Workspace DOCUMENT store over a fake `MatrixClient` + a stubbed media repo.
 *
 * `uploadContent` captures the ciphertext blob under a fresh mxc; a stubbed global
 * `fetch` serves it back through the layer's authenticated-media path (`resolveMedia`).
 * So the layer really encrypts on write and hash-verifies on read — the store holds
 * ciphertext, exactly what the contract asserts.
 */
/**
 * Invite-policy-scoped fake client. The room's `m.room.power_levels` lives in a
 * mutable record, and `sendStateEvent` writes back into it — so a read after a
 * write sees what was actually stored, rather than what the test hoped for.
 *
 * The fake also AUTHORIZES, because on this layer the refusal is the
 * homeserver's: it rejects a power-levels write from below `state_default` with
 * an M_FORBIDDEN-shaped error, which is what the real server sends and what the
 * layer's error translation turns into a Forbidden.
 */
export function makeWebInvitePolicyHarness(): InvitePolicyHarness {
  const STATE_DEFAULT = 50;
  const rooms = new Map<string, Room>();
  let content: Record<string, unknown> = {};

  const makeRoom = (id: string): Room =>
    ({
      roomId: id,
      getLiveTimeline: () => ({
        getState: () => ({
          getStateEvents: (type: string) =>
            type === "m.room.power_levels" ? { getContent: () => content } : null,
        }),
      }),
    }) as unknown as Room;

  const client = {
    getUserId: () => ME,
    baseUrl: "https://chat.agency.gov",
    getRoom: (id: string) => rooms.get(id) ?? null,
    sendStateEvent: (_roomId: string, _type: string, next: Record<string, unknown>) => {
      const users = (content.users ?? {}) as Record<string, number>;
      const mine = users[ME] ?? (content.users_default as number | undefined) ?? 0;
      if (mine < STATE_DEFAULT) {
        // MatrixError-shaped, as the SDK throws it: an Error carrying errcode +
        // httpStatus, which is what the layer's classification reads.
        return Promise.reject(
          Object.assign(new Error("M_FORBIDDEN: You don't have permission"), {
            errcode: "M_FORBIDDEN",
            httpStatus: 403,
          }),
        );
      }
      content = next;
      return Promise.resolve({ event_id: "$pl" });
    },
  };
  const sdk = client as unknown as MatrixClient;
  const layer = new WebDataLayer({ createClient: () => sdk });
  const internal = layer as unknown as { client: MatrixClient | null; session: SessionDTO | null };
  internal.client = sdk;
  internal.session = WEB_SESSION;

  return {
    layer,
    seedRoom: (roomId, { invite, ownLevel }) => {
      rooms.set(roomId, makeRoom(roomId));
      content = {
        users_default: 0,
        state_default: STATE_DEFAULT,
        users: { [ME]: ownLevel },
        events: {},
        redact: 50,
        invite,
      };
    },
  };
}
