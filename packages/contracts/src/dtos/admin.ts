/**
 * Friendly RBAC names mapped onto Matrix power levels:
 * - `member`    → 0
 * - `moderator` → 50
 * - `admin`     → 100
 *
 * Custom levels in between exist on the wire but are surfaced to the UI as
 * the role they're closest to (rounding down). Admin UIs that need exact
 * levels read `MemberDTO.powerLevel`.
 */
export type RoleLevel = "member" | "moderator" | "admin";

/**
 * Presence as the homeserver reports it. The UI uses this for the small dot
 * next to a member avatar.
 */
export type PresenceStatus = "online" | "unavailable" | "offline";

/**
 * A room member view as returned by `listMembers`.
 */
export interface MemberDTO {
  userId: string;
  displayName: string;
  avatarUrl?: string;
  /**
   * Raw `mxc://` avatar URI, for IL-4-clean blob display (fetch → object URL, no
   * browser disk cache). Prefer this over `avatarUrl` where present.
   */
  avatarMxc?: string;
  /** Raw Matrix power level for this user in this room. */
  powerLevel: number;
  role: RoleLevel;
  presence: PresenceStatus;
  /** Unix milliseconds; absent if presence is not reported. */
  lastActiveTs?: number;
}

/**
 * A person found by `searchUsers`, offered as a suggestion while someone types
 * into an invite or new-DM field. Not room-scoped (no power level or presence).
 */
export interface UserSearchResultDTO {
  userId: string;
  /** The display name, or the user id's localpart when the account has none. */
  displayName: string;
  /** Raw `mxc://` avatar URI, when the account has one. */
  avatarMxc?: string;
}

/**
 * Power-level state for a room, as returned by `getPowerLevels`.
 *
 * `events` and `users` mirror Matrix's `m.room.power_levels` event but use
 * string keys for ergonomics on the JS side.
 */
export interface PowerLevelsDTO {
  /** Floor for users without an explicit per-user override. */
  defaultUserLevel: number;
  /** Per-action minimum levels (e.g. `m.room.message`, `m.room.redaction`). */
  events: Record<string, number>;
  /**
   * Level required to send a state event `events` does not name (Matrix
   * `state_default`, spec default 50). Populated because the alternative is
   * every gate assuming 50: a room that raises it gets controls whose writes
   * the homeserver refuses, and one that lowers it hides controls its members
   * are entitled to. `levelFor` is the one place that combines this with
   * `events`; callers ask it rather than reading either field.
   */
  stateDefault: number;
  /** Explicit overrides per user id. */
  users: Record<string, number>;
  /**
   * Level required to redact *other* users' events (Matrix `redact`, default
   * 50). Redacting your own message never needs this. Always populated — the
   * layer fills the spec default when the power-levels event omits it.
   */
  redact: number;
  /**
   * Level required to invite someone into this room (Matrix `invite`). The
   * HOMESERVER enforces it, so this is a read of the room's real policy, not a
   * client-side convention — every other Matrix client honours the same field.
   * Matrix spec default 0 when the event omits it; always populated — the layer
   * fills the spec default.
   */
  invite: number;
  /** Convenience: the current user's effective level in this room. */
  ownLevel: number;
}

/**
 * One account as the Synapse Admin API reports it (`listUsers` — M8 server
 * admin, model A: the signed-in user's OWN token, which must belong to a
 * server admin). Distinct from `MemberDTO` (a room-scoped view).
 */
export interface AdminUserDTO {
  userId: string;
  displayName: string | null;
  /** Server-admin flag on the ACCOUNT (not a room power level). */
  isServerAdmin: boolean;
  deactivated: boolean;
}

/**
 * A server-admin PATCH of one account (the Synapse Admin API v2 user PUT). Only
 * the fields present are changed; a profile field is CLEARED with an empty
 * string — `displayName: ""` removes the display name, `avatarUrl: ""` removes
 * the avatar. At least one field should be set.
 */
export interface AdminUserUpdate {
  /** Grant (`true`) or revoke (`false`) the account's server-admin flag. */
  admin?: boolean;
  /** Set the display name; `""` clears it. */
  displayName?: string;
  /** Set the avatar `mxc://` URI; `""` clears it. */
  avatarUrl?: string;
}

/**
 * One room as the Synapse Admin API reports it (`listAllRooms` — M8 server
 * admin): org-wide oversight, INCLUDING rooms the admin is not a member of.
 * Distinct from `RoomDTO` (the member's own view via sync).
 */
export interface AdminRoomDTO {
  roomId: string;
  name: string | null;
  /** Members currently joined (server-wide count, not just local). */
  joinedMembers: number;
  encrypted: boolean;
  /** Listed in the public room directory. */
  isPublic: boolean;
  isSpace: boolean;
  creator: string | null;
}
