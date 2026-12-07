// The vault: small secrets, encrypted in the browser, versioned on the server.
//
// Each item has its own random key. The item key is wrapped with the account's
// vault key and travels with the item:
//
//   blob = 0x01 || seal(vault key, item key) || seal(item key, JSON)
//
// Both layers are bound to the item id, so the server cannot swap one item's
// contents for another's. The server sees an id, a version number, timestamps
// and ciphertext; titles, usernames and tags are inside the ciphertext.
//
// The server works like OpenBao's KV v2 engine: every save is a new version,
// writes are check-and-set, delete is soft. This module keeps a decrypted copy
// in memory for instant search and a ciphertext copy in IndexedDB so the vault
// is on screen before the network answers.

import { ApiError, api } from './api';
import { type Bytes, b64, concat, fromUtf8, random, randomId, unb64, utf8 } from './bytes';
import { CryptoError, open, seal } from './crypto/primitives';
import type { Unlocked } from './session';

export type ItemType = 'login' | 'note' | 'secret';

export interface Field {
  k: string;
  v: string;
}

export interface ItemData {
  type: ItemType;
  title: string;
  favorite?: boolean;
  tags?: string[];
  /** login */
  username?: string;
  password?: string;
  url?: string;
  /** secret: named values, like a KV secret */
  fields?: Field[];
  /** all types */
  notes?: string;
}

export interface Item {
  id: string;
  version: number;
  created: number;
  updated: number;
  deleted: boolean;
  data: ItemData;
  /** Lowercased text used by search. */
  haystack: string;
}

interface Stored {
  version: number;
  created: number;
  updated: number;
  deleted: boolean;
  blob: string;
}

interface Remote extends Omit<Stored, 'blob'> {
  id: string;
  destroyed: boolean;
  data: string | null;
}

export class VersionConflict extends Error {
  constructor(readonly theirs: Item | null) {
    super('This item was changed somewhere else while you were editing it.');
    this.name = 'VersionConflict';
  }
}

const WRAPPED = 72;

function itemAad(kind: string, id: string): Bytes {
  return utf8(`airlock/v1/${kind}/${id}`);
}

export function sealItem(vaultKey: Bytes, id: string, data: ItemData): string {
  const itemKey = random(32);
  return b64(
    concat(
      Uint8Array.of(1),
      seal(vaultKey, itemKey, itemAad('item-key', id)),
      seal(itemKey, utf8(JSON.stringify(data)), itemAad('item', id)),
    ),
  );
}

export function openItem(vaultKey: Bytes, id: string, blob: string): ItemData {
  const bytes = unb64(blob);
  if (bytes[0] !== 1 || bytes.length < 1 + WRAPPED + 40) throw new CryptoError('unknown item format');
  const itemKey = open(vaultKey, bytes.subarray(1, 1 + WRAPPED), itemAad('item-key', id));
  return JSON.parse(fromUtf8(open(itemKey, bytes.subarray(1 + WRAPPED), itemAad('item', id)))) as ItemData;
}

