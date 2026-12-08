import { KnownMembership, type MatrixClient, type Room, type RoomMember } from "matrix-js-sdk";
import type { MemberDTO, PowerLevelsDTO, PresenceStatus } from "@chat/contracts/dtos/admin";
import { localpartOf } from "../../../lib/matrix-ids";
import { roleForLevel } from "../../../lib/rbac";
import { readStateContent } from "./room-state";

/**
 * Map the SDK's free-form presence string onto the contract's `PresenceStatus`.
 * Anything we don't recognize (or absence of a User object) is reported as
 * "offline" — the conservative default for the avatar dot.
 */
function presenceFor(client: MatrixClient | null, userId: string): PresenceStatus {
  const user = client?.getUser(userId);
  switch (user?.presence) {
    case "online":
      return "online";
    case "unavailable":
      return "unavailable";
    default:
      return "offline";
  }
}

/**
 * The user's last-active timestamp in Unix ms, or undefined if presence isn't
 * reported. The SDK gives `lastActiveAgo` (ms-since-active, sampled at
 * `lastPresenceTs`); subtracting reconstructs the absolute instant without
 * reading the wall clock.
 */
function lastActiveTsFor(client: MatrixClient | null, userId: string): number | undefined {
  const user = client?.getUser(userId);
  if (!user?.lastPresenceTs || !Number.isFinite(user.lastActiveAgo)) return undefined;
  return user.lastPresenceTs - user.lastActiveAgo;
}

/** Map one `RoomMember` into the contract-shaped `MemberDTO`. */
export function memberToDto(member: RoomMember, client: MatrixClient | null): MemberDTO {
  const userId = member.userId;
  const avatarUrl =
    client === null
      ? undefined
      : (member.getAvatarUrl(client.baseUrl, 96, 96, "crop", false, false) ?? undefined);
  // Raw mxc for IL-4-clean blob display — independent of the client (it's read
  // straight from the member's m.room.member state, not resolved to a URL).
  const avatarMxc = member.getMxcAvatarUrl() ?? undefined;
  const lastActiveTs = lastActiveTsFor(client, userId);
  return {
    userId,
    // rawDisplayName is the actual set display name (empty if none). Prefer it;
    // fall back to the userId localpart rather than member.name, which itself
    // returns the full userId when unset — defeating a friendly fallback.
    displayName: member.rawDisplayName || localpartOf(userId),
    ...(avatarUrl === undefined ? {} : { avatarUrl }),
    ...(avatarMxc === undefined ? {} : { avatarMxc }),
    powerLevel: member.powerLevel,
    role: roleForLevel(member.powerLevel),
    presence: presenceFor(client, userId),
    ...(lastActiveTs === undefined ? {} : { lastActiveTs }),
  };
}

/**
 * All joined members of a room, mapped to DTOs and sorted highest-power first,
 * then alphabetically by display name — the order the member list renders in.
 */
export function membersToDtos(room: Room, client: MatrixClient | null): MemberDTO[] {
  return room
    .getJoinedMembers()
    .map((m) => memberToDto(m, client))
    .sort((a, b) => b.powerLevel - a.powerLevel || a.displayName.localeCompare(b.displayName));
}

/** Banned members of a room, mapped to DTOs and sorted by display name. */
export function bannedMembersToDtos(room: Room, client: MatrixClient | null): MemberDTO[] {
  return room
    .getMembersWithMembership(KnownMembership.Ban)
    .map((m) => memberToDto(m, client))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

interface PowerLevelsContent {
  users_default?: number;
  events?: Record<string, number>;
  users?: Record<string, number>;
  redact?: number;
  invite?: number;
  state_default?: number;
}

/**
 * Read the room's `m.room.power_levels` state into a `PowerLevelsDTO`.
 * `ownLevel` is the current user's effective level (explicit override, else the
 * default). A room with no power-levels event yields the Matrix defaults
 * (everyone at 0).
 */
export function powerLevelsToDto(room: Room, client: MatrixClient | null): PowerLevelsDTO {
  const content = readStateContent<PowerLevelsContent>(room, "m.room.power_levels") ?? {};
  const defaultUserLevel = content.users_default ?? 0;
  const users = content.users ?? {};
  const myUserId = client?.getUserId() ?? null;
  const ownLevel =
    myUserId !== null && myUserId in users
      ? (users[myUserId] ?? defaultUserLevel)
      : defaultUserLevel;
  return {
    defaultUserLevel,
    // Copied, not aliased. `content` is the SDK's live state-event content, so
    // handing these maps out would let any caller mutate the room's moderation
    // model in the client's own store — and would make a read-mutate-read
    // comparison compare an object with itself.
    events: { ...(content.events ?? {}) },
    // Matrix spec default for `state_default` is 50 when the event omits it.
    // Surfaced rather than assumed at the call sites: a room that customises it
    // is exactly where a hardcoded 50 gates the UI against the wrong threshold.
    stateDefault: content.state_default ?? 50,
    users: { ...users },
    // Matrix spec default for `redact` is 50 when the event omits it.
    redact: content.redact ?? 50,
    // …and 0 for `invite`, which is why a room nobody has configured lets any
    // member invite. Filled here rather than at the call sites so the DTO is
    // always populated and no consumer has to re-derive the spec default.
    invite: content.invite ?? 0,
    ownLevel,
  };
}
