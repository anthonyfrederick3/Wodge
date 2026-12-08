import { useQuery } from "@tanstack/react-query";
import { useDataLayer } from "../../data/data-layer-context";

const RENEW_BEFORE_MS = 30_000;
const MIN_INTERVAL_MS = 30_000;
const FALLBACK_INTERVAL_MS = 4 * 60_000;

/**
 * Establishes the git-forge session — the gateway sets an HttpOnly ticket cookie
 * on the FORGE origin that the embedded Forgejo iframe then carries — before the
 * iframe loads, and keeps it warm. `forgeOrigin` (validated + isolation-checked by
 * resolveForgeOrigin) gates the whole thing: `null` means no usable forge tier, so
 * nothing is minted and no bearer leaves.
 */
export function useForgeSession(forgeOrigin: string | null) {
  const dataLayer = useDataLayer();
  return useQuery({
    queryKey: ["forge-session", forgeOrigin],
    queryFn: () => {
      if (forgeOrigin === null) throw new Error("forge origin not configured");
      return dataLayer.forgeSession(forgeOrigin);
    },
    enabled: forgeOrigin !== null,
    staleTime: 0,
    // Renew from the session's OWN expiry (30s early), not a fixed guess that
    // breaks if the ticket TTL is short — and keep renewing in a background tab so
    // the cookie never lapses under an open forge.
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data === undefined) return FALLBACK_INTERVAL_MS;
      return Math.max(MIN_INTERVAL_MS, data.expiresAt - Date.now() - RENEW_BEFORE_MS);
    },
    refetchIntervalInBackground: true,
    // A rejected Matrix token or an unsupported platform will not fix itself.
    retry: (count, error) => {
      const code = (error as { code?: unknown }).code;
      if (code === "NotAuthenticated" || code === "Unsupported") return false;
      return count < 1;
    },
  });
}
