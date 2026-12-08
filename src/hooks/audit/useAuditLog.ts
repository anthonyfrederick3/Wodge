import { useQuery } from "@tanstack/react-query";
import type { AuditEntryDTO } from "@chat/contracts/audit";
import { useDataLayer } from "../../data/data-layer-context";
import { QUERY_KEYS, STALE_TIMES } from "../../lib/query";

/** How many audit entries to fetch for the viewer. */
const AUDIT_PAGE_LIMIT = 100;

/**
 * Read the audit log, newest-first. Pass a `roomId` to scope to one room, or
 * `null` for the whole-session log. Invalidated via `QUERY_KEYS.auditLog` on
 * `audit.emitted`, so an open viewer reflects a just-recorded action.
 *
 * On the web layer the log is the current session's in-memory entries (IL-4 —
 * nothing at rest); a fresh sign-in starts empty.
 */
export function useAuditLog(roomId: string | null, enabled = true) {
  const dataLayer = useDataLayer();
  return useQuery<AuditEntryDTO[]>({
    queryKey: QUERY_KEYS.auditLog(roomId),
    queryFn: async () => {
      const page = await dataLayer.getAuditLog(roomId, null, AUDIT_PAGE_LIMIT);
      return page.items;
    },
    enabled,
    staleTime: STALE_TIMES.detail,
  });
}
