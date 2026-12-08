import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";
import { useMyUserId } from "../auth/useSession";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";
import {
  CHANNEL_SECTIONS_TYPE,
  type ChannelSectionsStore,
  createCategory,
  renameCategory,
  deleteCategory,
  reorderCategories,
  assign,
  unassign,
} from "../../lib/channelSections";
import { decodeStore } from "../../lib/channelSectionsStore";
import { createChannelSectionsWriter } from "../../lib/channelSectionsWriter";

/**
 * The signed-in account's channel-sections state (user-defined categories +
 * room→category assignments), read from global account data and mutated through
 * a race-safe writer.
 *
 * Account-SCOPED cache key: the query lives under
 * `["channelSections", <userId>]` so a same-browser sign-out → sign-in never
 * serves one account's categories to the next. The central router invalidates
 * the bare `["channelSections"]` prefix on `account_data.updated`, which
 * prefix-matches this key, so a second device's write (arriving through sync)
 * refreshes the sidebar live.
 *
 * Writes are optimistic (patch the account-scoped cache, then let the router's
 * post-write invalidation reconcile with the server) and funnel through
 * {@link createChannelSectionsWriter}, which debounces, does a fresh
 * read-modify-write per attempt, and fences every attempt against the LIVE
 * account id (via the ref below) so a mid-flight account switch cannot write
 * one user's categories into another's account data.
 */
export function useChannelSections() {
  const layer = useDataLayer();
  const queryClient = useQueryClient();
  const userId = useMyUserId(); // sync, cached current-user id (string | null)
  const [error, setError] = useState<unknown>(null);

  // Ref so the writer fences against the LIVE account, not one captured when the
  // writer was created (which outlives an account switch).
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  // Account-scoped query key (spec: category state must not bleed across accounts).
  const key = [...QUERY_KEYS.channelSections, userId ?? "anon"] as const;

  const query = useQuery({
    queryKey: key,
    queryFn: () => layer.getGlobalAccountData(CHANNEL_SECTIONS_TYPE, userId ?? undefined),
    enabled: Boolean(userId),
    staleTime: STALE_TIMES.list,
  });

  const decoded = useMemo(() => decodeStore(query.data ?? null), [query.data]);

  const writer = useMemo(
    () =>
      createChannelSectionsWriter({
        read: () =>
          layer.getGlobalAccountData(CHANNEL_SECTIONS_TYPE, userIdRef.current ?? undefined),
        write: (content, expectedUserId) =>
          layer.setGlobalAccountData(CHANNEL_SECTIONS_TYPE, content, expectedUserId ?? undefined),
        currentUserId: () => userIdRef.current ?? null,
        onError: (e) => {
          setError(e);
        },
      }),
    [layer],
  );

  function run(fn: (s: ChannelSectionsStore) => ChannelSectionsStore): void {
    if (decoded.readOnly || !userId) return;
    setError(null);
    // Optimistic patch of the account-scoped cache; router invalidation
    // reconciles with the server once the writer persists.
    queryClient.setQueryData(key, (prev: unknown) => {
      const cur = decodeStore(prev ?? null);
      return { ...cur.unknown, ...fn(cur.store) };
    });
    void writer.enqueue(fn).catch(() => {
      /* failure is surfaced via the writer's onError → setError */
    });
  }

  return {
    store: decoded.store,
    readOnly: decoded.readOnly,
    error,
    createCategory: (name: string) => {
      // Generate the id ONCE, outside the mutation closure, so the optimistic
      // id and the persisted id are the same value.
      const id = crypto.randomUUID();
      run((s) => createCategory(s, id, name));
    },
    renameCategory: (id: string, name: string) => {
      run((s) => renameCategory(s, id, name));
    },
    deleteCategory: (id: string) => {
      run((s) => deleteCategory(s, id));
    },
    reorderCategories: (orderedIds: string[]) => {
      run((s) => reorderCategories(s, orderedIds));
    },
    assign: (roomId: string, categoryId: string) => {
      run((s) => assign(s, roomId, categoryId));
    },
    unassign: (roomId: string) => {
      run((s) => unassign(s, roomId));
    },
  };
}
