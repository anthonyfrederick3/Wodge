import { type MatrixClient, type Room } from "matrix-js-sdk";
import type { RoomDetailDTO, RoomDTO } from "@chat/contracts/dtos/rooms";
import { readStateContent } from "./room-state";
import { roomToDto } from "./rooms";

type JoinRule = RoomDetailDTO["joinRule"];
type HistoryVisibility = RoomDetailDTO["historyVisibility"];

const JOIN_RULES: ReadonlySet<JoinRule> = new Set(["public", "invite", "knock", "restricted"]);
const HISTORY_VISIBILITIES: ReadonlySet<HistoryVisibility> = new Set([
  "shared",
  "joined",
  "invited",
  "world_readable",
]);

/**
 * Map a `matrix-js-sdk` `Room` into the `RoomDetailDTO` that `getRoom`
 * returns. Extends the list-row `RoomDTO` with the detail-only fields
 * (`joinRule`, `historyVisibility`, `canonicalAlias`, `spaceIds`).
 *
 * `spaceIds` is left empty in this first cut — space-hierarchy resolution
 * lands with `getSpaceTree`. The shape is correct (`string[]`); only the
 * data is deferred.
 */
export function roomToDetailDto(room: Room, client: MatrixClient | null): RoomDetailDTO {
  const base: RoomDTO = roomToDto(room, client);
  const canonicalAlias = readCanonicalAlias(room);
  return {
    ...base,
    joinRule: readJoinRule(room),
    historyVisibility: readHistoryVisibility(room),
    ...(canonicalAlias === undefined ? {} : { canonicalAlias }),
    spaceIds: [],
  };
}

export function readJoinRule(room: Room): JoinRule {
  const value = readStateContent<{ join_rule?: unknown }>(room, "m.room.join_rules")?.join_rule;
  return typeof value === "string" && (JOIN_RULES as Set<string>).has(value)
    ? (value as JoinRule)
    : // Conservative default. A room with no join_rules event is unusual on a
      // working homeserver; treating it as invite-only is the safer fallback
      // than claiming "public".
      "invite";
}

function readHistoryVisibility(room: Room): HistoryVisibility {
  const value = readStateContent<{ history_visibility?: unknown }>(
    room,
    "m.room.history_visibility",
  )?.history_visibility;
  return typeof value === "string" && (HISTORY_VISIBILITIES as Set<string>).has(value)
    ? (value as HistoryVisibility)
    : "shared";
}

function readCanonicalAlias(room: Room): string | undefined {
  const value = readStateContent<{ alias?: unknown }>(room, "m.room.canonical_alias")?.alias;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
