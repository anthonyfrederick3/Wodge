import type { MemberDTO, PowerLevelsDTO, RoleLevel } from "@chat/contracts/dtos/admin";
import type { RoomDetailDTO, RoomDTO } from "@chat/contracts/dtos/rooms";

/** Matrix default state-event power level when a room doesn't override it. */
export const STATE_DEFAULT_LEVEL = 50;

/** Moderator threshold — the floor for "manages something" affordances. */
export const MANAGER_LEVEL = 50;

/** Admin threshold — the top of the friendly role bands. */
export const ADMIN_LEVEL = 100;

/**
 * Required power level to send a given state event: the room's `events` override
 * or, failing that, the room's OWN `state_default` — not a hardcoded 50. Shared
 * by the settings-edit gates, `canManageSpace` and `canSetInvitePolicy`, so a
 * room that customises the threshold gates every one of them correctly instead
 * of showing controls the homeserver refuses (or hiding ones it would allow).
 */
export function levelFor(pl: PowerLevelsDTO, event: string): number {
  return pl.events[event] ?? pl.stateDefault;
}

/**
 * Map a raw Matrix power level onto a friendly role, rounding down to the
 * nearest band: >=100 → admin, >=50 → moderator, else member. Shared by the
 * Web members adapter and the InMemory layer so both classify roles identically.
 */
export function roleForLevel(level: number): RoleLevel {
  if (level >= ADMIN_LEVEL) return "admin";
  if (level >= MANAGER_LEVEL) return "moderator";
  return "member";
}

/**
 * Whether the current user can moderate `member`: they outrank them and it's
 * not themselves. Shared by the room-info panel and the space members list so
 * the "show the manage menu" rule lives in one place.
 */
export function canModerate(ownLevel: number, member: MemberDTO, myUserId: string | null): boolean {
  return member.userId !== myUserId && ownLevel >= MANAGER_LEVEL && member.powerLevel < ownLevel;
}

/**
 * Whether the current user can manage `room` — i.e. they're at least a
 * moderator. Rooms have no single "manage" state event (unlike a space's
 * `m.space.child`), so the moderator threshold is the gate. Shared by the Shell
 * Manage toggle and the manage console so "is this manageable" lives in one
 * place and the button can't disagree with the list it opens.
 */
export function canManageRoom(room: RoomDTO): boolean {
  return room.powerLevel >= MANAGER_LEVEL;
}

/**
 * Whether the current user can perform space-management actions (invite, add /
 * remove rooms, edit space settings) — i.e. they meet the level required to set
 * the space's `m.space.child` state. Shared by the space actions menu and the
 * manage console so the gate is identical everywhere, not only at one entry
 * point. The homeserver is the final authority; this just hides controls the
 * user plainly can't use.
 */
export function canManageSpace(pl: PowerLevelsDTO | undefined): boolean {
  if (!pl) return false;
  return pl.ownLevel >= levelFor(pl, "m.space.child");
}

/**
 * Whether the current user can invite into this room — Matrix's
 * `m.room.power_levels.invite`, which the homeserver enforces. Not a
 * convention: an invite below this level is refused server-side, so an
 * always-failing Invite control would just read as broken.
 */
export function canInvite(pl: PowerLevelsDTO | undefined): boolean {
  if (!pl) return false;
  return pl.ownLevel >= pl.invite;
}

/**
 * Whether the current user can CHANGE who may invite. TWO checks, per the
 * room-version authorization rules — the same pair `WebDataLayer.canEnableBoards`
 * applies. Being able to send `m.room.power_levels` is necessary but not
 * sufficient: changing a key additionally requires its CURRENT value to be
 * within your own level, so a moderator cannot lower an admins-only room to
 * "anyone". The NEW value is checked per option at the call site, which offers
 * only the levels the caller can actually write.
 *
 * `levelFor` reads the room's own `state_default`, so a room that raises or
 * lowers the bar for state events is judged against ITS threshold rather than
 * the spec's 50 — the case that made this gate disagree with the homeserver in
 * both directions. The homeserver stays the authority; this only keeps a
 * control that plainly cannot work out of view.
 */
export function canSetInvitePolicy(pl: PowerLevelsDTO | undefined): boolean {
  if (!pl) return false;
  return pl.ownLevel >= levelFor(pl, "m.room.power_levels") && pl.invite <= pl.ownLevel;
}

/** Text/visibility state events the room settings form writes. */
const EDIT_STATE_EVENTS = ["m.room.name", "m.room.topic", "m.room.join_rules"];

/**
 * What the viewer may actually CHANGE about a room.
 *
 * ONE derivation, read by the room info panel (to decide whether the "Manage
 * room" entry exists at all) AND by the manage surface (to decide which blocks
 * render). Two separate gates would eventually disagree, and both directions are
 * bad: an entry that opens onto nothing, or a block the entry never leads to.
 *
 * The homeserver stays the final authority — a denied write still rejects with
 * Forbidden — but this keeps controls that plainly cannot work out of view.
 */
export interface RoomPowers {
  /** Name / description / visibility: the text settings the form writes. */
  settings: boolean;
  /**
   * The room's image. Gated SEPARATELY from the text settings: a room can set
   * `m.room.avatar` higher than name/topic, and an all-or-nothing gate would hide
   * the whole editor from someone who can rename the room but not reskin it.
   */
  avatar: boolean;
  /** Turn E2EE on — only in a room that isn't already encrypted (it is one-way). */
  encryption: boolean;
  /** Rewrite `m.room.power_levels.invite` — the two-check rule above. */
  invitePolicy: boolean;
  /** Bans + the audit log: the room's record of itself, admin-only. */
  administration: boolean;
  /** Any of the above — the gate on the "Manage room" entry. */
  any: boolean;
}

/** Derive {@link RoomPowers}. `room` decides the encryption gate alone. */
export function roomPowersFor(
  pl: PowerLevelsDTO | undefined,
  room: RoomDetailDTO | undefined,
): RoomPowers {
  const settings =
    pl !== undefined && EDIT_STATE_EVENTS.every((event) => pl.ownLevel >= levelFor(pl, event));
  const avatar = pl !== undefined && pl.ownLevel >= levelFor(pl, "m.room.avatar");
  // Gated on the ROOM as well as the level: encryption can be turned on but
  // never off, so in a room that already has it the control could only ever be
  // refused.
  const encryption =
    pl !== undefined &&
    room !== undefined &&
    room.encryption.kind !== "e2ee" &&
    pl.ownLevel >= levelFor(pl, "m.room.encryption");
  const invitePolicy = canSetInvitePolicy(pl);
  const administration = pl !== undefined && pl.ownLevel >= ADMIN_LEVEL;
  return {
    settings,
    avatar,
    encryption,
    invitePolicy,
    administration,
    any: settings || avatar || encryption || invitePolicy || administration,
  };
}