function haystack(d: ItemData): string {
  return [d.title, d.username, d.url, ...(d.tags ?? []), ...(d.fields ?? []).map((f) => f.k)]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

export type VaultListener = () => void;

export class Vault {
  items = new Map<string, Item>();
  rev = 0;
  /** True once the local copy has been read; the list can render. */
  loaded = false;
  /** True once the server has confirmed the current revision. */
  synced = false;
  private listeners = new Set<VaultListener>();
  private syncing: Promise<void> | null = null;
  private again = false;

  constructor(private u: Unlocked) {}

  watch(fn: VaultListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private accept(id: string, s: Stored): Item | null {
    try {
      const data = openItem(this.u.keys.vaultKey, id, s.blob);
      const item: Item = {
        id,
        version: s.version,
        created: s.created,
        updated: s.updated,
        deleted: s.deleted,
        data,
        haystack: haystack(data),
      };
      this.items.set(id, item);
      return item;
    } catch {
      return null;
    }
  }

  /** Read the local copy. Fast: no network. */
  async load(): Promise<void> {
    if (this.loaded) return;
    const [rev, rows] = await Promise.all([this.u.store.get<number>('vault-rev'), this.u.store.list<Stored>('vault/')]);
    for (const [key, stored] of rows) this.accept(key.slice('vault/'.length), stored);
    this.rev = rev ?? 0;
    this.loaded = true;
    this.emit();
  }

  /** Fetch what changed since the last sync. Calls made meanwhile are merged into one more round. */
  sync(): Promise<void> {
    if (this.syncing) {
      this.again = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      try {
        do {
          this.again = false;
          await this.pull();
        } while (this.again);
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  private async pull(): Promise<void> {
    await this.load();
    const res = await api<{ rev: number; items: Remote[] }>('GET', `/vault/items?since=${this.rev}`);
    const changes: [string, unknown | null][] = [];
    for (const r of res.items) {
      if (r.destroyed || r.data === null) {
        this.items.delete(r.id);
        changes.push([`vault/${r.id}`, null]);
        continue;
      }
      const stored: Stored = { version: r.version, created: r.created, updated: r.updated, deleted: r.deleted, blob: r.data };
      if (this.accept(r.id, stored)) changes.push([`vault/${r.id}`, stored]);
    }
    const moved = res.rev !== this.rev;
    this.rev = res.rev;
    if (moved || changes.length) {
      changes.push(['vault-rev', res.rev]);
      await this.u.store.write(changes);
    }
    const first = !this.synced;
    this.synced = true;
    if (changes.length || first) this.emit();
  }

  /** Items in the order the list shows them: favourites first, then by title. */
  list(opts: { query?: string; type?: ItemType | 'all'; trash?: boolean } = {}): Item[] {
    const words = (opts.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const out: Item[] = [];
    for (const item of this.items.values()) {
      if (item.deleted !== !!opts.trash) continue;
      if (opts.type && opts.type !== 'all' && item.data.type !== opts.type) continue;
      if (words.length && !words.every((w) => item.haystack.includes(w))) continue;
      out.push(item);
    }
    return out.sort(
      (a, b) =>
        Number(!!b.data.favorite) - Number(!!a.data.favorite) ||
        a.data.title.localeCompare(b.data.title, undefined, { sensitivity: 'base' }),
    );
  }

  counts(): { all: number; login: number; note: number; secret: number; trash: number } {
    const c = { all: 0, login: 0, note: 0, secret: 0, trash: 0 };
    for (const item of this.items.values()) {
      if (item.deleted) c.trash++;
      else {
        c.all++;
        c[item.data.type]++;
      }
    }
    return c;
  }

  /**
   * Save a new item (`id` null) or a new version of an existing one. The write
   * succeeds only if the server still holds the version this edit started from.
   */
  async save(id: string | null, data: ItemData, basedOn = 0): Promise<Item> {
    const itemId = id ?? randomId();
    const blob = sealItem(this.u.keys.vaultKey, itemId, data);
    let res: { version: number; rev: number; created: number; updated: number };
    try {
      res = await api('PUT', `/vault/items/${itemId}`, { cas: basedOn, data: blob });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'version_conflict') {
        await this.sync();
        throw new VersionConflict(this.items.get(itemId) ?? null);
      }
      throw e;
    }
    const stored: Stored = { version: res.version, created: res.created, updated: res.updated, deleted: false, blob };
    const item = this.accept(itemId, stored)!;
    await this.commit(res.rev, [[`vault/${itemId}`, stored]]);
    return item;
  }

  /** Record a change made by this browser. If the server moved further, pull the rest. */
  private async commit(rev: number, changes: [string, unknown | null][]): Promise<void> {
    const contiguous = rev === this.rev + 1;
    if (contiguous) {
      this.rev = rev;
      changes.push(['vault-rev', rev]);
    }
    await this.u.store.write(changes);
    this.emit();
    if (!contiguous) void this.sync().catch(() => {});
  }

  private async flag(id: string, path: string, deleted: boolean): Promise<void> {
    const item = this.items.get(id);
    if (!item) return;
    const res = await api<{ rev: number }>(path ? 'POST' : 'DELETE', `/vault/items/${id}${path}`);
    item.deleted = deleted;
    const stored = await this.u.store.get<Stored>(`vault/${id}`);
    await this.commit(res.rev, stored ? [[`vault/${id}`, { ...stored, deleted }]] : []);
  }

  /** Move to the trash. Versions are kept and the item can be restored. */
  trash(id: string): Promise<void> {
    return this.flag(id, '', true);
  }

  restore(id: string): Promise<void> {
    return this.flag(id, '/undelete', false);
  }

  /** Erase every version on the server. This cannot be undone. */
  async destroy(id: string): Promise<void> {
    const res = await api<{ rev: number }>('POST', `/vault/items/${id}/destroy`);
    this.items.delete(id);
    await this.commit(res.rev, [[`vault/${id}`, null]]);
  }

  async history(id: string): Promise<{ current: number; versions: { v: number; created: number }[] }> {
    return api('GET', `/vault/items/${id}/versions`);
  }

  async version(id: string, v: number): Promise<ItemData> {
    const res = await api<{ data: string }>('GET', `/vault/items/${id}/versions/${v}`);
    return openItem(this.u.keys.vaultKey, id, res.data);
  }
}

// ------------------------------------------------------------ generator

const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*-_=+?';

/** Uniform random index below `n`, without modulo bias. */
function below(n: number): number {
  const limit = 256 - (256 % n);
  for (;;) {
    const [byte] = random(1);
    if (byte < limit) return byte % n;
  }
}

export interface GeneratorOptions {
  length: number;
  symbols: boolean;
}

/** A random password that always contains every selected character class. */
export function generatePassword(opts: GeneratorOptions = { length: 20, symbols: true }): string {
  const classes = [LOWER, UPPER, DIGITS, ...(opts.symbols ? [SYMBOLS] : [])];
  const all = classes.join('');
  const length = Math.max(opts.length, classes.length);
  const out: string[] = classes.map((c) => c[below(c.length)]);
  while (out.length < length) out.push(all[below(all.length)]);
  for (let i = out.length - 1; i > 0; i--) {
    const j = below(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}
