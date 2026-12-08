import { useMutation, useQuery } from "@tanstack/react-query";
import type { TypingDTO } from "@chat/contracts/dtos/typing";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS } from "../../lib/query";

/**
 * A room's live typing state. The query is invalidated by the central event
 * router on every `typing.changed` (see installDataLayerEventHandlers), so it
 * re-reads via `getTyping` as `m.typing` ephemeral events arrive.
 *
 * Returns the raw contract list — self included. The UI filters its own user
 * id out at render time (the DTO deliberately excludes nobody).
 */
export function useTyping(roomId: string | null): { userIds: string[]; updatedTs: number } {
  const dataLayer = useDataLayer();
  const query = useQuery<TypingDTO>({
    queryKey: roomId === null ? ["typing", null] : QUERY_KEYS.typing(roomId),
    queryFn: () => {
      if (roomId === null) {
        throw new Error("unreachable: useTyping invoked with null id");
      }
      return dataLayer.getTyping(roomId);
    },
    enabled: roomId !== null,
  });
  return { userIds: query.data?.userIds ?? [], updatedTs: query.data?.updatedTs ?? 0 };
}

/**
 * Publish the current user's typing notice. A thin mutation over
 * `setTyping` — throttling lives in the Composer (it re-sends `true` while
 * the user types and sends `false` on stop/send), not here.
 */
export function useSendTyping(roomId: string | null) {
  const dataLayer = useDataLayer();
  return useMutation({
    // Fired on keystrokes; a failed typing notice is ephemeral by nature and
    // must not toast (the user didn't initiate a durable action).
    meta: { suppressErrorToast: true },
    mutationFn: (typing: boolean) => {
      if (roomId === null) return Promise.resolve();
      return dataLayer.setTyping(roomId, typing);
    },
  });
}
