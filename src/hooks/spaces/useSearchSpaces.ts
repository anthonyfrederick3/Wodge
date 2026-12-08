import { useDirectorySearch } from "../search/useDirectorySearch";

/**
 * Search the public **space** directory. Thin wrapper over
 * {@link useDirectorySearch} for the spaces kind — the counterpart to
 * {@link useSearchRooms}, which deliberately excludes spaces.
 */
export function useSearchSpaces(query: string) {
  return useDirectorySearch("spaces", query);
}
