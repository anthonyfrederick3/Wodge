import { EventType, type ICreateRoomOpts, type MatrixClient, type Room } from "matrix-js-sdk";
import { domainOf, roomAliasLocalpartFromName } from "../../lib/matrix-ids";
import { isForbiddenError } from "./matrix-error";
import { isAliasConflictError, translateActionError } from "./sdk-errors";

// Room-creation helpers extracted from WebDataLayer (god-file split): create a
// room translating failures, and the hidden-unique-alias suffix-retry used when
// making / flipping a room public. Pure functions.

/** How many fresh alias suffixes to try before giving up on the alias. */
export const MAX_ALIAS_ATTEMPTS = 3;

/** createRoom, translating any failure into a clean DataLayerError. */
export async function createRoomOrThrow(
  client: MatrixClient,
  options: ICreateRoomOpts,
): Promise<string> {
  try {
    const { room_id: roomId } = await client.createRoom(options);
    return roomId;
  } catch (err) {
    throw translateActionError(err, "create this room");
  }
}

/**
 * Create a public room with a hidden unique alias (`#name-<suffix>:server`).
 * Regenerate the suffix and retry on a collision (`M_ROOM_IN_USE`); with a
 * high-entropy suffix a collision is astronomically unlikely, so in practice
 * every public room on an alias-permitting server gets one (after
 * `MAX_ALIAS_ATTEMPTS` collisions we give up and create without an alias rather
 * than fail). Also fall back to no alias on a *deterministic* refusal
 * (`M_FORBIDDEN`) or when the name yields no safe localpart — but never on an
 * ambiguous network/unknown failure, where the first create may already have
 * succeeded server-side and a second attempt would duplicate the room (that
 * error is surfaced instead).
 */
export async function createPublicRoomWithAlias(
  client: MatrixClient,
  options: ICreateRoomOpts,
  name: string,
): Promise<string> {
  for (let attempt = 0; attempt < MAX_ALIAS_ATTEMPTS; attempt++) {
    const aliasLocalpart = roomAliasLocalpartFromName(name);
    if (aliasLocalpart === undefined) break; // no safe alias-prefix chars
    try {
      const { room_id: roomId } = await client.createRoom({
        ...options,
        room_alias_name: aliasLocalpart,
      });
      return roomId;
    } catch (err) {
      if (isAliasConflictError(err)) continue; // alias taken → new suffix, retry
      if (isForbiddenError(err)) break; // server refuses alias creation → create without one
      // Anything else (network/timeout/5xx/unknown) is ambiguous: the room may
      // have been created server-side even though the response was lost, so do
      // NOT issue a second create — that could duplicate the room. Surface it.
      throw translateActionError(err, "create this room");
    }
  }
  return createRoomOrThrow(client, options);
}

/**
 * Best-effort: give an existing room a hidden unique canonical alias
 * (`#name-<suffix>:server`) when it lacks one, so a room flipped to public has a
 * stable shareable handle even on homeservers that restrict directory listing.
 * Mirrors `createPublicRoomWithAlias`' suffix-retry, but registers the alias on
 * an *existing* room (`createAlias` + a canonical-alias state event). Never
 * throws — the visibility change is the meaningful part; the alias is a bonus,
 * and a lost response can't duplicate the room (it already exists), so unknown
 * failures are swallowed rather than surfaced.
 */
export async function ensurePublicRoomAlias(
  client: MatrixClient,
  room: Room,
  name: string,
): Promise<void> {
  if (room.getCanonicalAlias()) return; // already has a shareable handle
  const domain = domainOf(client.getUserId() ?? "");
  if (domain === "") return;
  for (let attempt = 0; attempt < MAX_ALIAS_ATTEMPTS; attempt++) {
    const localpart = roomAliasLocalpartFromName(name);
    if (localpart === undefined) return; // no safe alias-prefix chars
    const alias = `#${localpart}:${domain}`;
    try {
      await client.createAlias(alias, room.roomId);
    } catch (err) {
      if (isAliasConflictError(err)) continue; // alias taken → fresh suffix, retry
      return; // forbidden / ambiguous → best-effort give up (no duplicate risk)
    }
    // Promote to canonical so it surfaces as the room's address (best-effort).
    try {
      await client.sendStateEvent(room.roomId, EventType.RoomCanonicalAlias, { alias }, "");
    } catch {
      // The alias exists even if we couldn't mark it canonical.
    }
    return;
  }
}
