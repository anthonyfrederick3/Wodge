// What every client must do, run against each implementation. The web client
// talks to the real server; the in-memory one stands alone.
//
// Errors are matched by name and fields, not by class: each simulated web
// browser loads its own copy of the modules.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Client, EventName } from '../src/client/contract';
import { MemoryBrowser, MemoryServer } from '../src/client/memory';
import { type TestServer, startServer, unique, until } from './server';

vi.setConfig({ testTimeout: 60_000 });

const PASS = 'correct horse battery staple';

interface Backend {
  /** Open a page. The same profile again is a reload. */
  open(profile?: unknown): Promise<Client>;
  profile(): Promise<unknown>;
  stop(): void;
}

async function webBackend(opts?: { dev: boolean }): Promise<Backend> {
  const server: TestServer = await startServer(opts);
  const profile = async () => (await import('../src/lib/store/kv')).memoryStorage();
  return {
    profile,
    async open(storage) {
      vi.resetModules();
      const { createWebClient } = await import('../src/client/web');
      return createWebClient({ base: server.base, storage: (storage as Awaited<ReturnType<typeof profile>>) ?? (await profile()) });
    },
    stop: () => server.stop(),
  };
}

async function memoryBackend(initialized = true): Promise<Backend> {
  const server = new MemoryServer({ initialized });
  return {
    profile: async () => new MemoryBrowser(),
    open: async (browser) => server.client(browser as MemoryBrowser | undefined),
    stop() {},
  };
}

const implementations = [
  { name: 'web', start: () => webBackend(), startEmpty: () => webBackend({ dev: false }) },
  { name: 'memory', start: () => memoryBackend(), startEmpty: () => memoryBackend(false) },
];

