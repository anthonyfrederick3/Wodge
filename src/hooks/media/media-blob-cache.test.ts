import { describe, it, expect, vi, beforeEach } from "vitest";
import { resolveMediaBlob, clearMediaBlobCache } from "./media-blob-cache";

beforeEach(() => {
  clearMediaBlobCache();
});

describe("resolveMediaBlob", () => {
  it("dedups concurrent fetches for the same mxc to a single call", async () => {
    const blob = new Blob(["x"]);
    const fetcher = vi.fn().mockResolvedValue(blob);

    const [a, b] = await Promise.all([
      resolveMediaBlob("mxc://a/1", fetcher),
      resolveMediaBlob("mxc://a/1", fetcher),
    ]);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(a).toBe(blob);
    expect(b).toBe(blob);
  });

  it("serves a resolved entry without refetching", async () => {
    const blob = new Blob(["x"]);
    const fetcher = vi.fn().mockResolvedValue(blob);

    await resolveMediaBlob("mxc://a/1", fetcher);
    const again = await resolveMediaBlob("mxc://a/1", fetcher);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(again).toBe(blob);
  });

  it("fetches distinct mxc URIs independently", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Blob(["x"]));

    await resolveMediaBlob("mxc://a/1", fetcher);
    await resolveMediaBlob("mxc://a/2", fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not cache a rejected fetch (next caller retries)", async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(new Blob(["ok"]));

    await expect(resolveMediaBlob("mxc://a/1", fetcher)).rejects.toThrow("boom");
    await expect(resolveMediaBlob("mxc://a/1", fetcher)).resolves.toBeInstanceOf(Blob);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("clearMediaBlobCache drops entries so they are refetched", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Blob(["x"]));

    await resolveMediaBlob("mxc://a/1", fetcher);
    clearMediaBlobCache();
    await resolveMediaBlob("mxc://a/1", fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("bounds memory: evicts the least-recently-used entry past the cap", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Blob(["x"]));
    // Fill exactly to the cap (256), then re-touch the first key so it becomes
    // most-recent, then overflow by one — the SECOND key should be evicted, not
    // the touched first.
    for (let i = 0; i < 256; i++) await resolveMediaBlob(`mxc://a/${String(i)}`, fetcher);
    await resolveMediaBlob("mxc://a/0", fetcher); // cache hit, touches key 0
    await resolveMediaBlob("mxc://a/256", fetcher); // overflow → evicts LRU (key 1)
    fetcher.mockClear();

    await resolveMediaBlob("mxc://a/0", fetcher); // still cached (touched) → no fetch
    await resolveMediaBlob("mxc://a/1", fetcher); // evicted → refetch

    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
