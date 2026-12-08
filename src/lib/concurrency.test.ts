import { describe, it, expect } from "vitest";
import { createLimiter } from "./concurrency";

/** A promise you resolve by hand, to control when a task "finishes". */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("createLimiter", () => {
  it("runs at most `max` tasks concurrently, and completes all of them", async () => {
    const limit = createLimiter(2);
    const gates = Array.from({ length: 6 }, () => deferred());
    let active = 0;
    let peak = 0;

    const runs = gates.map((gate, i) =>
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await gate.promise;
        active -= 1;
        return i;
      }),
    );

    // Let the scheduler start the first wave (bounded to `max`).
    await Promise.resolve();
    await Promise.resolve();
    expect(active).toBe(2);

    // Release gates one at a time; each release admits exactly one queued task.
    for (const gate of gates) {
      gate.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    expect(active).toBe(0);
  });

  it("releases its slot even when a task throws", async () => {
    const limit = createLimiter(1);
    await expect(limit(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    // The slot must be free for the next task despite the rejection.
    await expect(limit(() => Promise.resolve("ok"))).resolves.toBe("ok");
  });

  it("runs everything immediately when max exceeds the task count", async () => {
    const limit = createLimiter(10);
    const results = await Promise.all([1, 2, 3].map((n) => limit(() => Promise.resolve(n * 2))));
    expect(results).toEqual([2, 4, 6]);
  });

  it("does not deadlock when max <= 0 (clamps to at least 1)", async () => {
    for (const bad of [0, -3, Number.NaN]) {
      const limit = createLimiter(bad);
      await expect(limit(() => Promise.resolve("ok"))).resolves.toBe("ok");
    }
  });

  it("never over-admits when a task is submitted mid-flight", async () => {
    const limit = createLimiter(1);
    let active = 0;
    let peak = 0;
    const g1 = deferred();
    const g2 = deferred();
    const run = async (g: { promise: Promise<void> }) => {
      active += 1;
      peak = Math.max(peak, active);
      await g.promise;
      active -= 1;
    };

    const p1 = limit(() => run(g1));
    await Promise.resolve();
    // Submit a second task WHILE the first is still active — it must queue, not
    // slip into the (still-held) slot.
    const p2 = limit(() => run(g2));
    await Promise.resolve();
    await Promise.resolve();
    expect(peak).toBe(1);

    g1.resolve();
    await Promise.resolve();
    await Promise.resolve();
    g2.resolve();
    await Promise.all([p1, p2]);
    expect(peak).toBe(1);
    expect(active).toBe(0);
  });
});
