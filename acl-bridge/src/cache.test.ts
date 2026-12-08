import { createTtlCache } from "./cache.js";

describe("createTtlCache", () => {
  it("returns a cached value within the ttl", async () => {
    let calls = 0;
    const clock = { now: 0 };
    const cache = createTtlCache<string>(1000, () => clock.now);
    const load = () => {
      calls += 1;
      return Promise.resolve("v");
    };
    await cache.get("k", load);
    clock.now = 500;
    await cache.get("k", load);
    expect(calls).toBe(1);
  });

  it("reloads after the ttl expires", async () => {
    let calls = 0;
    const clock = { now: 0 };
    const cache = createTtlCache<string>(1000, () => clock.now);
    const load = () => {
      calls += 1;
      return Promise.resolve("v");
    };
    await cache.get("k", load);
    clock.now = 1500;
    await cache.get("k", load);
    expect(calls).toBe(2);
  });

  it("reloads after explicit invalidation", async () => {
    let calls = 0;
    const cache = createTtlCache<string>(10_000, () => 0);
    const load = () => {
      calls += 1;
      return Promise.resolve("v");
    };
    await cache.get("k", load);
    cache.invalidate("k");
    await cache.get("k", load);
    expect(calls).toBe(2);
  });

  it("keys entries independently", async () => {
    const cache = createTtlCache<string>(10_000, () => 0);
    expect(await cache.get("a", () => Promise.resolve("A"))).toBe("A");
    expect(await cache.get("b", () => Promise.resolve("B"))).toBe("B");
    expect(await cache.get("a", () => Promise.resolve("changed"))).toBe("A");
  });

  it("does not cache a rejected load", async () => {
    let calls = 0;
    const cache = createTtlCache<string>(10_000, () => 0);
    const failing = () => {
      calls += 1;
      return Promise.reject(new Error("boom"));
    };
    await expect(cache.get("k", failing)).rejects.toThrow("boom");
    // A cached failure would turn one transient error into a full TTL of them.
    await expect(cache.get("k", failing)).rejects.toThrow("boom");
    expect(calls).toBe(2);
  });

  it("collapses concurrent loads for the same key into one", async () => {
    let calls = 0;
    const cache = createTtlCache<string>(10_000, () => 0);
    const load = () => {
      calls += 1;
      return Promise.resolve("v");
    };
    // Every board render asks the same ACL question at once; without
    // single-flight each becomes its own round trip to the homeserver.
    const [a, b, c] = await Promise.all([
      cache.get("k", load),
      cache.get("k", load),
      cache.get("k", load),
    ]);
    expect([a, b, c]).toEqual(["v", "v", "v"]);
    expect(calls).toBe(1);
  });

  it("does not commit a load that was invalidated while in flight", async () => {
    const cache = createTtlCache<string>(10_000, () => 0);
    let release!: (value: string) => void;
    const slow = () =>
      new Promise<string>((resolve) => {
        release = resolve;
      });

    const pending = cache.get("k", slow);
    // Rights are revoked while the first read is still outstanding.
    cache.invalidate("k");
    release("stale-allowed");
    await pending;

    // The in-flight load still resolves — it just must not be believed. Without
    // a generation check it writes `stale-allowed` back into the cache AFTER
    // the invalidation, restoring the grant that was revoked, for a full TTL.
    expect(await cache.get("k", () => Promise.resolve("fresh"))).toBe("fresh");
  });

  it("keeps serving a fresh load started after an invalidation", async () => {
    // The generation guard must not be so eager that it discards the load it
    // was meant to protect.
    const cache = createTtlCache<string>(10_000, () => 0);
    await cache.get("k", () => Promise.resolve("first"));
    cache.invalidate("k");
    expect(await cache.get("k", () => Promise.resolve("second"))).toBe("second");
    expect(await cache.get("k", () => Promise.resolve("third"))).toBe("second");
  });

  it("lets a later call retry after concurrent loads all reject", async () => {
    let calls = 0;
    const cache = createTtlCache<string>(10_000, () => 0);
    const failing = () => {
      calls += 1;
      return Promise.reject(new Error("boom"));
    };
    await Promise.allSettled([cache.get("k", failing), cache.get("k", failing)]);
    expect(calls).toBe(1);
    // The in-flight entry must be cleared on rejection, or the key is poisoned
    // for the rest of the process.
    await expect(cache.get("k", failing)).rejects.toThrow("boom");
    expect(calls).toBe(2);
  });
});
