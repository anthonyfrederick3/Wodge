import { describe, expect, it, vi } from "vitest";
import { createProvisioningCache, type ProvisioningStore } from "./provisioning-cache.js";

const memoryStore = <T>(): ProvisioningStore<T> => {
  const map = new Map<string, T>();
  return {
    lookup: (key) => Promise.resolve(map.get(key)),
    save: (key, value) => {
      map.set(key, value);
      return Promise.resolve();
    },
  };
};

describe("createProvisioningCache", () => {
  it("provisions once, then serves from the store", async () => {
    const provision = vi.fn(async (key: string) => `id-for-${key}`);
    const resolve = createProvisioningCache({ store: memoryStore<string>(), provision });
    const a = await resolve("@alice:hs");
    const b = await resolve("@alice:hs");
    expect(a).toBe("id-for-@alice:hs");
    expect(b).toBe(a);
    expect(provision).toHaveBeenCalledOnce();
  });

  it("gives different keys different values", async () => {
    const provision = vi.fn(async (key: string) => `id-for-${key}`);
    const resolve = createProvisioningCache({ store: memoryStore<string>(), provision });
    expect(await resolve("@alice:hs")).not.toBe(await resolve("@bob:hs"));
    expect(provision).toHaveBeenCalledTimes(2);
  });

  it("collapses concurrent first-provisions into a single upstream call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const provision = vi.fn(async (key: string) => {
      await gate;
      return `id-for-${key}`;
    });
    const resolve = createProvisioningCache({ store: memoryStore<string>(), provision });
    const p1 = resolve("@a:hs");
    const p2 = resolve("@a:hs");
    release();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toBe(b);
    expect(provision).toHaveBeenCalledOnce();
  });

  it("clears the in-flight slot on failure so a provision is retryable", async () => {
    let attempt = 0;
    const provision = vi.fn(async (key: string) => {
      attempt += 1;
      if (attempt === 1) throw new Error("first attempt fails");
      return `id-for-${key}`;
    });
    const resolve = createProvisioningCache({ store: memoryStore<string>(), provision });
    await expect(resolve("@a:hs")).rejects.toThrow(/first attempt fails/);
    // The failed provision was not cached as permanently in flight.
    expect(await resolve("@a:hs")).toBe("id-for-@a:hs");
    expect(provision).toHaveBeenCalledTimes(2);
  });

  it("does not provision when the store already holds the value", async () => {
    const store = memoryStore<string>();
    await store.save("@a:hs", "preexisting");
    const provision = vi.fn(async (key: string) => `id-for-${key}`);
    const resolve = createProvisioningCache({ store, provision });
    expect(await resolve("@a:hs")).toBe("preexisting");
    expect(provision).not.toHaveBeenCalled();
  });
});
