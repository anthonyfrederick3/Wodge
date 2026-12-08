import { describe, it, expect, vi } from "vitest";
import { createChannelSectionsWriter } from "./channelSectionsWriter";
import { createCategory } from "./channelSections";

// Strictly-typed stand-in for the persisted blob so the assertions can read
// `.categories` without `as any` (the repo lints @typescript-eslint/no-explicit-any
// and the no-unsafe-* family as errors).
interface StoredBlob {
  version: number;
  categories: { id: string; name: string; order: number }[];
  assignments: Record<string, string>;
}

function categoryIds(blob: unknown): (string | undefined)[] {
  return (blob as StoredBlob).categories.map((c) => c.id);
}

function fakeStore(initial: unknown) {
  let blob: unknown = initial;
  return {
    blob: (): unknown => blob,
    setBlob: (v: unknown): void => {
      blob = v;
    }, // simulate a remote write
    read: vi.fn((): Promise<unknown> => Promise.resolve(blob)),
    write: vi.fn((content: Record<string, unknown>): Promise<void> => {
      blob = content;
      return Promise.resolve();
    }),
  };
}
const me = (): string => "@me";

describe("channelSectionsWriter", () => {
  it("batches a burst of mutations into ONE write, applied in order", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
    });
    await Promise.all([
      w.enqueue((s) => createCategory(s, "a", "A")),
      w.enqueue((s) => createCategory(s, "b", "B")),
    ]);
    expect(fs.write).toHaveBeenCalledTimes(1); // debounced into one PUT
    expect(categoryIds(fs.blob())).toEqual(["a", "b"]);
  });

  it("re-reads and re-applies on retry, so a remote write during backoff is NOT clobbered", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    // first attempt fails; while it "was in flight" a remote category appeared
    fs.write.mockImplementationOnce((): Promise<void> => {
      fs.setBlob({
        version: 1,
        categories: [{ id: "remote", name: "R", order: 0 }],
        assignments: {},
      });
      return Promise.reject(new Error("boom"));
    });
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
      backoffMs: () => 0,
    });
    await w.enqueue((s) => createCategory(s, "local", "L"));
    // retry re-read the remote blob and re-applied "local" onto it — both survive
    expect(categoryIds(fs.blob())).toEqual(["remote", "local"]);
    expect(fs.write).toHaveBeenCalledTimes(2);
  });

  it("drops the batch when the account changed before it flushed", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    let user: string | null = "@me";
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: () => user,
      debounceMs: 5,
    });
    const p = w.enqueue((s) => createCategory(s, "a", "A"));
    user = "@other"; // account switch before the debounce fires
    await p; // resolves (dropped), no throw
    expect(fs.write).not.toHaveBeenCalled();
  });

  it("does not write when the stored blob is a newer version (read-only)", async () => {
    const fs = fakeStore({ version: 99, categories: [], assignments: {} });
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
    });
    await w.enqueue((s) => createCategory(s, "a", "A"));
    expect(fs.write).not.toHaveBeenCalled();
  });

  it("tolerates malformed stored content without throwing", async () => {
    const fs = fakeStore("garbage");
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
    });
    await expect(w.enqueue((s) => createCategory(s, "a", "A"))).resolves.toBeUndefined();
    expect((fs.blob() as StoredBlob).categories[0]?.id).toBe("a");
  });

  it("surfaces failure via onError and rejects after retries are exhausted", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    fs.write.mockRejectedValue(new Error("down"));
    const onError = vi.fn();
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
      backoffMs: () => 0,
      maxRetries: 2,
      onError,
    });
    await expect(w.enqueue((s) => createCategory(s, "a", "A"))).rejects.toThrow("down");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(fs.write).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it("fences the write with the batch owner as expectedUserId", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
    });
    await w.enqueue((s) => createCategory(s, "a", "A"));
    // the data layer is handed the owning account so a mid-flight switch is rejected there
    expect(fs.write).toHaveBeenCalledWith(expect.anything(), "@me");
  });

  it("settles the enqueue promise even if onError itself throws", async () => {
    const fs = fakeStore({ version: 1, categories: [], assignments: {} });
    fs.write.mockRejectedValue(new Error("down"));
    const onError = vi.fn((): void => {
      throw new Error("onError blew up");
    });
    const w = createChannelSectionsWriter({
      read: fs.read,
      write: fs.write,
      currentUserId: me,
      debounceMs: 0,
      backoffMs: () => 0,
      maxRetries: 0,
      onError,
    });
    // rejects with the WRITE error (not onError's) and never hangs
    await expect(w.enqueue((s) => createCategory(s, "a", "A"))).rejects.toThrow("down");
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
