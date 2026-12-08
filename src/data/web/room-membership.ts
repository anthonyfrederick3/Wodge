import type { MatrixClient, Room } from "matrix-js-sdk";
import { KnownMembership } from "matrix-js-sdk";

// Pure membership / read-receipt helpers over an SDK Room, extracted from
// WebDataLayer to keep that file focused (all structural-guarded for the minimal
// test fakes each caller drives).

/**
 * True when the current user is joined to the SDK room. Intentionally excludes
 * invite/leave/ban memberships: joined rooms surface in the rail, while invites
 * are listed separately by `listInvites`. Test stubs without the membership APIs
 * are treated as joined.
 */
export function isJoinedRoom(room: Room, client: MatrixClient): boolean {
  const maybeRoom = room as Room & {
    getMyMembership?: () => string | null;
    hasMembershipState?: (userId: string, membership: string) => boolean;
  };
  // KnownMembership.Join is the string "join"; read it as a string so the
  // comparison stays clear of the SDK's loose Membership union (otherwise
  // no-unsafe-enum-comparison fires on === against the enum).
  const joined: string = KnownMembership.Join;
  if (typeof maybeRoom.getMyMembership === "function") {
    return maybeRoom.getMyMembership() === joined;
  }
  const userId = client.getUserId();
  if (userId && typeof maybeRoom.hasMembershipState === "function") {
    return maybeRoom.hasMembershipState(userId, joined);
  }
  return true;
}

/**
 * True when the current user has a pending invite to the SDK room. The mirror of
 * `isJoinedRoom` for the invite membership — drives `listInvites`. Test stubs
 * without `getMyMembership` are treated as not-invited (they default to joined).
 */
export function isInvitedRoom(room: Room): boolean {
  const maybeRoom = room as Room & { getMyMembership?: () => string | null };
  const invited: string = KnownMembership.Invite;
  if (typeof maybeRoom.getMyMembership === "function") {
    return maybeRoom.getMyMembership() === invited;
  }
  return false;
}

/**
 * Event id the user has read up to in `room` (the persisted, non-synthetic
 * receipt), or null. Guarded for test stubs lacking the read-receipt API.
 */
export function readUpTo(room: Room, userId: string): string | null {
  const maybeRoom = room as Room & {
    getEventReadUpTo?: (userId: string, ignoreSynthesized?: boolean) => string | null;
  };
  if (typeof maybeRoom.getEventReadUpTo !== "function") return null;
  return maybeRoom.getEventReadUpTo(userId, true) ?? null;
}

/**
 * The user who DM-invited us to `room`, or undefined if it isn't a DM we were
 * invited to. The SDK preserves this across our join (via the invite's
 * prev_content), so it identifies a joined DM even when `m.direct` doesn't.
 * Guarded for test stubs lacking the API.
 */
export function dmInviterOf(room: Room): string | undefined {
  const maybeRoom = room as Room & { getDMInviter?: () => string | undefined };
  return typeof maybeRoom.getDMInviter === "function" ? maybeRoom.getDMInviter() : undefined;
}
