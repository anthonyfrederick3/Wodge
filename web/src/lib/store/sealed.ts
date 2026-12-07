// An account's private view of the local store. Every value is JSON, sealed
// with the account's local key and bound to its own key name, so a record
// cannot be read without unlocking and cannot be moved to another name.

import { type Bytes, fromUtf8, utf8 } from '../bytes';
import { open, seal } from '../crypto/primitives';
import type { KV, Write } from './kv';

export type Change = [key: string, value: unknown | null];

export class SealedStore {
  private ns: string;

  constructor(
    private kv: KV,
    private key: Bytes,
    uid: string,
  ) {
    this.ns = `u/${uid}/`;
  }

  private open<T>(name: string, data: Bytes): T {
    return JSON.parse(fromUtf8(open(this.key, data, utf8(name)))) as T;
  }

  async get<T>(key: string): Promise<T | undefined> {
    const name = this.ns + key;
    const data = await this.kv.get(name);
    return data ? this.open<T>(name, data) : undefined;
  }

  private decode<T>(rows: [string, Bytes][]): [string, T][] {
    const out: [string, T][] = [];
    for (const [name, data] of rows) {
      try {
        out.push([name.slice(this.ns.length), this.open<T>(name, data)]);
      } catch {
        // A record that no longer opens is skipped rather than breaking the list.
      }
    }
    return out;
  }

  async list<T>(prefix: string): Promise<[string, T][]> {
    return this.decode<T>(await this.kv.list(this.ns + prefix));
  }

  async tail<T>(prefix: string, limit: number, before?: string): Promise<[string, T][]> {
    const rows = await this.kv.tail(this.ns + prefix, limit, before === undefined ? undefined : this.ns + before);
    return this.decode<T>(rows);
  }

  /** Apply several changes atomically; `null` deletes. */
  write(changes: Change[]): Promise<void> {
    const writes: Write[] = changes.map(([key, value]) => {
      const name = this.ns + key;
      return [name, value === null ? null : seal(this.key, utf8(JSON.stringify(value)), utf8(name))];
    });
    return this.kv.write(writes);
  }

  put(key: string, value: unknown): Promise<void> {
    return this.write([[key, value]]);
  }

  del(key: string): Promise<void> {
    return this.write([[key, null]]);
  }

  /** Remove everything under a prefix, or everything this account stored here. */
  clear(prefix = ''): Promise<void> {
    return this.kv.clear(this.ns + prefix);
  }
}
