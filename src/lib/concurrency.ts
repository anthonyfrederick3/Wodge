/**
 * A minimal concurrency limiter (semaphore). `createLimiter(max)` returns a
 * `run` function; at most `max` tasks passed to it execute at once, the rest
 * queue and start as slots free. The slot is released even if a task rejects.
 *
 * Used to bound fan-out request storms (e.g. the admin console's cross-room
 * member aggregate fetches members + power levels per room) WITHOUT giving up
 * per-item query caching — each query's fn funnels its network call through a
 * shared limiter, so TanStack keeps its own cache/invalidation while the number
 * of in-flight requests stays capped.
 */
export function createLimiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  // Guard: max <= 0 (or NaN) would deadlock — the first task waits for a slot
  // that never frees. Clamp to at least 1.
  const capacity = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 1;
  let active = 0;
  const waiting: (() => void)[] = [];

  const acquire = (): Promise<void> => {
    if (active < capacity) {
      active += 1;
      return Promise.resolve();
    }
    // No free slot: wait. On release the slot is HANDED to us directly (active is
    // not decremented), so a task that arrives between the release and our wake
    // can't slip into the slot ahead of us — no over-admission.
    return new Promise<void>((resolve) => waiting.push(resolve));
  };

  const release = (): void => {
    const next = waiting.shift();
    if (next) {
      next(); // hand the slot straight to the next waiter; active stays put
    } else {
      active -= 1;
    }
  };

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
