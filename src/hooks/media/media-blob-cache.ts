/**
 * Process-wide, in-memory cache that dedups media fetches by `mxc://` URI.
 *
 * The expensive part of showing authenticated Matrix media is the network
 * fetch + decode into a Blob; that is what this shares. A member list or a busy
 * timeline renders the same handful of avatars many times — without this, each
 * mount refetches. Object URLs are deliberately NOT cached: each consumer
 * creates and revokes its own from the shared Blob, so revoke-on-unmount stays
 * simple and correct without reference counting.
 *
 * IL-4: the cache is a module-level Map in the JS heap only — never disk or
 * localStorage — so it is wiped on reload (which re-authenticates). Call
 * {@link clearMediaBlobCache} on logout to drop blobs within a live session too.
 *
 * Memory is bounded by an LRU cap so a long session can't grow it without limit.
 */
const MAX_ENTRIES = 256;

/** mxc → in-flight or resolved Blob fetch. Insertion order is the LRU order. */
const cache = new Map<string, Promise<Blob>>();

/**
 * Resolve `mxc` to a Blob, sharing one in-flight/resolved fetch across all
 * callers. `fetcher` performs the actual data-layer fetch on a cache miss. A
 * rejected fetch is evicted so a later caller can retry rather than inheriting
 * the failure forever.
 */
export function resolveMediaBlob(mxc: string, fetcher: () => Promise<Blob>): Promise<Blob> {
  const existing = cache.get(mxc);
  if (existing !== undefined) {
    // Touch: move to the most-recently-used end so it survives eviction longest.
    cache.delete(mxc);
    cache.set(mxc, existing);
    return existing;
  }
  const pending = fetcher().catch((err: unknown) => {
    // Don't cache failures — drop this entry (unless already replaced) so the
    // next mount retries the fetch.
    if (cache.get(mxc) === pending) cache.delete(mxc);
    throw err;
  });
  cache.set(mxc, pending);
  evictOverflow();
  return pending;
}

/** Evict least-recently-used entries until the cache is back within its cap. */
function evictOverflow(): void {
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Drop all cached media. Call on logout so a subsequent session in the same
 * page can't read a prior user's blobs without a reload.
 */
export function clearMediaBlobCache(): void {
  cache.clear();
}
