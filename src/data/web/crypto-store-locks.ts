import type { MatrixClient } from "matrix-js-sdk";

// The IndexedDB crypto-store DB naming + the multi-tab Web-Lock lifecycle, extracted
// from WebDataLayer (audit-3 A5 god-class slice). Behavior-preserving: WebDataLayer
// delegates every crypto-store DB/lock/sweep/wipe operation here. The only state is
// the held session lock's release fn.

const CRYPTO_DB_PREFIX_ROOT = "chat-crypto:";
const RUST_CRYPTO_DB_SUFFIXES = ["::matrix-sdk-crypto", "::matrix-sdk-crypto-meta"] as const;
// Web Lock name a signed-in tab holds for its session (`${CRYPTO_LOCK_PREFIX}${dbPrefix}`)
// so other tabs' stale-store sweeps see it via navigator.locks.query() and skip
// its live store — IndexedDB is browser-global but a session is per-tab.
const CRYPTO_LOCK_PREFIX = "chat-crypto-lock:";

/**
 * A held crypto-store Web Lock, threaded as a LOCAL value through one login attempt
 * (never shared instance state — overlapping logins must not clobber each other).
 * `prefix` is the crypto DB prefix it guards; `release()` frees it. Adopted for the
 * session by {@link CryptoStoreLocks.acquire}, or released if unused.
 */
export interface CryptoLockHandle {
  prefix: string;
  release: () => void;
}

export class CryptoStoreLocks {
  /** The active session's held Web Lock release fn (null when none is held). */
  private held: (() => void) | null = null;
  /** Whether the crypto store is persisted (locks/sweeps are no-ops if not). */
  private readonly persist: boolean;

  constructor(persist: boolean) {
    this.persist = persist;
  }

  /**
   * Per-session crypto-store DB prefix, keyed by device id so concurrent /
   * replacement sessions never collide and a retired session's wipe can't delete
   * the active session's keys. (Without a prefix, matrix-js-sdk shares one default
   * DB across all clients.)
   */
  dbPrefix(deviceId: string): string {
    return `${CRYPTO_DB_PREFIX_ROOT}${encodeURIComponent(deviceId)}`;
  }

  /**
   * Best-effort wipe of a client's persisted crypto store (E2EE, M5), scoped to
   * `prefix` (the same one passed to initRustCrypto) so only that session's DB is
   * deleted. Guarded for fakes lacking `clearStores`; never throws (a wipe failure
   * must not block logout).
   */
  async wipe(client: MatrixClient, prefix: string | null): Promise<void> {
    const clearStores = (client as { clearStores?: MatrixClient["clearStores"] }).clearStores;
    if (typeof clearStores !== "function") return;
    try {
      await client.clearStores(prefix !== null ? { cryptoDatabasePrefix: prefix } : undefined);
    } catch {
      // Store wipe is best-effort; ignore failures.
    }
  }

  /**
   * Hold a Web Lock naming this session's crypto DB prefix for the session's
   * lifetime, so another tab's {@link sweepExcept} sees it via
   * `navigator.locks.query()` and skips this live store. Released on teardown via
   * {@link releaseHeldLock}. No-op where persistence is off or Web Locks are
   * unavailable.
   *
   * The lock is EXCLUSIVE and keyed by the crypto prefix. With device reuse across
   * reload (invisible reload), two tabs could target the same prefix — so login only
   * reuses a device whose lock it ATOMICALLY acquired (via {@link tryHold}); a second
   * concurrent tab mints a fresh device instead. That pre-acquired lock is adopted
   * here for its session; otherwise this acquires the (brand-new device's,
   * always-free) lock. Thus one tab always owns a given store and this exclusive lock
   * never contends.
   */
  acquire(prefix: string, reuseLock?: CryptoLockHandle | null): void {
    if (!this.persist) {
      reuseLock?.release(); // shouldn't happen (reuse only when persisted); be safe
      return;
    }
    // Adopt a reuse lock pre-acquired by THIS login for exactly this prefix; if it
    // was for a different prefix (server didn't honor the device_id), release it.
    if (reuseLock != null) {
      if (reuseLock.prefix === prefix) {
        this.held = reuseLock.release;
        return;
      }
      reuseLock.release();
    }
    const locks = (navigator as { locks?: LockManager }).locks;
    if (locks === undefined) return;
    // The lock is held while the callback's promise is pending; we resolve it on
    // teardown. Don't await request() — it resolves only once the lock releases.
    void locks.request(
      `${CRYPTO_LOCK_PREFIX}${prefix}`,
      () =>
        new Promise<void>((resolve) => {
          this.held = resolve;
        }),
    );
  }

