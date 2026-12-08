/**
 * The user's asset library, persisted through the HOST.
 *
 * The canvas holds imported library items in memory only — module state that
 * survives board switches in one tab and nothing else. Live testing found the
 * gap the obvious way: import a pack, reload, gone. The engine cannot know
 * where durable storage lives (that is the host's business, and in Chat it is
 * Matrix — media for the payload, account data for the pointer), so the port
 * below carries OPAQUE items the way the document port carries elements:
 * checked for being an array, never interpreted.
 */

export interface JamAssetLibrary {
  /** The stored items, `null` when nothing has ever been saved. */
  load(): Promise<readonly unknown[] | null>;
  /** Replace the stored items, whole. */
  save(items: readonly unknown[]): Promise<void>;
  /**
   * Subscribe to the store changing OUTSIDE this canvas — a deep-link import
   * landing while a board is open. Optional: a host without an external
   * writer has nothing to report. Returns an unsubscribe.
   */
  changes?(listener: (items: readonly unknown[]) => void): () => void;
}

/** What the SURFACE gets: the seed, and somewhere to report changes. */
export interface JamLibraryHandle {
  /** Items to seed the canvas with — `[]` when none, never a rejection. */
  readonly initial: Promise<readonly unknown[]>;
  /** The canvas reported its library changed. Debounced and deduped. */
  changed(items: readonly unknown[]): void;
  /**
   * The store changed OUTSIDE the canvas while it was mounted; the canvas
   * merges these into its palette. Absent when the host has no external
   * writer. Returns an unsubscribe.
   */
  readonly external?: (listener: (items: readonly unknown[]) => void) => () => void;
}

export interface LibraryPersistence extends JamLibraryHandle {
  /** Stop future saves, flushing a still-debouncing edit — a real unmount. */
  close(): void;
  /**
   * Stop future saves and DROP anything still debouncing — a mount that
   * failed. `close` flushes because a pending change there is the user's last
   * edit; here nothing the user meant can be pending — the only report a
   * failing mount produces is the canvas's own mount echo, and `initial` may
   * not have resolved yet, so flushing could write that echo over the store.
   */
  abort(): void;
}

/**
 * Debounced because the canvas reports every drag-into-library and every
 * removal individually; deduped by VALUE because seeding the canvas with the
 * loaded items makes it report that very list straight back, and echoing the
 * load into a save would write on every open.
 */
export const createLibraryPersistence = (
  library: JamAssetLibrary,
  options: {
    readonly debounceMs?: number;
    /** Injectable timer, returning a cancel — tests own time. */
    readonly wait?: (ms: number, fn: () => void) => () => void;
  } = {},
): LibraryPersistence => {
  const debounceMs = options.debounceMs ?? 1500;
  const wait =
    options.wait ??
    ((ms: number, fn: () => void): (() => void) => {
      const timer = setTimeout(fn, ms);
      return () => {
        clearTimeout(timer);
      };
    });

  /** The serialised form last known to be stored — loaded or saved. */
  let persisted: string | null = null;
  let cancel: (() => void) | null = null;
  let closed = false;
  /** The last reported items, so `close` can flush a still-debouncing edit. */
  let latest: readonly unknown[] | null = null;
  const initial = library.load().then(
    (items) => {
      const list = items ?? [];
      persisted = JSON.stringify(list);
      return list;
    },
    (cause: unknown) => {
      // The canvas must open regardless: a library that cannot be read is a
      // board without its shape palette, not a board that failed. `persisted`
      // records the EMPTY fallback as if stored — the canvas echoes whatever
      // it was seeded with, and with `persisted` left null that echo would
      // count as a real edit and save `[]` over the store the moment the
      // backend recovered. A GENUINE edit still differs, still saves, and
      // recovers the store — that trade (an unreadable library is replaced
      // by the user's next deliberate change) is the documented one.
      console.warn("[engine-jam] asset library load failed:", cause);
      persisted = JSON.stringify([]);
      return [];
    },
  );

  /**
   * Saves CHAIN, rooted at the LOAD: an upload still in flight when the next
   * change fires must finish before the next save starts, or the slower
   * older request could repoint the store at the stale payload after the
   * newer one landed. And no save may start before the initial load has
   * settled — a user editing during a slow load would otherwise save first
   * and have the late load overwrite `persisted` (and the adapter's own
   * basis) with what the store held BEFORE their edit.
   */
  let tail: Promise<void> = initial.then(() => undefined);

  /** Chain one save step; dedupe happens at execution, against every prior. */
  const enqueue = (items: readonly unknown[]): void => {
    const serialised = JSON.stringify(items);
    tail = tail.then(() => {
      if (serialised === persisted) return;
      return library.save(items).then(
        () => {
          persisted = serialised;
        },
        (cause: unknown) => {
          // `persisted` unchanged, so the NEXT change retries the write — and
          // a board closed after a failed save loses only what a failed save
          // loses, which the console at least admits to.
          console.warn("[engine-jam] asset library save failed:", cause);
        },
      );
    });
  };

  /** Fire a still-debouncing edit NOW instead of waiting out the timer. */
  const flushPending = (): void => {
    if (cancel === null || latest === null) return;
    cancel();
    cancel = null;
    enqueue(latest);
  };

  /**
   * The debounce window is also an UNLOAD window: a refresh or tab close in
   * it never reaches unmount, so the pending edit would die with the page.
   * `visibilitychange`→hidden and `pagehide` fire BEFORE teardown on those
   * paths — flushing there starts the save while requests can still leave.
   * Best effort by nature: a request in flight when the page truly dies can
   * still be dropped by the browser; this closes the common reload case, not
   * the laws of physics.
   */
  const doc = typeof document === "undefined" ? null : document;
  const onHidden = (): void => {
    if (doc?.visibilityState === "hidden") flushPending();
  };
  const onPageHide = (): void => {
    flushPending();
  };
  const win = typeof window === "undefined" ? null : window;
  doc?.addEventListener("visibilitychange", onHidden);
  win?.addEventListener("pagehide", onPageHide);
  const unlisten = (): void => {
    doc?.removeEventListener("visibilitychange", onHidden);
    win?.removeEventListener("pagehide", onPageHide);
  };

  const external = library.changes?.bind(library);

  return {
    initial,
    ...(external === undefined
      ? {}
      : {
          external: (listener: (items: readonly unknown[]) => void) =>
            external((items) => {
              // A closed session's canvas is gone; nothing to merge into.
              if (!closed) listener(items);
            }),
        }),
    changed: (items) => {
      if (closed) return;
      latest = items;
      cancel?.();
      cancel = wait(debounceMs, () => {
        cancel = null;
        enqueue(items);
      });
    },
    abort: () => {
      closed = true;
      cancel?.();
      cancel = null;
      unlisten();
    },
    close: () => {
      if (closed) return;
      closed = true;
      // FLUSH, not drop: an import made inside the debounce window and then a
      // board switch is the ordinary way people leave — the canvas destroys
      // its per-instance library on unmount, so a cancelled save is a LOST
      // edit, not a delayed one. Account safety on a sign-out race is the
      // ADAPTER's guard (the pointer write is bound to the owning session),
      // which is what makes flushing safe here.
      flushPending();
      unlisten();
    },
  };
};