describe.each(implementations)('$name client', ({ start, startEmpty }) => {
  let backend: Backend;
  const opened: Client[] = [];

  beforeAll(async () => void (backend = await start()), 20_000);
  afterAll(async () => {
    for (const c of opened) await c.identity.lock();
    backend?.stop();
  });

  async function page(profile?: unknown): Promise<Client> {
    const c = await backend.open(profile);
    opened.push(c);
    await c.identity.boot();
    return c;
  }

  const live = (c: Client) => until(() => c.account?.messaging.link === 'online' && c.account.messaging.synced, 'the live connection');

  async function person(name: string, profile?: unknown) {
    const c = await page(profile);
    const username = unique(name);
    const { recoveryKey } = await c.identity.signUp({ username, displayName: name, passphrase: PASS });
    await live(c);
    return { c, username, recoveryKey, uid: c.identity.me!.uid, ...c.account! };
  }

  async function secondBrowser(username: string): Promise<Client> {
    const c = await page();
    await c.identity.signIn(username, PASS);
    await live(c);
    return c;
  }

  /** Counts events, to see that live updates arrive without asking. */
  function count(c: Client, name: EventName): () => number {
    let n = 0;
    c.on(name, () => n++);
    return () => n;
  }

  describe('identity', () => {
    it('signs up, needs the passphrase after a reload, locks and signs in as the same device', async () => {
      const profile = await backend.profile();
      const c = await page(profile);
      expect(c.identity.phase).toBe('signed-out');
      expect(c.account).toBeNull();
      const seen: string[] = [];
      c.on('unlocked', ({ me }) => seen.push(`unlocked ${me.displayName} ${c.account !== null}`));
      c.on('locked', ({ me }) => seen.push(`locked ${me.displayName} ${c.account !== null}`));
      const username = unique('ada');
      const { recoveryKey } = await c.identity.signUp({ username, displayName: 'Ada', passphrase: PASS });
      expect(recoveryKey).toMatch(/^(\w{4}-){7}\w{4}$/);
      expect(c.identity.phase).toBe('ready');
      const me = c.identity.me!;
      expect(me).toMatchObject({ username, displayName: 'Ada' });

      const reloaded = await page(profile);
      expect(reloaded.identity).toMatchObject({ phase: 'signed-out', me: null, remembered: null });

      await c.identity.lock('Bye.');
      expect(seen).toEqual(['unlocked Ada true', 'locked Ada true']);
      expect(c.identity).toMatchObject({ phase: 'signed-out', me: null, notice: 'Bye.' });
      expect(c.account).toBeNull();

      await expect(c.identity.signIn(username, 'wrong passphrase entirely')).rejects.toMatchObject({ name: 'ApiError', status: 401 });
      await c.identity.signIn(username, PASS);
      expect(c.identity.me!.deviceId).toBe(me.deviceId);
      expect(await c.identity.devices()).toHaveLength(1);
    });

    it('keeps preferences across a reload and refuses a weak passphrase', async () => {
      const profile = await backend.profile();
      const a = await person('careful', profile);
      await a.c.identity.setPrefs({ autoLockMinutes: 5 });
      const reloaded = await page(profile);
      expect(reloaded.identity.prefs).toEqual({ autoLockMinutes: 5 });
      await expect(reloaded.identity.signUp({ username: unique('weak'), displayName: '', passphrase: 'aaaaaaaaaaaa' })).rejects.toThrow(/strong passphrase/);
    });

    it('creates the account only once the recovery key step is confirmed', async () => {
      const c = await page();
      const username = unique('prepared');
      const { recoveryKey, enroll } = await c.identity.prepareSignUp({ username, displayName: 'P', passphrase: PASS });
      expect(c.identity.phase).toBe('signed-out');
      await enroll();
      expect(c.identity).toMatchObject({ phase: 'ready', isAdmin: false });
      await (await page()).identity.recover(username, recoveryKey, 'another long passphrase');
    });

    it('refuses a taken username', async () => {
      const a = await person('taken');
      const c = await page();
      await expect(c.identity.signUp({ username: a.username, displayName: '', passphrase: PASS })).rejects.toMatchObject({ status: 409, code: 'username_taken' });
    });

    it('recovers, and changing a secret retires the old one and other sessions', async () => {
      const a = await person('grace');
      const b = await page();
      await expect(b.identity.recover(a.username, 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', 'new passphrase number 1')).rejects.toMatchObject({ status: 401 });
      await b.identity.recover(a.username, a.recoveryKey, 'new passphrase number 1');
      expect(b.identity.phase).toBe('ready');
      // The first browser learns that it was signed out at its next request.
      await a.vault.sync().catch(() => {});
      await until(() => a.c.identity.phase === 'signed-out', 'the first browser to be signed out');
      expect(a.c.identity.notice).toMatch(/signed out/);

      await expect(b.identity.changePassphrase('not it', 'new passphrase number 2')).rejects.toMatchObject({ status: 401 });
      await b.identity.changePassphrase('new passphrase number 1', 'new passphrase number 2');
      await a.c.identity.signIn(a.username, 'new passphrase number 2');
      const next = await b.identity.replaceRecoveryKey('new passphrase number 2');
      expect(next).not.toBe(a.recoveryKey);
      await expect((await page()).identity.recover(a.username, a.recoveryKey, 'whatever it takes')).rejects.toMatchObject({ status: 401 });
    });

    it('lists, announces and removes browsers, and keeps an activity log', async () => {
      const a = await person('devices');
      const changes = count(a.c, 'devices');
      const b = await secondBrowser(a.username);
      await until(() => changes() > 0, 'news of the second browser');
      const devices = await a.c.identity.devices();
      expect(devices).toHaveLength(2);
      expect(devices.find((d) => d.current)!.id).toBe(a.c.identity.me!.deviceId);
      await a.c.identity.removeDevice(b.identity.me!.deviceId);
      await until(() => b.identity.phase === 'signed-out', 'the removed browser to lock');

      const log = await a.c.identity.activity();
      expect(log.intact).toBe(true);
      expect(log.count).toBe(log.entries.length);
      expect(log.entries.map((e) => e.kind)).toEqual(['device_revoked', 'device_added', 'sign_in', 'account_created']);
    });

    it('offers to replace a browser when there are too many', async () => {
      const a = await person('crowd');
      for (let i = 0; i < 7; i++) await (await page()).identity.signIn(a.username, PASS);
      const ninth = await page();
      const error = await ninth.identity.signIn(a.username, PASS).then(
        () => null,
        (e) => e,
      );
      expect(error).toMatchObject({ name: 'TooManyDevices' });
      expect(error.devices).toHaveLength(8);
      await error.retry(a.c.identity.me!.deviceId);
      expect(ninth.identity.phase).toBe('ready');
    });

    it('forgets a browser', async () => {
      const a = await person('forget');
      await a.c.identity.forgetThisBrowser();
      expect(a.c.identity).toMatchObject({ phase: 'signed-out', remembered: null });
      await a.c.identity.signIn(a.username, PASS);
      expect(await a.c.identity.devices()).toHaveLength(1);
    });
  });

  describe('vault', () => {
    it('saves versions, refuses a stale edit and pushes changes to other browsers', async () => {
      const a = await person('vault');
      const b = await secondBrowser(a.username);
      const other = b.account!.vault;
      const updates = count(b, 'vault');
      const item = await a.vault.save(null, { type: 'login', title: 'Mail', password: 'one' });
      expect(item.version).toBe(1);
      await until(() => other.items.get(item.id)?.version === 1, 'the new item in the second browser');
      expect(updates()).toBeGreaterThan(0);

      await a.vault.save(item.id, { ...item.data, password: 'two' }, 1);
      await expect(other.save(item.id, { ...item.data, password: 'stale' }, 1)).rejects.toMatchObject({
        name: 'VersionConflict',
        theirs: { version: 2, data: { password: 'two' } },
      });
      expect((await a.vault.history(item.id)).versions.map((v) => v.v)).toEqual([1, 2]);
      expect((await a.vault.version(item.id, 1)).password).toBe('one');

      await a.vault.trash(item.id);
      expect(a.vault.list()).toHaveLength(0);
      expect(a.vault.list({ trash: true })).toHaveLength(1);
      await a.vault.restore(item.id);
      expect(a.vault.list()).toHaveLength(1);
      await a.vault.destroy(item.id);
      expect(a.vault.items.size).toBe(0);
      await until(() => other.items.size === 0, 'the removal in the second browser');
      await expect(a.vault.version(item.id, 1)).rejects.toMatchObject({ status: 404 });
    });

    it('searches and counts, without looking at secrets', async () => {
      const { vault } = await person('search');
      await vault.save(null, { type: 'login', title: 'Bank', password: 'zebra' });
      await vault.save(null, { type: 'secret', title: 'Deploy', tags: ['prod'], favorite: true, fields: [{ k: 'TOKEN', v: 's3cr3t' }] });
      const titles = (query?: string) => vault.list({ query }).map((i) => i.data.title);
      expect(titles()).toEqual(['Deploy', 'Bank']);
      expect(titles('PROD token')).toEqual(['Deploy']);
      expect(titles('zebra')).toEqual([]);
      expect(vault.list({ type: 'login' })).toHaveLength(1);
      expect(vault.counts()).toEqual({ all: 2, login: 1, note: 0, secret: 1, trash: 0 });
    });
  });

  describe('files', () => {
    it('uploads, downloads, shares by link and removes', async () => {
      const a = await person('files');
      const b = await secondBrowser(a.username);
      const progress = count(a.c, 'transfers');
      const entry = await a.files.upload(new File(['hello'], 'hello.txt', { type: 'text/plain' }));
      expect(entry).toMatchObject({ name: 'hello.txt', size: 5, scope: 'drive', link: false, expires: 0 });
      expect(a.files.entries.map((f) => f.id)).toEqual([entry.id]);
      expect(a.files.usage()).toMatchObject({ count: 1, size: 5 });
      expect(progress()).toBeGreaterThan(1);
      expect(a.c.transfers.list[0]).toMatchObject({ kind: 'upload', state: 'done', done: 5 });
      await until(() => b.account!.files.entries.length === 1, 'the file in the second browser');

      const ref = a.files.ref(entry);
      const manifest = await a.c.transfers.manifest(ref);
      expect(manifest).toMatchObject({ name: 'hello.txt', size: 5 });
      expect(await (await a.c.transfers.download(ref, manifest)).text()).toBe('hello');
      a.c.transfers.clearFinished();
      expect(a.c.transfers.list).toHaveLength(0);

      // Someone without an account needs the key, and the link to be on.
      const stranger = await page();
      const { decodeShare } = await import('../src/lib/crypto/filecrypt');
      const share = decodeShare(a.files.shareLink(entry, 'https://x.example').split('#')[1])!;
      const shared = { id: share.id, key: share.fileKey, own: false };
      await expect(stranger.transfers.manifest(shared)).rejects.toMatchObject({ status: 401 });
      await a.files.setLink(entry.id, true);
      expect(a.files.get(entry.id)!.link).toBe(true);
      expect(await (await stranger.transfers.download(shared, await stranger.transfers.manifest(shared))).text()).toBe('hello');
      await expect(stranger.transfers.manifest({ ...shared, key: new Uint8Array(32) })).rejects.toMatchObject({ status: 401 });
      await a.files.setLink(entry.id, false);
      await expect(stranger.transfers.download(shared, manifest)).rejects.toThrow();

      await a.files.remove(entry.id);
      expect(a.files.entries).toHaveLength(0);
      await expect(a.c.transfers.manifest(ref)).rejects.toMatchObject({ status: 404 });
    });

    it('cancels an upload', async () => {
      const a = await person('cancel');
      const upload = a.files.upload(new File(['never'], 'never.txt'));
      a.c.transfers.list[0].cancel();
      await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
      expect(a.c.transfers.list[0].state).toBe('cancelled');
      await a.files.refresh();
      expect(a.files.entries).toHaveLength(0);
    });
  });

  describe('messaging', () => {
    it('delivers text and files with receipts, unread counts and typed events', async () => {
      const alice = await person('alice');
      const bob = await person('bob');
      await expect(alice.messaging.addContact('nobody-by-this-name')).rejects.toThrow(/Nobody here/);
      await expect(alice.messaging.addContact(alice.username)).rejects.toThrow(/your own/);
      await expect(alice.messaging.sendText(bob.uid, 'too early')).rejects.toThrow(/contact first/);
      const contact = await alice.messaging.addContact(`@${bob.username}`);
      expect(contact).toMatchObject({ uid: bob.uid, verified: false, unread: 0 });

      const unread: number[] = [];
      bob.c.on('contacts', (e) => unread.push(e.unread));
      const threads: (string | null)[] = [];
      alice.c.on('thread', (e) => threads.push(e.peer));
      await alice.messaging.openThread(bob.uid);
      await alice.messaging.sendText(bob.uid, '  Hello Bob  ');
      await until(() => unread.includes(1), 'Bob to hear of it');
      expect(bob.messaging.list()[0]).toMatchObject({ uid: alice.uid, unread: 1, last: { text: 'Hello Bob', out: false } });
      await until(() => alice.messaging.thread[0]?.state === 'delivered', 'the receipt');
      expect(threads).toContain(bob.uid);

      await bob.messaging.openThread(alice.uid);
      expect(bob.messaging.unreadTotal()).toBe(0);
      expect(bob.messaging.thread.map((m) => [m.out, m.body])).toEqual([[false, 'Hello Bob']]);
      expect(await bob.messaging.safetyNumber(alice.uid)).toBe(await alice.messaging.safetyNumber(bob.uid));
      await bob.messaging.setVerified(alice.uid, true);
      expect(bob.messaging.contacts.get(alice.uid)!.verified).toBe(true);

      const { fromChatFile, toChatFile } = await import('../src/client');
      const file = await alice.files.upload(new File(['numbers'], 'q3.csv'), { scope: 'transfer' });
      expect(file.expires).toBeGreaterThan(Date.now());
      await alice.messaging.sendFile(bob.uid, toChatFile(file), 'Here');
      await until(() => bob.messaging.thread.at(-1)?.kind === 'file', 'the file');
      const ref = fromChatFile(bob.messaging.thread.at(-1)!.file!);
      expect(await (await bob.c.transfers.download(ref, await bob.c.transfers.manifest(ref))).text()).toBe('numbers');

      await bob.messaging.removeContact(alice.uid);
      expect(bob.messaging.contacts.size).toBe(0);
      expect(bob.messaging.threadPeer).toBeNull();
    });

    it('queues for someone who is away and copies to the sender’s other browsers', async () => {
      const alice = await person('alice');
      const bob = await person('bob');
      const second = await secondBrowser(alice.username);
      await alice.messaging.addContact(bob.username);
      await bob.c.identity.lock();
      for (const text of ['one', 'two', 'three']) await alice.messaging.sendText(bob.uid, text);
      await until(() => second.account!.messaging.contacts.get(bob.uid)?.last?.text === 'three', 'the copies');
      await second.account!.messaging.openThread(bob.uid);
      expect(second.account!.messaging.thread.map((m) => [m.out, m.body])).toEqual([
        [true, 'one'],
        [true, 'two'],
        [true, 'three'],
      ]);

      await bob.c.identity.signIn(bob.username, PASS);
      await live(bob.c);
      const { messaging } = bob.c.account!;
      expect(messaging.unreadTotal()).toBe(3);
      await messaging.openThread(alice.uid);
      expect(messaging.thread.map((m) => m.body)).toEqual(['one', 'two', 'three']);
    });
  });

  describe('server operation', () => {
    it('is set up, sealed, unsealed and rotated', async () => {
      const empty = await startEmpty();
      try {
        const c = await empty.open();
        await c.identity.boot();
        expect(c.identity.phase).toBe('setup');
        const keys = await c.server.init(3, 2);
        expect(keys.shares).toHaveLength(3);
        await expect(c.server.init(1, 1)).rejects.toMatchObject({ status: 409 });
        await c.identity.refreshHealth();
        expect(c.identity.phase).toBe('signed-out');
        expect(c.identity.health).toMatchObject({ sealed: false, seal: { shares: 3, threshold: 2 } });

        await expect(c.server.status('wrong')).rejects.toMatchObject({ status: 401 });
        const { term } = await c.server.rotate(keys.operatorToken);
        expect(await c.server.status(keys.operatorToken)).toMatchObject({ term, counts: { users: 0 } });
        await c.server.seal(keys.operatorToken);
        await c.identity.refreshHealth();
        expect(c.identity.phase).toBe('sealed');
        await expect(c.identity.signIn('anyone', PASS)).rejects.toMatchObject({ status: 503, code: 'sealed' });

        await expect(c.server.unseal('nonsense')).rejects.toMatchObject({ status: 400 });
        expect(await c.server.unseal(keys.shares[0])).toMatchObject({ sealed: true, progress: 1 });
        await c.server.resetUnseal();
        expect(await c.server.unseal(keys.shares[1])).toMatchObject({ sealed: true, progress: 1 });
        expect(await c.server.unseal(keys.shares[2])).toMatchObject({ sealed: false });
        await c.identity.refreshHealth();
        expect(c.identity.phase).toBe('signed-out');
      } finally {
        empty.stop();
      }
    });
  });
});

describe('memory client extras', () => {
  it('simulates a lost network, with failed messages that can be retried', async () => {
    const server = new MemoryServer();
    const [a, b] = [server.client(), server.client()];
    await a.identity.boot();
    await b.identity.boot();
    await a.identity.signUp({ username: 'alice', displayName: 'Alice', passphrase: PASS });
    await b.identity.signUp({ username: 'bob', displayName: 'Bob', passphrase: PASS });
    const chat = a.account!.messaging;
    const bob = await chat.addContact('bob');
    await chat.openThread(bob.uid);
    server.setOnline(false);
    expect(chat.link).toBe('offline');
    await chat.sendText(bob.uid, 'hello?');
    expect(chat.thread[0]).toMatchObject({ state: 'failed' });
    await expect(a.account!.vault.sync()).rejects.toMatchObject({ code: 'offline' });
    server.setOnline(true);
    await chat.retry(bob.uid, chat.thread[0].id);
    expect(chat.thread).toHaveLength(1);
    expect(chat.thread[0].state).toBe('delivered');
    expect(b.account!.messaging.unreadTotal()).toBe(1);
  });
});
