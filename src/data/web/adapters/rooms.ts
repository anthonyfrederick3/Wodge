import { EventType, type MatrixClient, type Room } from "matrix-js-sdk";
import type { EncryptionDTO, RoomDTO, RoomInviteDTO } from "@chat/contracts/dtos/rooms";
import { hasCreateEvent, liveState, readStateContent, roomAvatarMxc } from "./room-state";
import { powerLevelsToDto } from "./members";
import { isSpace } from "./spaces";
import { readJoinRule } from "./room-detail";

/**
 * Map a `matrix-js-sdk` `Room` into the contract-shaped `RoomDTO` the UI
 * consumes. Reads only the fields that exist on the local sync state — no
 * network calls.
 *
 * Several fields are placeholders in this first cut and refined in
 * follow-up chunks:
 *   - `powerLevel` requires reading the room's `m.room.power_levels` for
 *     the current user.
 *   - `unread.*` uses `getUnreadNotificationCount` where present and falls
 *     back to 0; deeper unread handling lands with the timeline chunk.
 */
export function roomToDto(room: Room, client: MatrixClient | null): RoomDTO {
  return {
    id: room.roomId,
    name: room.name || room.roomId,
    ...includeIfDefined("topic", extractTopic(room)),
    ...includeIfDefined("avatarUrl", extractAvatarUrl(room, client)),
    ...includeIfDefined("avatarMxc", roomAvatarMxc(room)),
    memberCount: room.getJoinedMemberCount(),
    unread: extractUnread(room),
    isDm: isDirectRoom(client, room.roomId),
    // Guard isSpaceRoom: it calls getType(), which the SDK's global logger warns
    // about ("does not have an m.room.create event") for invite/partial rooms
    // surfaced mid-sync. No create event → not a space, and no noise.
    isSpace: hasCreateEvent(room) && room.isSpaceRoom(),
    joinRule: readJoinRule(room),
    encryption: extractEncryption(room),
    // The current user's effective power level in this room (drives the manage
    // affordances). Read from m.room.power_levels via the shared adapter.
    powerLevel: powerLevelsToDto(room, client).ownLevel,
    lastActivityTs: room.getLastActiveTimestamp(),
  };
}

/**
 * Map an invited (not-yet-joined) `matrix-js-sdk` `Room` into a `RoomInviteDTO`.
 * Invite rooms expose only stripped state, so this reads the inviter from our
 * own `m.room.member` invite event (its sender) — falling back to the SDK's DM
 * inviter for `is_direct` invites — and resolves the inviter's display name from
 * the stripped membership state when present.
 */
export function roomToInviteDto(room: Room, client: MatrixClient | null): RoomInviteDTO {
  const dmInviter = room.getDMInviter();
  const inviterId = dmInviter ?? inviterOf(room, client);
  const inviterName = inviterId !== undefined ? room.getMember(inviterId)?.name : undefined;
  return {
    roomId: room.roomId,
    name: room.name || room.roomId,
    // is_direct invites report a DM inviter; plain room invites do not.
    isDm: dmInviter !== undefined,
    // Space invites must accept into the rail, not a RoomView (best-effort from
    // the invite's stripped create event).
    isSpace: isSpace(room),
    ...includeIfDefined("inviterId", inviterId),
    ...includeIfDefined("inviterName", inviterName),
    ...includeIfDefined("avatarUrl", extractAvatarUrl(room, client)),
    ...includeIfDefined("avatarMxc", roomAvatarMxc(room)),
  };
}

/** The sender of our own `m.room.member` invite event — i.e. who invited us. */
function inviterOf(room: Room, client: MatrixClient | null): string | undefined {
  const myUserId = client?.getUserId();
  if (!myUserId) return undefined;
  const memberEvent = liveState(room)?.getStateEvents(EventType.RoomMember, myUserId);
  return memberEvent?.getSender() ?? undefined;
}

/** Helper to omit optional fields when undefined (exactOptionalPropertyTypes). */
function includeIfDefined<K extends string, V>(
  key: K,
  value: V | undefined,
): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

/**
 * A room is a DM if it appears in the current user's `m.direct` account data,
 * which maps each partner user id to the room ids shared with them.
 */
function isDirectRoom(client: MatrixClient | null, roomId: string): boolean {
  // `getAccountData` is always present on a real MatrixClient; the typeof guard
  // tolerates the partial client stubs used in tests.
  if (!client || typeof client.getAccountData !== "function") return false;
  const content = client.getAccountData(EventType.Direct)?.getContent<Record<string, string[]>>();
  if (!content) return false;
  return Object.values(content).some((ids) => Array.isArray(ids) && ids.includes(roomId));
}

function extractTopic(room: Room): string | undefined {
  const topic = readStateContent<{ topic?: string }>(room, "m.room.topic")?.topic;
  return typeof topic === "string" ? topic : undefined;
}

function extractAvatarUrl(room: Room, client: MatrixClient | null): string | undefined {
  if (!client) return undefined;
  // Synapse-style HTTPS conversion of the `mxc://` URL. 96×96 is a
  // reasonable avatar size for list rows; consumers can crop further.
  const baseUrl = client.baseUrl;
  const url = room.getAvatarUrl(baseUrl, 96, 96, "crop", false);
  return url ?? undefined;
}

function extractEncryption(room: Room): EncryptionDTO {
  const algorithm = readStateContent<{ algorithm?: string }>(room, "m.room.encryption")?.algorithm;
  return typeof algorithm === "string" ? { kind: "e2ee", algorithm } : { kind: "off" };
}

interface RoomWithMaybeUnread {
  getRoomUnreadNotificationCount?: (kind?: "total" | "highlight") => number;
}

function extractUnread(room: Room): { total: number; highlight: number; notification: number } {
  const maybe = room as Room & RoomWithMaybeUnread;
  if (typeof maybe.getRoomUnreadNotificationCount === "function") {
    return {
      total: maybe.getRoomUnreadNotificationCount("total"),
      highlight: maybe.getRoomUnreadNotificationCount("highlight"),
      notification: maybe.getRoomUnreadNotificationCount("total"),
    };
  }
  return { total: 0, highlight: 0, notification: 0 };
}
