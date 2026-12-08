import { useQuery } from "@tanstack/react-query";
import type { EventByType } from "@chat/contracts/events";
import { QUERY_KEYS } from "../../lib/query";

/** The latest connection state, as carried by the `session.state` event. */
export type ConnectionStatus = EventByType<"session.state">;

// Before the first sync transition arrives we report "connecting" rather than
// guessing "online" — a banner that briefly says "Connecting…" on boot is
// honest; one that claims "online" and then flips to "offline" is jarring.
const INITIAL: ConnectionStatus = { type: "session.state", state: "connecting" };

/**
 * Read the live connection state. There is no fetch: the central event router
 * in `lib/query.ts` is the sole subscriber to `session.state` and writes the
 * value into the cache via `setQueryData`. This hook just observes that cache
 * entry, so the component never touches the data layer directly.
 */
export function useConnectionStatus(): ConnectionStatus {
  const { data } = useQuery({
    queryKey: QUERY_KEYS.connection,
    // Never actually runs (initialData is fresh forever); present only because
    // useQuery requires a queryFn. Returns the initial value as a safety net.
    queryFn: () => INITIAL,
    initialData: INITIAL,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return data;
}
