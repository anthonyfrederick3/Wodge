import {
  ClientEvent,
  EventType,
  KnownMembership,
  RoomEvent,
  type MatrixClient,
  type Room,
} from "matrix-js-sdk";
import { isNotFoundError } from "./matrix-error";

// KnownMembership.Invite is the string "invite"; read as a string so the ===
// comparison stays clear of the SDK's loose Membership union.
const INVITE: string = KnownMembership.Invite;

/**
 * Auto-accept incoming direct-message invites.
 *
 * A Matrix DM is a single room shared by both users: the initiator creates it
 * and invites the other, who must *join* to participate. There's no "accept DM"
 * step in the UX (a DM should just appear), so an un-joined invite leaves the
 * recipient unable to post — and because `createDm` only reuses rooms recorded
 * in `m.direct`, the recipient starting their own DM spawns a second, one-sided
 * room (the "1 member, messages don't cross" bug).
 *
 * This joins DM invites automatically and records the room in our own
 * `m.direct` so it's recognized as the same DM (and dedups future `createDm`).
 * Non-DM room invites are left untouched for an explicit accept flow later.
 *
 * Returns a detach function; call it on logout to unbind the listeners.
 */
export function wireDmAutoAccept(client: MatrixClient): () => void {
  // Each invite fires both ClientEvent.Room and RoomEvent.MyMembership, often
  // repeatedly across syncs. Attempt each room at most once per session so we
  // don't spam joinRoom — and so a join that fails (e.g. a stale invite that
  // 404s) isn't retried on every event.
  const attempted = new Set<string>();
  const handle = (room: Room): void => {
    if (attempted.has(room.roomId)) return;
    if (room.getMyMembership() !== INVITE || room.getDMInviter() === undefined) return;
    attempted.add(room.roomId);
    void acceptDmInvite(client, room);
  };
  // Invites already present from the first sync (e.g. attaching post-sync).
  for (const room of client.getRooms()) handle(room);
  // Invites that arrive while online: a new invite adds a Room (ClientEvent.Room)
  // and flips our membership (RoomEvent.MyMembership, re-emitted on the client).
  const onRoom = (room: Room): void => {
    handle(room);
  };
  const onMyMembership = (room: Room): void => {
    handle(room);
  };
  client.on(ClientEvent.Room, onRoom);
  client.on(RoomEvent.MyMembership, onMyMembership);
  return () => {
    client.off(ClientEvent.Room, onRoom);
    client.off(RoomEvent.MyMembership, onMyMembership);
  };
}

/**
 * Join `room` if it's a pending DM invite, then record it in `m.direct`. A no-op
 * for anything that isn't a DM invite. Exported for direct testing.
 */
export async function acceptDmInvite(client: MatrixClient, room: Room): Promise<void> {
  if (room.getMyMembership() !== INVITE) return;
  // getDMInviter returns the inviter's id only when this invite was flagged
  // is_direct — i.e. a DM. Plain room invites return undefined and are skipped.
  const inviter = room.getDMInviter();
  if (inviter === undefined) return;
  try {
    await client.joinRoom(room.roomId);
  } catch (err) {
    // A stale invite whose room is gone server-side 404s on every login. Self-
    // heal by rejecting/forgetting it so it stops recurring — but ONLY on
    // M_NOT_FOUND/404, so a transient or offline error never discards a still-
    // valid invite. Other failures aren't retried this session (wireDmAutoAccept
    // marks the room attempted before calling); a fresh session's scan re-tries.
    if (isNotFoundError(err)) await forgetDeadInvite(client, room.roomId);
    return;
  }
  try {
    await recordDirect(client, inviter, room.roomId);
  } catch {
    // We're joined (the DM works), but flagging it in m.direct failed. The
    // invite path won't retry (membership is no longer "invite"); instead
    // createDm reconciles by matching the joined room's DM inviter and healing
    // m.direct, so no duplicate is created. Swallow so this fire-and-forget
    // never surfaces an unhandled rejection.
  }
}

/**
 * Reject + forget a dead invite so a gone room stops resurfacing on every login.
 * Best-effort: leave rejects the invite, forget drops it from the local store;
 * both are swallowed since this is fire-and-forget self-healing.
 */
async function forgetDeadInvite(client: MatrixClient, roomId: string): Promise<void> {
  try {
    await client.leave(roomId);
  } catch {
    // The room may already be gone server-side; forget below still clears it.
  }
  try {
    await client.forget(roomId);
  } catch {
    // Nothing more we can do; the dedup Set keeps it from retrying this session.
  }
}

/** Add `roomId` under `userId` in `m.direct` if not already present. */
async function recordDirect(client: MatrixClient, userId: string, roomId: string): Promise<void> {
  const direct =
    client.getAccountData(EventType.Direct)?.getContent<Record<string, string[]>>() ?? {};
  const ids = direct[userId] ?? [];
  if (ids.includes(roomId)) return;
  await client.setAccountData(EventType.Direct, { ...direct, [userId]: [...ids, roomId] });
}
