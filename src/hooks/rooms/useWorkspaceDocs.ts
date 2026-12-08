import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkspaceDocDTO } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";
import { isServiceInRoom } from "../../lib/room-service";

/**
 * Every workspace document this account can see — owned and shared alike.
 *
 * NOT room-scoped: a document is a user-owned object, so this is the corpus behind
 * the Workspace hub. Invalidated on `workspace.updated`, which the data layer emits
 * for any create/save/share/rename.
 */
export function useWorkspaceDocs(enabled = true) {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();

  useEffect(() => {
    return dataLayer.subscribe("workspace.updated", () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.workspaceDocs });
    });
  }, [dataLayer, queryClient]);

  return useQuery<WorkspaceDocDTO[]>({
    queryKey: QUERY_KEYS.workspaceDocs,
    queryFn: () => dataLayer.listWorkspaceDocs(),
    enabled,
    staleTime: STALE_TIMES.list,
    // `workspace.updated` only fires for THIS client's own mutations — documents
    // live in the gateway, not the Matrix timeline, so there is no sync signal when
    // someone else shares one with you. Refetching on focus is what closes that gap.
    // Access itself never goes stale: every open and save re-authorises at the
    // gateway, so the worst case here is a list that is briefly incomplete, never
    // one that grants something it should not.
    refetchOnWindowFocus: true,
  });
}

const ROOM_REFRESH_MS = 15_000;

/** Documents shared into one room — the room's view of the same corpus. */
export function useWorkspaceDocsForRoom(roomId: string | null, serviceUserId?: string) {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (roomId === null) return;
    return dataLayer.subscribe("workspace.updated", () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.workspaceRoom(roomId) });
    });
  }, [dataLayer, queryClient, roomId]);

  return useQuery<WorkspaceDocDTO[]>({
    queryKey: roomId === null ? ["workspace", "room", null] : QUERY_KEYS.workspaceRoom(roomId),
    queryFn: async () => {
      if (roomId === null) throw new Error("unreachable: useWorkspaceDocsForRoom with null id");
      if (
        serviceUserId !== undefined &&
        !(await isServiceInRoom(dataLayer, roomId, serviceUserId))
      ) {
        return [];
      }
      return dataLayer.listWorkspaceDocsForRoom(roomId);
    },
    enabled: roomId !== null,
    staleTime: STALE_TIMES.list,
    refetchOnWindowFocus: true,
    refetchInterval: ROOM_REFRESH_MS,
  });
}
