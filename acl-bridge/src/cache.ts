export interface TtlCache<T> {
  get(key: string, load: () => Promise<T>): Promise<T>;
  invalidate(key: string): void;
}

/**
 * Time-bounded memo with single-flight loading.
 *
 * Two properties matter more than the caching itself:
 *
 * - **A rejected load is never cached.** Storing a failure would turn one
 *   transient homeserver error into a full TTL of them, and for an ACL cache
 *   that means a working user locked out until the entry expires.
 * - **Concurrent misses collapse into one load.** Opening a board asks the same
 *   authorisation question several times at once; without this each becomes its
 *   own round trip. The in-flight promise is cleared on rejection, or the key
 *   would be poisoned for the life of the process.
 */
export const createTtlCache = <T>(
  ttlMs: number,
  now: () => number = () => Date.now(),
): TtlCache<T> => {
  const entries = new Map<string, { value: T; expiresAt: number }>();
  const inFlight = new Map<string, Promise<T>>();
  /**
   * Bumped by `invalidate`. A load carries the generation it started under and
   * commits only if that is still current — otherwise an invalidation that
   * lands while a load is in flight is undone the moment the old load resolves,
   * silently restoring the grant it was called to discard.
   */
  const generation = new Map<string, number>();

  const currentGeneration = (key: string): number => generation.get(key) ?? 0;

  return {
    get: async (key, load) => {
      const hit = entries.get(key);
      if (hit && hit.expiresAt > now()) return hit.value;

      const pending = inFlight.get(key);
      if (pending) return pending;

      const startedAt = currentGeneration(key);
      const promise = load()
        .then((value) => {
          // Stale loads still resolve; they just must not be believed.
          if (currentGeneration(key) === startedAt) {
            entries.set(key, { value, expiresAt: now() + ttlMs });
          }
          return value;
        })
        .finally(() => {
          if (currentGeneration(key) === startedAt) inFlight.delete(key);
        });

      inFlight.set(key, promise);
      return promise;
    },

    invalidate: (key) => {
      entries.delete(key);
      // Drop the in-flight load AND retire its generation: it was started under
      // state that is no longer trusted, so its result must never be committed.
      inFlight.delete(key);
      generation.set(key, currentGeneration(key) + 1);
    },
  };
};
