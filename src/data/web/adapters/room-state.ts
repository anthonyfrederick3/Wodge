import {
  EventTimeline,
  EventType,
  type IContent,
  type MatrixClient,
  type Room,
} from "matrix-js-sdk";

/**
 * The room's forward (current) state. `undefined` for a partial/invite room
 * whose state hasn't loaded — callers must null-walk. Shared by the room
 * adapters so the `getLiveTimeline().getState(FORWARDS)` incantation lives in
 * one place.
 */
export function liveState(room: Room) {
  return room.getLiveTimeline().getState(EventTimeline.FORWARDS);
}

/**
 * Read a single state event's content by `type` (+ optional state key), or
 * `undefined` when the event (or the room's state) is absent. Collapses the
 * repeated `liveState(room)?.getStateEvents(type, "")?.getContent<T>()` walk.
 */
// Thin typed pass-through to the SDK's own generic `getContent<T>`: the caller
// names the expected content shape, so the single-use T is intentional (same
// design as getContent itself).
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export function readStateContent<T extends IContent>(
  room: Room,
  type: string,
  stateKey = "",
): T | undefined {
  return liveState(room)?.getStateEvents(type, stateKey)?.getContent<T>();
}

/**
 * Whether the room's `m.room.create` state is loaded. Real joined rooms have it;
 * partial/invite rooms surfaced mid-sync may not — guarding `isSpaceRoom()`
 * (which calls `getType()`) on those avoids an SDK log warning.
 */
export function hasCreateEvent(room: Room): boolean {
  return liveState(room)?.getStateEvents(EventType.RoomCreate, "") != null;
}

/** The room/space avatar as an HTTPS URL (96×96 crop), or undefined. */
export function roomAvatarUrl(room: Room, client: MatrixClient | null): string | undefined {
  if (!client) return undefined;
  const url = room.getAvatarUrl(client.baseUrl, 96, 96, "crop", false);
  return url ?? undefined;
}

/** The room/space avatar as a raw `mxc://` URI (from `m.room.avatar`), or undefined. */
export function roomAvatarMxc(room: Room): string | undefined {
  const url = readStateContent<{ url?: string }>(room, "m.room.avatar")?.url;
  return typeof url === "string" && url.length > 0 ? url : undefined;
}
