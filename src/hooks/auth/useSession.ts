import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { useDataLayer } from "../../data/data-layer-context";
import { useLogger } from "../../lib/log-context";
import { clearMediaBlobCache } from "../media/media-blob-cache";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

/**
 * Read the current session. Returns `null` while signed out, the `SessionDTO`
 * otherwise. Re-fetches when the central event router invalidates the
 * session query (on `session.state` events from the data layer).
 *
 * `staleTime: detail` keeps the session "fresh" for 30s — the conservative
 * default for identity-shape data. Most of the freshness work is event-driven
 * anyway; the staleTime is just a backstop for the first paint.
 */
export function useSession() {
  const dataLayer = useDataLayer();
  return useQuery<SessionDTO | null>({
    queryKey: QUERY_KEYS.session,
    queryFn: () => dataLayer.currentSession(),
    staleTime: STALE_TIMES.detail,
  });
}

/**
 * The signed-in user's id, or `null` when signed out — a thin read over
 * {@link useSession} that the many "is this me?" gates share (moderation
 * self-checks, "you" badges) instead of each re-deriving
 * `session.data?.userId ?? null`.
 */
export function useMyUserId(): string | null {
  return useSession().data?.userId ?? null;
}

/**
 * Mutation that calls the data layer's logout. Sets the session cache to
 * `null` optimistically so the UI flips immediately, then invalidates so the
 * next read pulls the canonical state from the data layer.
 */
export function useLogout() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation({
    mutationFn: () => {
      logger.info({ event: "logout.attempt", module: "hooks/auth/useSession" }, "Logout attempt");
      return dataLayer.logout();
    },
    onSuccess: () => {
      logger.info({ event: "logout.success", module: "hooks/auth/useSession" }, "Logout succeeded");
      // Drop any in-memory media blobs so a next sign-in (without a reload)
      // can't read this user's avatars. Reload would clear them anyway (IL-4).
      clearMediaBlobCache();
      // Purge the query cache the same way: everything in it (rooms,
      // timelines, devices, search, …) is account-scoped, and TanStack serves
      // cached data synchronously while refetching — without this, a next
      // sign-in on the same browser (possibly another user) briefly reads this
      // user's data. Two exceptions stay: `session` and `connection` are
      // singletons the app writes via setQueryData (removing an actively
      // observed entry detaches its observers, freezing useSession /
      // useConnectionStatus), and neither holds account content — session is
      // nulled just below, connection is transport state.
      queryClient.removeQueries({
        predicate: (query) => {
          const family = query.queryKey[0];
          return family !== "session" && family !== "connection";
        },
      });
      // Re-seed the session entry as an explicit null so the UI flips to the
      // login screen immediately instead of flashing a loading state.
      queryClient.setQueryData<SessionDTO | null>(QUERY_KEYS.session, null);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: QUERY_KEYS.session }),
  });
}