  /**
   * Atomically acquire the crypto-store Web Lock for `prefix` (device reuse). Uses
   * `ifAvailable` so the check + acquire is a single step — no TOCTOU between two
   * tabs. Returns a held {@link CryptoLockHandle} on success (the caller keeps it
   * LOCAL and either adopts it for the session or releases it), or null if another
   * tab holds it / locks are unavailable — the caller then mints a fresh device.
   */
  tryHold(prefix: string): Promise<CryptoLockHandle | null> {
    const locks = (navigator as { locks?: LockManager }).locks;
    if (locks === undefined) return Promise.resolve(null);
    const name = `${CRYPTO_LOCK_PREFIX}${prefix}`;
    return new Promise<CryptoLockHandle | null>((resolveHandle) => {
      void locks.request(name, { ifAvailable: true }, (lock) => {
        if (lock === null) {
          resolveHandle(null);
          return undefined;
        }
        // The returned promise holds the lock; `release` frees it. Hand the caller a
        // handle bound to this exact lock.
        return new Promise<void>((release) => {
          resolveHandle({ prefix, release });
        });
      });
    });
  }

  /**
   * Best-effort stale crypto-store sweep (E2EE, M5). The SDK creates two IndexedDB
   * databases per Rust crypto prefix. Because our auth/session state is memory-only
   * today, a reload forces a new login/device_id, leaving previous prefixes orphaned
   * unless we sweep them.
   *
   * IndexedDB is browser-global but a session is per-tab, so we must NOT delete a
   * store another open tab is using. Every signed-in tab holds a Web Lock for its
   * prefix (see {@link acquire}); we skip any prefix currently held. Without the Web
   * Locks API we can't tell a live store from an orphan, so we don't sweep. Only our
   * own `chat-crypto:` stores are ever considered.
   */
  async sweepExcept(activePrefix: string | null): Promise<void> {
    if (!this.persist) return;
    const locks = (navigator as { locks?: LockManager }).locks;
    if (locks === undefined) return;
    // Cast to an optional shape: indexedDB is absent at runtime outside a browser
    // even though the DOM lib types it as always-present, and Firefox lacks the
    // enumeration method `databases()`.
    const idb = (
      globalThis as {
        indexedDB?: IDBFactory & { databases?: () => Promise<{ name?: string | null }[]> };
      }
    ).indexedDB;
    if (idb === undefined || typeof idb.databases !== "function") return;

    // Prefixes currently held by a signed-in tab (this one or another) — never delete
    // their stores. Include our own activePrefix directly (our lock is acquired
    // asynchronously and may not be visible to query() yet).
    const held = new Set<string>(activePrefix === null ? [] : [activePrefix]);
    try {
      const snapshot = await locks.query();
      for (const lock of snapshot.held ?? []) {
        if (lock.name?.startsWith(CRYPTO_LOCK_PREFIX) === true) {
          held.add(lock.name.slice(CRYPTO_LOCK_PREFIX.length));
        }
      }
    } catch {
      return; // can't determine which tabs are live → don't risk a live store
    }

    let databases: { name?: string | null }[];
    try {
      databases = await idb.databases();
    } catch {
      return;
    }

    await Promise.all(
      databases.map(async ({ name }) => {
        if (!name) return;
        if (!name.startsWith(CRYPTO_DB_PREFIX_ROOT)) return;
        const suffix = RUST_CRYPTO_DB_SUFFIXES.find((s) => name.endsWith(s));
        if (suffix === undefined) return;
        const prefix = name.slice(0, name.length - suffix.length);
        if (held.has(prefix)) return; // active tab or another live tab's store
        await this.deleteDatabase(name);
      }),
    );
  }

  /** Release the held session lock (teardown), if any. */
  releaseHeldLock(): void {
    this.held?.();
    this.held = null;
  }

  private async deleteDatabase(name: string): Promise<void> {
    try {
      // Cast to an optional shape: in a non-browser env indexedDB is absent at
      // runtime even though the DOM lib types it as always-present.
      const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!idb) return;
      await new Promise<void>((resolve) => {
        const req = idb.deleteDatabase(name);
        req.onsuccess = () => {
          resolve();
        };
        req.onerror = () => {
          resolve();
        };
        req.onblocked = () => {
          resolve();
        };
      });
    } catch {
      // Best-effort stale-store sweep; ignore browsers/private modes that refuse.
    }
  }
}
