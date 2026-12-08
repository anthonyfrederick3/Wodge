import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useDataLayer } from "../../data/data-layer-context";

/** Wait for typing to settle before hitting `.well-known`/`/login` on a remote host. */
const DISCOVERY_DEBOUNCE_MS = 500;

/**
 * Homeserver discovery for the auth UI (`discoverHomeserver`): which login
 * methods the ENTERED server actually supports, and its SSO identity providers
 * (per-IdP buttons). Debounced against keystrokes; cached per server string so
 * flipping between fields doesn't re-probe. `enabled: false` (e.g. the
 * deployment doesn't allow SSO, so nothing consumes the result) skips the
 * network entirely.
 *
 * Consumers must treat a FAILED/absent discovery as "unknown" and fall back to
 * the deployment config — a server that blocks `/login` reads or a transient
 * network error must not lock users out of a configured sign-in method.
 */
export function useServerInfo(server: string, enabled: boolean) {
  const dataLayer = useDataLayer();
  const [settled, setSettled] = useState(server.trim());

  const trimmed = server.trim();
  useEffect(() => {
    const timer = setTimeout(() => {
      setSettled(trimmed);
    }, DISCOVERY_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [trimmed]);

  return useQuery({
    queryKey: ["serverInfo", settled],
    queryFn: () => dataLayer.discoverHomeserver(settled),
    enabled: enabled && settled.length > 0,
    staleTime: 5 * 60_000,
    retry: false,
  });
}
