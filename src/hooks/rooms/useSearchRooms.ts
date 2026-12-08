import { useDirectorySearch } from "../search/useDirectorySearch";

/**
 * Search the public room directory. Thin wrapper over {@link useDirectorySearch}
 * for the rooms kind (the search box discovers rooms instead of blindly joining
 * an alias that may not exist).
 */
export function useSearchRooms(query: string) {
  return useDirectorySearch("rooms", query);
}
