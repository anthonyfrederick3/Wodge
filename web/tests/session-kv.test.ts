import { describe, expect, it } from 'vitest';
import { MemoryKV } from '../src/lib/store/kv';
import { SessionKV } from '../src/lib/store/session-kv';

describe('web session storage', () => {
  const ns = 'u/account/';
  const ciphertext = new Uint8Array([1, 2, 3]);

  it('persists key state while keeping newly written application data in memory', async () => {
    const disk = new MemoryKV();
    const session = new SessionKV(disk, ns);
    await session.write([
      [ns + 'device', ciphertext],
      [ns + 'sess/user/device', ciphertext],
      [ns + 'pin/user', ciphertext],
      [ns + 'msg/user/1', ciphertext],
      [ns + 'contact/user', ciphertext],
      [ns + 'files-cache', ciphertext],
    ]);
    expect((await disk.list(ns)).map(([key]) => key.slice(ns.length))).toEqual(['device', 'pin/user', 'sess/user/device']);
    expect(await session.get(ns + 'msg/user/1')).toEqual(ciphertext);
    expect(await session.get(ns + 'files-cache')).toEqual(ciphertext);
    const reloaded = new SessionKV(disk, ns);
    expect(await reloaded.get(ns + 'msg/user/1')).toBeUndefined();
    expect(await reloaded.get(ns + 'pin/user')).toEqual(ciphertext);
  });

  it('clears replaceable caches and preserves legacy history until explicitly discarded', async () => {
    const disk = new MemoryKV();
    await disk.write([
      [ns + 'vault-rev', ciphertext],
      [ns + 'vault/item', ciphertext],
      [ns + 'msg/user/1', ciphertext],
      [ns + 'contact/user', ciphertext],
      ['u/other/msg/user/1', ciphertext],
    ]);
    const session = new SessionKV(disk, ns);
    await session.migrate();
    expect(await disk.get(ns + 'vault/item')).toBeUndefined();
    expect(await session.hasLegacyHistory()).toBe(true);
    expect(await session.tail(ns + 'msg/user/', 1)).toEqual([[ns + 'msg/user/1', ciphertext]]);
    await session.write([[ns + 'msg/user/2', ciphertext]]);
    await session.discardLegacyHistory();
    expect(await session.hasLegacyHistory()).toBe(false);
    expect(await session.get(ns + 'msg/user/1')).toBeUndefined();
    expect(await session.get(ns + 'msg/user/2')).toEqual(ciphertext);
    expect(await disk.get('u/other/msg/user/1')).toEqual(ciphertext);
  });
});
