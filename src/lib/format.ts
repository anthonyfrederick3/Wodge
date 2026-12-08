/**
 * Small presentational formatting helpers. Live in a plain `.ts` lib (not a
 * component file) so they can be shared without tripping the
 * `react-refresh/only-export-components` rule.
 */

import type { SpaceRoomDTO } from "@chat/contracts/dtos/spaces";

/** "1 member" / "N members" with correct pluralization. */
export function memberCount(n: number): string {
  return `${String(n)} ${n === 1 ? "member" : "members"}`;
}

/**
 * Case-insensitive filter of named items by a search string. An empty/whitespace
 * filter returns the list unchanged. Shared by the rail's room and DM lists.
 */
export function filterByName<T extends { name: string }>(items: T[], filter: string): T[] {
  const q = filter.trim().toLowerCase();
  return q ? items.filter((item) => item.name.toLowerCase().includes(q)) : items;
}

/**
 * Split a comma/whitespace-separated invite field into a clean id list (blanks
 * dropped). Shared by the room- and space-creation forms; the data layer
 * qualifies bare localparts to the home domain.
 */
export function parseInviteList(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Discovery sort for a space's joinable children: suggested first, then
 * alphabetical. Shared by the "rooms you can join" and "sub-spaces you can join"
 * sections so they order identically.
 */
export function sortForDiscovery(a: SpaceRoomDTO, b: SpaceRoomDTO): number {
  return Number(b.suggested) - Number(a.suggested) || a.name.localeCompare(b.name);
}
