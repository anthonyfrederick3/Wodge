import type { RoomFilter } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS } from "../../lib/query";
import { useLocalList } from "./useLocalList";

/**
 * Read the user's room list from the active data layer — a single-pass local
 * read (see `useLocalList` / the data-layer contract). Filter is part of the
 * cache key so distinct call sites (DMs vs unread) keep their own entry; the
 * central router prefix-invalidates `["rooms"]` on room updates.
 */
export function useRooms(filter: RoomFilter = {}) {
  const dataLayer = useDataLayer();
  return useLocalList([...QUERY_KEYS.rooms, filter], () => dataLayer.listRooms(filter));
}
