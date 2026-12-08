import { EventType, type IPublicRoomsChunkRoom, type MatrixClient, type Room } from "matrix-js-sdk";
import type { PublicRoomDTO } from "@chat/contracts/dtos/rooms";
import type { SpaceRoomDTO } from "@chat/contracts/dtos/spaces";
import { readStateContent } from "./adapters/room-state";
import { hierarchyToSpaceRooms, isSpace } from "./adapters/spaces";
import { isJoinedRoom } from "./room-membership";

// Public-directory helpers extracted from WebDataLayer (god-file split): mapping
// homeserver + local rooms/spaces into PublicRoomDTOs, term matching, and the
// supplementary space-hierarchy discovery merge. Pure functions.

/** Map a public-directory chunk room into the contract-shaped PublicRoomDTO. */
export function publicRoomToDto(r: IPublicRoomsChunkRoom, client: MatrixClient): PublicRoomDTO {
  const avatar =
    r.avatar_url !== undefined
      ? (client.mxcUrlToHttp(r.avatar_url, 96, 96, "crop") ?? undefined)
      : undefined;
  // Display name: the set name, else the room id. Do not fall back to the alias:
  // generated public-room aliases are internal join handles, not UI labels.
  // A `||` chain
  // (empty name must fall through) — written as a helper to satisfy lint.
  const displayName = (): string => {
    if (r.name) return r.name;
    return r.room_id;
  };
  return {
    id: r.room_id,
    name: displayName(),
    ...(r.topic !== undefined ? { topic: r.topic } : {}),
    ...(r.canonical_alias !== undefined ? { alias: r.canonical_alias } : {}),
    memberCount: r.num_joined_members,
    ...(avatar !== undefined ? { avatarUrl: avatar } : {}),
  };
}

export function publicRoomMatchesTerm(r: IPublicRoomsChunkRoom, term: string): boolean {
  const needle = term.toLocaleLowerCase();
  return [r.name, r.topic, r.canonical_alias, r.room_id].some((value) =>
    value?.toLocaleLowerCase().includes(needle),
  );
}

export function localPublicDirectoryItems(
  client: MatrixClient,
  term: string,
  kind: "rooms" | "spaces",
  locallyPublicRoomIds: ReadonlySet<string>,
): PublicRoomDTO[] {
  const maybeClient = client as MatrixClient & { getRooms?: () => Room[] };
  if (typeof maybeClient.getRooms !== "function") return [];
  const wantsSpace = kind === "spaces";
  return maybeClient
    .getRooms()
    .filter((room) => isJoinedRoom(room, client))
    .filter((room) => isSpace(room) === wantsSpace)
    .filter((room) => locallyPublicRoomIds.has(room.roomId) || readRoomJoinRule(room) === "public")
    .map((room) => localPublicRoomToDto(room, client))
    .filter((room) => publicDirectoryItemMatchesTerm(room, term));
}

export function localPublicRoomToDto(room: Room, client: MatrixClient): PublicRoomDTO {
  const topic = readStateContent<{ topic?: string }>(room, EventType.RoomTopic)?.topic;
  // Cast to an optional-method shape (not `Room & …`, which keeps them required)
  // so the `?.` guards are meaningful for partial room fakes in tests.
  const maybeRoom = room as unknown as {
    getAvatarUrl?: Room["getAvatarUrl"];
    getCanonicalAlias?: Room["getCanonicalAlias"];
    getJoinedMemberCount?: Room["getJoinedMemberCount"];
  };
  const canonicalAlias = maybeRoom.getCanonicalAlias?.();
  const avatarUrl = maybeRoom.getAvatarUrl?.(client.baseUrl, 96, 96, "crop", false) ?? undefined;
  return {
    id: room.roomId,
    name: room.name || room.roomId,
    ...(typeof topic === "string" ? { topic } : {}),
    ...(canonicalAlias ? { alias: canonicalAlias } : {}),
    memberCount: maybeRoom.getJoinedMemberCount?.() ?? 0,
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
  };
}

export async function localSpaceChildDirectoryItems(
  client: MatrixClient,
  term: string,
  limit: number,
): Promise<PublicRoomDTO[]> {
  if (term === "") return [];
  const maybeClient = client as MatrixClient & {
    getRooms?: () => Room[];
    getRoomHierarchy?: MatrixClient["getRoomHierarchy"];
  };
  if (
    typeof maybeClient.getRooms !== "function" ||
    typeof maybeClient.getRoomHierarchy !== "function"
  ) {
    return [];
  }
  const items: PublicRoomDTO[] = [];
  const spaces = maybeClient
    .getRooms()
    .filter((room) => isJoinedRoom(room, client) && isSpace(room));
  for (const space of spaces) {
    let from: string | undefined;
    try {
      do {
        const page = await maybeClient.getRoomHierarchy(space.roomId, 50, 1, false, from);
        const children = hierarchyToSpaceRooms(page.rooms, space.roomId, client);
        for (const child of children) {
          if (child.isSpace || child.joined) continue;
          const item = spaceRoomToPublicRoomDto(child);
          if (publicDirectoryItemMatchesTerm(item, term)) items.push(item);
          if (items.length >= limit) return mergePublicDirectoryItems(items, [], limit);
        }
        from = page.next_batch;
      } while (from !== undefined);
    } catch {
      // Supplementary discovery only. A failing/inaccessible space hierarchy
      // should not break the global public-directory search.
    }
  }
  return mergePublicDirectoryItems(items, [], limit);
}

export function spaceRoomToPublicRoomDto(room: SpaceRoomDTO): PublicRoomDTO {
  return {
    id: room.id,
    name: room.name,
    ...(room.topic !== undefined ? { topic: room.topic } : {}),
    ...(room.avatarUrl !== undefined ? { avatarUrl: room.avatarUrl } : {}),
    memberCount: room.memberCount,
  };
}

export function readRoomJoinRule(room: Room): string | undefined {
  const value = readStateContent<{ join_rule?: unknown }>(room, EventType.RoomJoinRules)?.join_rule;
  return typeof value === "string" ? value : undefined;
}

export function publicDirectoryItemMatchesTerm(room: PublicRoomDTO, term: string): boolean {
  if (term === "") return true;
  const needle = term.toLocaleLowerCase();
  return [room.name, room.topic, room.alias, room.id].some((value) =>
    value?.toLocaleLowerCase().includes(needle),
  );
}

export function mergePublicDirectoryItems(
  primary: PublicRoomDTO[],
  secondary: PublicRoomDTO[],
  limit: number,
): PublicRoomDTO[] {
  const seen = new Set<string>();
  const merged: PublicRoomDTO[] = [];
  for (const item of [...primary, ...secondary]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
    if (merged.length >= limit) break;
  }
  return merged;
}
