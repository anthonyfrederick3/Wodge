/**
 * Single-flight, store-backed provisioning.
 *
 * design-gateway and forge-gateway both map a Matrix user to a server-side
 * identity (a Penpot profile, a Forgejo username) by provisioning it once and
 * caching it. Provisioning is deterministic and idempotent, so an in-memory store
 * is enough — but two requests for the same never-seen user, arriving at once,
 * must not both provision: the upstream would answer the loser with a
 * duplicate-identity error that looks like an outage and is really just
 * impatience. This collapses concurrent first-provisions for one key into a
 * single upstream call.
 */

export interface ProvisioningStore<T> {
  /** The existing value, or undefined if this key has never been provisioned. */
  lookup(key: string): Promise<T | undefined>;
  save(key: string, value: T): Promise<void>;
}

export interface ProvisioningCacheDeps<T> {
  readonly store: ProvisioningStore<T>;
  /** Create (or derive) the value for a key. Called at most once per concurrent first-use. */
  readonly provision: (key: string) => Promise<T>;
}

/**
 * A resolver that returns the stored value, provisioning it on first use.
 *
 * A store hit returns immediately. A miss with a provision already in flight for
 * the same key joins it rather than starting a second. Otherwise it starts one,
 * records it, and clears the slot when it settles — whether it resolved or
 * REJECTED, so a failed provision is retryable rather than cached as permanently
 * in flight. The store is written before the value is handed back, so the next
 * lookup is a hit.
 */
export const createProvisioningCache = <T>(
  deps: ProvisioningCacheDeps<T>,
): ((key: string) => Promise<T>) => {
  const inFlight = new Map<string, Promise<T>>();

  return async (key: string): Promise<T> => {
    const existing = await deps.store.lookup(key);
    if (existing !== undefined) return existing;

    const pending = inFlight.get(key);
    if (pending !== undefined) return pending;

    const work = (async (): Promise<T> => {
      const value = await deps.provision(key);
      await deps.store.save(key, value);
      return value;
    })().finally(() => {
      inFlight.delete(key);
    });

    inFlight.set(key, work);
    return work;
  };
};
