import { createLibraryPersistence, type JamAssetLibrary } from "./asset-library.ts";

/**
 * The persistence rules, headless: what seeds the canvas, what reaches the
 * store, and what never does. Time is injected; nothing here waits.
 */

interface Harness {
  readonly loads: number;
  readonly saved: (readonly unknown[])[];
  fire(): void;
  readonly library: JamAssetLibrary;
}

const harness = (
  stored: readonly unknown[] | null,
  over: Partial<Pick<JamAssetLibrary, "load" | "save">> = {},
): Harness => {
  const saved: (readonly unknown[])[] = [];
  let loads = 0;
  let pending: (() => void) | null = null;
  const library: JamAssetLibrary = {
    load: () => {
      loads += 1;
      return Promise.resolve(stored);
    },
    save: (items) => {
      saved.push(items);
      return Promise.resolve();
    },
    ...over,
  };
  return {
    get loads() {
      return loads;
    },
    saved,
    fire: () => {
      const fn = pending;
      pending = null;
      fn?.();
    },
    library: Object.assign(library, {
      // Exposed so tests build the persistence with this harness's timer.
      wait: (_ms: number, fn: () => void) => {
        pending = fn;
        return () => {
          pending = null;
        };
      },
    }),
  };
};

const persistenceOf = (h: Harness) =>
  createLibraryPersistence(h.library, {
    wait: (h.library as unknown as { wait: (ms: number, fn: () => void) => () => void }).wait,
  });

const settle = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

// The failure-path tests below deliberately trip the library's `console.warn`;
// each spies + asserts on it, which verifies the log AND keeps the expected
// warning out of the suite's stderr. Restore after every test so the spy can't
// swallow an unexpected warning elsewhere.
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the library seed", () => {
  it("hands the canvas what was stored", async () => {
    const h = harness([{ id: "lib-1" }]);
    await expect(persistenceOf(h).initial).resolves.toEqual([{ id: "lib-1" }]);
  });

  it("hands the canvas an empty library when nothing was ever saved", async () => {
    const h = harness(null);
    await expect(persistenceOf(h).initial).resolves.toEqual([]);
  });

  it("opens the board anyway when the store cannot be read", async () => {
    // A library that cannot be read is a board without its palette, not a
    // board that failed.
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    const h = harness(null, { load: () => Promise.reject(new Error("relay down")) });
    await expect(persistenceOf(h).initial).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledWith("[engine-jam] asset library load failed:", expect.any(Error));
  });

  it("never saves the empty FALLBACK of a failed load over the store", async () => {
    // The canvas echoes its seed. After a failed load the seed is `[]` — an
    // echo counting as an edit would replace the user's real library with
    // emptiness the moment the backend recovered.
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    const h = harness(null, { load: () => Promise.reject(new Error("relay down")) });
    const p = persistenceOf(h);
    await p.initial;
    expect(warn).toHaveBeenCalledWith("[engine-jam] asset library load failed:", expect.any(Error));

    p.changed([]);
    h.fire();
    await settle();
    expect(h.saved).toEqual([]);

    // A deliberate edit still recovers the store.
    p.changed([{ id: "recovered" }]);
    h.fire();
    await settle();
    expect(h.saved).toEqual([[{ id: "recovered" }]]);
  });

  it("does not echo the never-saved empty seed into a save either", async () => {
    const h = harness(null);
    const p = persistenceOf(h);
    await p.initial;

    p.changed([]);
    h.fire();
    await settle();
    expect(h.saved).toEqual([]);
  });
});

describe("what reaches the store", () => {
  it("saves the LAST report of a burst, once", async () => {
    const h = harness(null);
    const p = persistenceOf(h);
    await p.initial;

    p.changed([{ id: "a" }]);
    p.changed([{ id: "a" }, { id: "b" }]);
    h.fire();
    await settle();

    expect(h.saved).toEqual([[{ id: "a" }, { id: "b" }]]);
  });

  it("does not echo the seed back into a save", async () => {
    // Seeding the canvas makes it report that very list; writing it back
    // would save on every open.
    const h = harness([{ id: "seeded" }]);
    const p = persistenceOf(h);
    await p.initial;

    p.changed([{ id: "seeded" }]);
    h.fire();
    await settle();

    expect(h.saved).toEqual([]);
  });

  it("retries on the next change after a failed save", async () => {
    const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
    const h = harness(null);
    let failures = 1;
    h.library.save = (items) => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("upload refused"));
      }
      h.saved.push(items);
      return Promise.resolve();
    };
    const p = persistenceOf(h);
    await p.initial;

    p.changed([{ id: "a" }]);
    h.fire();
    await settle();
    expect(h.saved).toEqual([]);
    expect(warn).toHaveBeenCalledWith("[engine-jam] asset library save failed:", expect.any(Error));

    // The store never learned of "a", so the identical retry is NOT a dupe.
    p.changed([{ id: "a" }]);
    h.fire();
    await settle();
    expect(h.saved).toEqual([[{ id: "a" }]]);
  });

  it("flushes a still-debouncing edit on close, and ignores changes after", async () => {
    // An import made inside the debounce window and then a board switch is
    // the ordinary way people leave — a cancelled save would be a LOST edit,
    // because the canvas destroys its per-instance library on unmount.
    const h = harness(null);
    const p = persistenceOf(h);
    await p.initial;

    p.changed([{ id: "a" }]);
    p.close();
    await settle();

    expect(h.saved).toEqual([[{ id: "a" }]]);

    p.changed([{ id: "late" }]);
    h.fire();
    await settle();
    expect(h.saved).toEqual([[{ id: "a" }]]);
  });

  it("flushes when the page goes hidden — a refresh cannot outrun the timer", async () => {
    // A reload inside the debounce window never reaches unmount; the hidden
    // signal fires before teardown, and it is the last chance to save.
    const h = harness(null);
    const p = persistenceOf(h);
    await p.initial;

    p.changed([{ id: "about-to-reload" }]);
    // An OWN property shadows the prototype getter for the dispatch, then is
    // deleted so later tests see jsdom's real answer again.
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete (document as { visibilityState?: unknown }).visibilityState;
    await settle();

    expect(h.saved).toEqual([[{ id: "about-to-reload" }]]);
    p.close();
  });

  it("abort drops a still-debouncing report — a failed mount saves nothing", async () => {
    // On a failed mount the only report the canvas produced is its own mount
    // echo; flushing THAT could write it over the store before the seed had
    // even resolved.
    const h = harness(null);
    const p = persistenceOf(h);
    await p.initial;

    p.changed([{ id: "mount-echo" }]);
    p.abort();
    h.fire();
    await settle();

    expect(h.saved).toEqual([]);
  });
});

