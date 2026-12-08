import type { RoomDTO } from "@chat/contracts/dtos/rooms";

// Room-DTO builders extracted from WebDataLayer (god-file split): the
// before-cursor resolver + minimal fallback DTOs for a just-created
// room/DM the local store has not surfaced yet. Pure functions.

/**
 * Resolve a `before` cursor (event id) to an index in the sorted timeline
 * array. `null` means "from the most recent event" — returns `items.length`
 * so the caller's slice produces the latest page. An unknown event id is
 * treated the same way; rejecting it would force the UI to recover from a
 * stale cursor for what's a benign user-facing case (paginating into a
 * room whose state has shifted).
 */
export function resolveBeforeIndex(
  items: readonly { id: string }[],
  before: string | null,
): number {
  if (before === null) return items.length;
  const idx = items.findIndex((e) => e.id === before);
  return idx < 0 ? items.length : idx;
}

/**
 * Fallback DTO for a just-created DM the local store hasn't surfaced yet. The
 * canonical state arrives via sync and overwrites this on the next listRooms /
 * getRoom; this only needs to be good enough to navigate into the room.
 */
export function minimalDmDto(roomId: string, userId: string): RoomDTO {
  return {
    id: roomId,
    name: userId,
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: true,
    isSpace: false,
    joinRule: "invite",
    encryption: { kind: "off" },
    powerLevel: 100,
    lastActivityTs: Date.now(),
  };
}

/** Fallback DTO for a just-created room the local store hasn't surfaced yet. */
export function minimalRoomDto(roomId: string, name: string): RoomDTO {
  return {
    id: roomId,
    name,
    memberCount: 1,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    joinRule: "invite",
    encryption: { kind: "off" },
    powerLevel: 100,
    lastActivityTs: Date.now(),
  };
}
