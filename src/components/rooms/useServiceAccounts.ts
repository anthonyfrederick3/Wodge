import { useMemo } from "react";
import { serviceAccountIds } from "../../lib/addons";
import { useRuntimeConfig } from "../../lib/config-context";

/**
 * The configured service-account MXIDs for the active deployment.
 *
 * A service account is the Matrix identity a *service* (the jam relay, the
 * design gateway) signs in as so it can read a room's state — it is NOT a
 * person. Every user-facing member surface reads the set through THIS hook, so
 * they all subtract exactly the same accounts the same way: the People roster,
 * the participant counts, the presence dots (which only ever render on member
 * rows), the ceremony rosters. Filter one surface by hand and the definition
 * drifts — a service counted as a person on the posture chip while it is hidden
 * from the roster below it. One derivation keeps every surface honest at once.
 *
 * Memoised on the two ids rather than the config object: `serviceAccountIds`
 * builds a fresh Set each call, and a new reference every render would defeat
 * the `useMemo`s that consume this set as a dependency (e.g. the aggregated
 * members filter). The reference changes only when a configured id actually does.
 */
export function useServiceAccounts(): ReadonlySet<string> {
  const config = useRuntimeConfig();
  return useMemo(
    () => serviceAccountIds(config),
    // The set's contents are fully determined by these two fields; depending on
    // `config` itself would recompute on every unrelated config change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config.boardServiceUserId, config.designServiceUserId, config.workspaceServiceUserId],
  );
}

/**
 * The members that are NOT service accounts — the people. Used wherever a roster
 * or count must show only humans. Pure (takes the set explicitly) so it is
 * trivially testable without a React tree.
 */
export function excludeServiceAccounts<T extends { userId: string }>(
  members: readonly T[],
  serviceIds: ReadonlySet<string>,
): T[] {
  // Fast path: the overwhelmingly common deployment configures no service
  // account at all, and re-scanning every roster for an empty set is pure cost.
  if (serviceIds.size === 0) return [...members];
  return members.filter((m) => !serviceIds.has(m.userId));
}

/**
 * The members that ARE configured service accounts — the input to the room
 * panel's Services section, which lists each service present in THIS room for
 * transparency and offers its removal.
 */
export function selectServiceAccounts<T extends { userId: string }>(
  members: readonly T[],
  serviceIds: ReadonlySet<string>,
): T[] {
  if (serviceIds.size === 0) return [];
  return members.filter((m) => serviceIds.has(m.userId));
}
