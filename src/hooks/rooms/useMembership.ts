import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Page } from "@chat/contracts/dtos/page";
import type { RoomDTO, RoomInviteDTO } from "@chat/contracts/dtos/rooms";
import type { SpaceDTO } from "@chat/contracts/dtos/spaces";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS } from "../../lib/query";

/**
 * Join a room by id or alias. Returns the joined `RoomDTO` (callers navigate to
 * `room.id` on success). No optimistic patch — the data layer emits room.updated
 * and the central router refreshes the room list.
 */
export function useJoinRoom() {
  const dataLayer = useDataLayer();
  return useMutation({
    // RoomSearch renders join failures inline per result, so skip the global toast.
    meta: { suppressErrorToast: true },
    mutationFn: ({ idOrAlias }: { idOrAlias: string }): Promise<RoomDTO> =>
      dataLayer.joinRoom(idOrAlias),
  });
}

/**
 * Leave a room. Idempotent at the data layer; emits room.removed so the list
 * drops it. Callers typically navigate back to the list on success.
 */
export function useLeaveRoom() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ roomId }: { roomId: string }) => dataLayer.leaveRoom(roomId),
    onMutate: async ({ roomId }) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: QUERY_KEYS.rooms }),
        queryClient.cancelQueries({ queryKey: QUERY_KEYS.invites }),
        queryClient.cancelQueries({ queryKey: QUERY_KEYS.spaces }),
      ]);
      const roomPages = queryClient.getQueriesData<Page<RoomDTO>>({
        queryKey: QUERY_KEYS.rooms,
      });
      const invites = queryClient.getQueryData<RoomInviteDTO[]>(QUERY_KEYS.invites);
      const spaces = queryClient.getQueriesData<Page<SpaceDTO>>({
        queryKey: QUERY_KEYS.spaces,
      });
      queryClient.setQueriesData<Page<RoomDTO>>({ queryKey: QUERY_KEYS.rooms }, (page) =>
        removePageItem(page, roomId),
      );
      queryClient.setQueryData<RoomInviteDTO[]>(QUERY_KEYS.invites, (items) =>
        items?.filter((invite) => invite.roomId !== roomId),
      );
      queryClient.setQueriesData<Page<SpaceDTO>>({ queryKey: QUERY_KEYS.spaces }, (page) =>
        removePageItem(page, roomId),
      );
      return { roomPages, invites, spaces };
    },
    onError: (_error, _vars, snapshot) => {
      for (const [key, data] of snapshot?.roomPages ?? []) {
        queryClient.setQueryData(key, data);
      }
      queryClient.setQueryData(QUERY_KEYS.invites, snapshot?.invites);
      for (const [key, data] of snapshot?.spaces ?? []) {
        queryClient.setQueryData(key, data);
      }
    },
    onSettled: (_data, _error, { roomId }) => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.rooms });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.invites });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.spaces });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.room(roomId) });
    },
  });
}

function removePageItem<T extends { id: string }>(page: Page<T> | undefined, id: string) {
  if (page === undefined) return page;
  return { ...page, items: page.items.filter((item) => item.id !== id) };
}

/**
 * Decline a pending invite — the same leaveRoom call, but the invites surface
 * renders failures inline per row, so suppress the global error toast (mirrors
 * useJoinRoom, the accept side). On success room.removed drops the invite.
 */
export function useDeclineInvite() {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: ({ roomId }: { roomId: string }) => dataLayer.leaveRoom(roomId),
  });
}

/**
 * Invite a user (by id or bare localpart) to a room or space. Bound to one
 * room/space. No optimistic patch — the data layer emits room.updated and the
 * router refreshes the member list. Failures render inline, so the global toast
 * is suppressed.
 */
export function useInviteUser(roomId: string) {
  const dataLayer = useDataLayer();
  return useMutation({
    meta: { suppressErrorToast: true },
    mutationFn: (userId: string): Promise<void> => dataLayer.inviteUser(roomId, userId),
  });
}