describe("editing while the load is still in flight", () => {
  it("holds the save until the load settles, and the edit still wins", async () => {
    // The save chain is rooted at the LOAD. Unrooted, an edit made during a
    // slow load saved first and the late load then overwrote the dedupe
    // baseline with what the store held BEFORE the edit — a later identical
    // report could be deduped against stale state, or re-saved needlessly.
    let resolveLoad!: (items: readonly unknown[] | null) => void;
    const h = harness(null, {
      load: () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    });
    const p = persistenceOf(h);

    p.changed([{ id: "during-load" }]);
    h.fire();
    await settle();
    expect(h.saved).toEqual([]);

    resolveLoad([{ id: "stored" }]);
    await p.initial;
    await settle();
    expect(h.saved).toEqual([[{ id: "during-load" }]]);
  });

  it("still swallows the echo when the slow load answers the very same items", async () => {
    let resolveLoad!: (items: readonly unknown[] | null) => void;
    const h = harness(null, {
      load: () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    });
    const p = persistenceOf(h);

    p.changed([{ id: "same" }]);
    h.fire();
    await settle();

    resolveLoad([{ id: "same" }]);
    await p.initial;
    await settle();
    expect(h.saved).toEqual([]);
  });
});

describe("external store changes", () => {
  it("passes them through to the canvas, until the session closes", async () => {
    // A holder object, not a plain local: TS's flow analysis cannot order
    // assignments made inside the subscribe callback.
    const store: { push: ((items: readonly unknown[]) => void) | null } = { push: null };
    const h = harness(null, {});
    const withChanges = Object.assign(h.library, {
      changes: (listener: (items: readonly unknown[]) => void) => {
        store.push = listener;
        return () => {
          store.push = null;
        };
      },
    });
    const p = createLibraryPersistence(withChanges, {
      wait: (h.library as unknown as { wait: (ms: number, fn: () => void) => () => void }).wait,
    });
    await p.initial;

    const seen: (readonly unknown[])[] = [];
    p.external?.((items) => seen.push(items));
    store.push?.([{ id: "imported-elsewhere" }]);
    expect(seen).toEqual([[{ id: "imported-elsewhere" }]]);

    p.close();
    store.push?.([{ id: "after-close" }]);
    expect(seen).toHaveLength(1);
  });

  it("offers no external channel when the store has none", () => {
    const h = harness(null);
    expect(persistenceOf(h).external).toBeUndefined();
  });
});

describe("save ordering", () => {
  it("never starts a save while an earlier one is still uploading", async () => {
    // A slower older upload finishing AFTER a newer one would repoint the
    // store at the stale payload. Saves chain: the next starts only when the
    // previous settled, so the pointer always ends on the newest items.
    const h = harness(null);
    const releases: (() => void)[] = [];
    const started: (readonly unknown[])[] = [];
    h.library.save = (items) => {
      started.push(items);
      return new Promise((resolve) => {
        releases.push(() => {
          h.saved.push(items);
          resolve();
        });
      });
    };
    const p = persistenceOf(h);
    await p.initial;

    p.changed([{ id: "a" }]);
    h.fire();
    await settle();
    p.changed([{ id: "a" }, { id: "b" }]);
    h.fire();
    await settle();

    // The second save has NOT started — the first still holds the chain.
    expect(started).toEqual([[{ id: "a" }]]);

    releases[0]?.();
    await settle();
    expect(started).toEqual([[{ id: "a" }], [{ id: "a" }, { id: "b" }]]);
    releases[1]?.();
    await settle();
    expect(h.saved).toEqual([[{ id: "a" }], [{ id: "a" }, { id: "b" }]]);
  });
});

describe("closing during an in-flight save", () => {
  it("lets a save queued behind a slow upload land after close", async () => {
    const h = harness(null);
    const releases: (() => void)[] = [];
    h.library.save = (items) => {
      return new Promise((resolve) => {
        releases.push(() => {
          h.saved.push(items);
          resolve();
        });
      });
    };
    const p = persistenceOf(h);
    await p.initial;

    p.changed([{ id: "a" }]);
    h.fire();
    await settle();
    p.changed([{ id: "b" }]);
    h.fire();
    await settle();

    // The board closes while save "a" still uploads and "b" sits queued. The
    // queued edit is the user's LATEST work: it lands. Cross-account safety
    // on a sign-out race belongs to the adapter's session-bound pointer
    // write, not to dropping the user's edits here.
    p.close();
    releases[0]?.();
    await settle();
    releases[1]?.();
    await settle();

    expect(h.saved).toEqual([[{ id: "a" }], [{ id: "b" }]]);
  });
});
