import type { PrivateClient } from '../client/rooms';
import type { Wire } from '../client/wire';
import { api } from './api';
import { b64, fromUtf8, unb64, utf8 } from './bytes';
import { open, seal } from './crypto/primitives';
import type { Live } from './live';
import type { Unlocked } from './session';

export class Records implements PrivateClient {
  loaded = false;
  onChange: (name: string | null) => void = () => {};
  private map = new Map<string, unknown>();
  private writes = new Map<string, Promise<unknown>>();

  constructor(private u: Unlocked, live: Live) {
    live.on((f) => {
      if (f.t !== 'private') return;
      this.accept(f.name, f.data);
      this.onChange(f.name);
    });
  }

  private aad(name: string) {
    return utf8(`airlock/v1/private\n${this.u.me.uid}\n${name}`);
  }

  private accept(name: string, data: string | null): void {
    if (data === null) {
      this.map.delete(name);
      return;
    }
    try {
      this.map.set(name, JSON.parse(fromUtf8(open(this.u.keys.privateKey, unb64(data), this.aad(name)))));
    } catch {
      this.map.delete(name);
    }
  }

  async load(): Promise<void> {
    const { records } = await api<Wire<'PrivateRecords'>>('GET', '/private');
    const pending = new Set(this.writes.keys());
    for (const name of [...this.map.keys()]) if (!pending.has(name) && !(name in records)) this.map.delete(name);
    for (const [name, data] of Object.entries(records)) if (!pending.has(name)) this.accept(name, data);
    this.loaded = true;
    this.onChange(null);
  }

  get<T>(name: string): T | undefined {
    return this.map.get(name) as T | undefined;
  }

  names(prefix: string): string[] {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  async set(name: string, value: unknown): Promise<void> {
    const empty = value === null || value === undefined;
    if (empty && !this.map.has(name)) return;
    if (empty) this.map.delete(name);
    else this.map.set(name, structuredClone(value));
    const data = empty ? undefined : b64(seal(this.u.keys.privateKey, utf8(JSON.stringify(value)), this.aad(name)));
    const previous = this.writes.get(name) ?? Promise.resolve();
    const write = previous.catch(() => {}).then(() => api('PUT', `/private/${name}`, { data } satisfies Wire<'PrivateReq'>));
    this.writes.set(name, write);
    this.onChange(name);
    try {
      await write;
    } finally {
      if (this.writes.get(name) === write) this.writes.delete(name);
    }
  }
}
