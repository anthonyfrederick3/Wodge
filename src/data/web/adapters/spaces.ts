import { type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import type { SpaceChildRefDTO, SpaceDTO, SpaceRoomDTO } from "@chat/contracts/dtos/spaces";
import {
  hasCreateEvent,
  liveState,
  readStateContent,
  roomAvatarMxc,
  roomAvatarUrl,
} from "./room-state";
import { powerLevelsToDto } from "./members";
import { canManageSpace } from "../../../lib/rbac";

/** The shape `client.getRoomHierarchy` resolves to (kept local to avoid a deep import). */
export type RoomHierarchy = Awaited<ReturnType<MatrixClient["getRoomHierarchy"]>>;
/** The (possibly paginated, accumulated) hierarchy room entries. */
export type HierarchyRooms = RoomHierarchy["rooms"];

/** A room is a Space when it's a loaded `m.space`-type create room. */
export function isSpace(room: Room): boolean {
  // Guard isSpaceRoom (calls getType()) on partial/invite rooms with no create
  // event — no create event → not a space, and no SDK log noise.
  return hasCreateEvent(room) && room.isSpaceRoom();
}

/** Map a Space `Room` into the contract-shaped `SpaceDTO`. */
export function spaceToDto(room: Room, client: MatrixClient | null): SpaceDTO {
  const topic = readStateContent<{ topic?: string }>(room, "m.room.topic")?.topic;
  const avatarUrl = roomAvatarUrl(room, client);
  const avatarMxc = roomAvatarMxc(room);
  return {
    id: room.roomId,
    name: room.name || room.roomId,
    ...(typeof topic === "string" ? { topic } : {}),
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    ...(avatarMxc !== undefined ? { avatarMxc } : {}),
    childCount: activeChildEvents(room).length,
    canManage: canManageSpace(powerLevelsToDto(room, client)),
  };
}

/**
 * Resolve a Space's immediate children (rooms + sub-spaces) for `getSpaceTree`.
 * Each child's display fields come from the local room when we have it; children
 * we haven't joined fall back to the id and the "room" kind.
 */
export function spaceChildRefs(room: Room, client: MatrixClient | null): SpaceChildRefDTO[] {
  const refs: SpaceChildRefDTO[] = [];
  for (const event of activeChildEvents(room)) {
    const childId = event.getStateKey();
    if (childId === undefined || childId.length === 0) continue;
    const child = client?.getRoom(childId) ?? null;
    const avatarUrl = child ? roomAvatarUrl(child, client) : undefined;
    refs.push({
      id: childId,
      // Empty name → fall back to the id (the ?? keeps the || off a nullable).
      name: (child?.name ?? "") || childId,
      kind: child && isSpace(child) ? "space" : "room",
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
      suggested: event.getContent<{ suggested?: unknown }>().suggested === true,
    });
  }
  return refs;
}

/**
 * Map a room-hierarchy response into `SpaceRoomDTO`s for a space's direct
 * children. The space itself is dropped; `suggested` comes from the space's own
 * `children_state` (the `m.space.child` relations), `joined` from whether the
 * local store has the child as a joined room, and name/topic/avatar/member-count
 * from the hierarchy entry (so unjoined rooms still render real metadata).
 */
export function hierarchyToSpaceRooms(
  rooms: HierarchyRooms,
  spaceId: string,
  client: MatrixClient,
): SpaceRoomDTO[] {
  const space = rooms.find((r) => r.room_id === spaceId);
  const suggestedById = new Map<string, boolean>();
  for (const rel of space?.children_state ?? []) {
    suggestedById.set(rel.state_key, rel.content.suggested === true);
  }
  return rooms
    .filter((r) => r.room_id !== spaceId)
    .map((r) => {
      const avatar =
        r.avatar_url !== undefined
          ? (client.mxcUrlToHttp(r.avatar_url, 96, 96, "crop") ?? undefined)
          : undefined;
      const roomType: string = r.room_type ?? "";
      const membership = client.getRoom(r.room_id)?.getMyMembership() ?? "";
      return {
        id: r.room_id,
        // Real name from the hierarchy; fall back to the id (not the alias).
        name: (r.name ?? "") || r.room_id,
        ...(r.topic !== undefined ? { topic: r.topic } : {}),
        ...(avatar !== undefined ? { avatarUrl: avatar } : {}),
        // Raw mxc for IL-4-clean blob display (the UI fetches it authenticated via
        // MediaAvatar). `avatarUrl` above is an unauthenticated HTTPS URL that
        // 401s on authenticated-media servers, so consumers must prefer this.
        ...(r.avatar_url !== undefined && r.avatar_url.length > 0
          ? { avatarMxc: r.avatar_url }
          : {}),
        memberCount: r.num_joined_members,
        suggested: suggestedById.get(r.room_id) ?? false,
        joined: membership === "join",
        isSpace: roomType === "m.space",
      };
    });
}

/**
 * A Space's active `m.space.child` state events — one per child, keyed by the
 * child room id. An entry whose content has no `via` is a *removed* child
 * (tombstone), so it's filtered out.
 */
function activeChildEvents(room: Room): MatrixEvent[] {
  const events = liveState(room)?.getStateEvents("m.space.child") ?? [];
  return events.filter((e) => {
    const via = e.getContent<{ via?: unknown }>().via;
    return Array.isArray(via) && via.length > 0;
  });
}
