import { MemoryKV, type KV, type Write } from './kv';
import type { Bytes } from '../bytes';

/**
 * Persist keys and ratchet state, which must survive reload without rewinding
 * a ratchet. Application data written by this client lives in memory.
 * Existing local-only history remains readable until the user removes it.
 */
export class SessionKV implements KV {
  private readonly memory = new MemoryKV();
  private readonly shadowed = new Set<string>();

  constructor(private readonly disk: KV, private readonly namespace: string) {}

  private keyRecord(name: string): boolean {
    const key = name.slice(this.namespace.length);
    return key === 'device' || key.startsWith('opk/') || key.startsWith('sess/') || key.startsWith('mk/') || key.startsWith('pin/');
  }

  private legacyHistory(name: string): boolean {
    const key = name.slice(this.namespace.length);
    return key.startsWith('msg/') || key.startsWith('contact/');
  }

  async migrate(): Promise<void> {
    const rows = await this.disk.list(this.namespace);
    await this.disk.write(rows
      .filter(([key]) => !this.keyRecord(key) && !this.legacyHistory(key))
      .map(([key]) => [key, null]));
  }

  async hasLegacyHistory(): Promise<boolean> {
    return (await this.disk.list(this.namespace)).some(([key]) => this.legacyHistory(key));
  }

  async discardLegacyHistory(): Promise<void> {
    const rows = await this.disk.list(this.namespace);
    await this.disk.write(rows
      .filter(([key]) => this.legacyHistory(key))
      .map(([key]) => [key, null]));
  }

  async get(key: string): Promise<Bytes | undefined> {
    if (this.keyRecord(key)) return this.disk.get(key);
    if (this.legacyHistory(key) && !this.shadowed.has(key)) return this.disk.get(key);
    return this.memory.get(key);
  }

  async list(prefix: string): Promise<[string, Bytes][]> {
    const saved = (await this.disk.list(prefix)).filter(([key]) =>
      this.keyRecord(key) || (this.legacyHistory(key) && !this.shadowed.has(key)),
    );
    return [...saved, ...(await this.memory.list(prefix))].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  }

  async tail(prefix: string, limit: number, before?: string): Promise<[string, Bytes][]> {
    const memory = await this.memory.tail(prefix, limit, before);
    // Ask for extra disk rows when in-memory changes hide old versions.
    const saved = (await this.disk.tail(prefix, limit + this.shadowed.size, before)).filter(([key]) =>
      this.keyRecord(key) || (this.legacyHistory(key) && !this.shadowed.has(key)),
    );
    return [...memory, ...saved].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).slice(-limit);
  }

  async write(writes: Write[]): Promise<void> {
    const persistent: Write[] = [];
    const transient: Write[] = [];
    for (const entry of writes) {
      (this.keyRecord(entry[0]) ? persistent : transient).push(entry);
    }
    if (persistent.length) await this.disk.write(persistent);
    await this.memory.write(transient);
    for (const [key] of transient) if (this.legacyHistory(key)) this.shadowed.add(key);
  }

  async clear(prefix: string): Promise<void> {
    await this.disk.clear(prefix);
    await this.memory.clear(prefix);
    for (const key of this.shadowed) if (key.startsWith(prefix)) this.shadowed.delete(key);
  }
}
