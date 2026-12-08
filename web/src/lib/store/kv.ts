// Local storage for this browser.
//
// Two IndexedDB object stores:
//
//   meta   small plain values that are needed before anything is unlocked:
//          which account was last used here and browser preferences
//   kv     everything else, as opaque bytes. Callers seal values before they
//          get here (see sealed.ts), so this store only ever sees ciphertext.
//
// The same interface has an in-memory implementation for tests and for
// browsers that refuse IndexedDB (some private modes).

import type { Bytes } from '../bytes';

export type Write = [key: string, value: Bytes | null];

export interface KV {
  get(key: string): Promise<Bytes | undefined>;
  /** Every entry whose key starts with `prefix`, in key order. */
  list(prefix: string): Promise<[string, Bytes][]>;
  /** The last `limit` entries under `prefix` that sort before `before`, in key order. */
  tail(prefix: string, limit: number, before?: string): Promise<[string, Bytes][]>;
  /** Apply all writes atomically; a `null` value deletes the key. */
  write(writes: Write[]): Promise<void>;
  clear(prefix: string): Promise<void>;
}

export interface Meta {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
}

export interface Storage {
  kv: KV;
  meta: Meta;
  persistent: boolean;
}

const END = '￿';

export class MemoryKV implements KV {
  private map = new Map<string, Bytes>();

  async get(key: string) {
    return this.map.get(key);
  }

  private under(prefix: string): [string, Bytes][] {
    return [...this.map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async list(prefix: string) {
    return this.under(prefix);
  }

  async tail(prefix: string, limit: number, before?: string) {
    const all = this.under(prefix).filter(([k]) => before === undefined || k < before);
    return all.slice(Math.max(0, all.length - limit));
  }

  async write(writes: Write[]) {
    for (const [key, value] of writes) {
      if (value === null) this.map.delete(key);
      else this.map.set(key, value);
    }
  }

  async clear(prefix: string) {
    for (const key of [...this.map.keys()]) if (key.startsWith(prefix)) this.map.delete(key);
  }
}

export class MemoryMeta implements Meta {
  private map = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.map.get(key) as T | undefined;
  }
  async set(key: string, value: unknown) {
    this.map.set(key, value);
  }
  async del(key: string) {
    this.map.delete(key);
  }
}

export const memoryStorage = (): Storage => ({ kv: new MemoryKV(), meta: new MemoryMeta(), persistent: false });

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('storage transaction was aborted'));
  });
}

class IdbKV implements KV {
  constructor(private db: IDBDatabase) {}

  get(key: string) {
    return done<Bytes | undefined>(this.db.transaction('kv').objectStore('kv').get(key));
  }

  async list(prefix: string) {
    const store = this.db.transaction('kv').objectStore('kv');
    const range = IDBKeyRange.bound(prefix, prefix + END);
    const [keys, values] = await Promise.all([done(store.getAllKeys(range)), done(store.getAll(range))]);
    return keys.map((k, i) => [k as string, values[i] as Bytes] as [string, Bytes]);
  }

  tail(prefix: string, limit: number, before?: string) {
    const store = this.db.transaction('kv').objectStore('kv');
    const range = IDBKeyRange.bound(prefix, before ?? prefix + END, false, before !== undefined);
    return new Promise<[string, Bytes][]>((resolve, reject) => {
      const out: [string, Bytes][] = [];
      const cursor = store.openCursor(range, 'prev');
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c || out.length >= limit) return resolve(out.reverse());
        out.push([c.key as string, c.value as Bytes]);
        c.continue();
      };
    });
  }

  write(writes: Write[]) {
    if (!writes.length) return Promise.resolve();
    // "relaxed" skips the wait for the disk flush. The server keeps messages
    // until they are acknowledged, so nothing is lost if the tab dies here.
    const tx = this.db.transaction('kv', 'readwrite', { durability: 'relaxed' });
    const store = tx.objectStore('kv');
    for (const [key, value] of writes) {
      if (value === null) store.delete(key);
      else store.put(value, key);
    }
    return finished(tx);
  }

  clear(prefix: string) {
    const tx = this.db.transaction('kv', 'readwrite');
    tx.objectStore('kv').delete(IDBKeyRange.bound(prefix, prefix + END));
    return finished(tx);
  }
}

class IdbMeta implements Meta {
  constructor(private db: IDBDatabase) {}
  get<T>(key: string) {
    return done<T | undefined>(this.db.transaction('meta').objectStore('meta').get(key));
  }
  set(key: string, value: unknown) {
    const tx = this.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(value, key);
    return finished(tx);
  }
  del(key: string) {
    const tx = this.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').delete(key);
    return finished(tx);
  }
}

let opened: Promise<Storage> | null = null;

/** Open the browser database, falling back to memory if it is unavailable. */
export function openStorage(): Promise<Storage> {
  opened ??= new Promise<Storage>((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(memoryStorage());
    let request: IDBOpenDBRequest;
    try {
      // The database keeps the app's first name: a browser cannot rename one,
      // and this is where each device's keys live.
      request = indexedDB.open('airlock', 1);
    } catch {
      return resolve(memoryStorage());
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab upgraded the schema: let it, and reload into the new one.
      db.onversionchange = () => db.close();
      resolve({ kv: new IdbKV(db), meta: new IdbMeta(db), persistent: true });
    };
    request.onerror = () => resolve(memoryStorage());
    request.onblocked = () => resolve(memoryStorage());
  });
  return opened;
}
