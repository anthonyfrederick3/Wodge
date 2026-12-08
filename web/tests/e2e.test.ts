// End to end: several simulated browsers against the real server binary.
//
// Each "browser" is a fresh instance of the client modules with its own
// storage, so tokens, keys and ratchets are as separate as they are between
// two people's machines. Build the server first: `cargo build --release`.

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const root = resolve(__dirname, '../..');
const binary = ['release', 'debug'].map((p) => join(root, 'target', p, 'astronote-server')).find(existsSync);

let server: ChildProcess;
let base = '';
let dataDir = '';

function freePort(): Promise<number> {
  return new Promise((done) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

async function browser() {
  vi.resetModules();
  const api = await import('../src/lib/api');
  const sessionModule = await import('../src/lib/session');
  const { memoryStorage } = await import('../src/lib/store/kv');
  const { Vault, VersionConflict } = await import('../src/lib/vault');
  const files = await import('../src/lib/files');
  const { Messenger } = await import('../src/lib/messaging');
  const filecrypt = await import('../src/lib/crypto/filecrypt');
  api.setBase(base);
  const storage = memoryStorage();
  await sessionModule.boot(storage);
  return { api, ...sessionModule, storage, Vault, VersionConflict, files, Messenger, filecrypt };
}

type Browser = Awaited<ReturnType<typeof browser>>;

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const unique = (name: string) => `${name}-${Math.random().toString(36).slice(2, 8)}`;
/** Byte equality without the slow element-by-element diff. */
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
vi.setConfig({ testTimeout: 60_000 });
const PASS = 'correct horse battery staple';

beforeAll(async () => {
  if (!binary) throw new Error('server binary not found: run `cargo build --release` first');
  dataDir = mkdtempSync(join(tmpdir(), 'astronote-e2e-'));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(binary, [], {
    env: { ...process.env, ASTRONOTE_ADDR: `127.0.0.1:${port}`, ASTRONOTE_DATA: dataDir, ASTRONOTE_DEV: '1', ASTRONOTE_WEB: join(dataDir, 'none') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${base}/v1/sys/health`)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('server did not start');
}, 20_000);

afterAll(() => {
  server?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe('accounts', () => {
  it('signs up and requires sign-in again after reload or lock', async () => {
    const b = await browser();
    expect(b.session.phase).toBe('signed-out');
    const name = unique('ada');
    await expect(b.signUp({ username: name, displayName: 'Ada', passphrase: 'aaaaaaaaaaaa' })).rejects.toThrow('Use a strong passphrase');
    const { recoveryKey, enroll } = await b.prepareSignUp({ username: name, displayName: 'Ada', passphrase: PASS });
    expect(b.session.phase).toBe('signed-out');
    expect(b.api.getToken()).toBeNull();
    await enroll();
    expect(b.session.phase).toBe('ready');
    expect(recoveryKey).toMatch(/^(\w{4}-){7}\w{4}$/);
    const uid = b.session.unlocked!.me.uid;
    const deviceId = b.session.unlocked!.me.deviceId;

    // A reload: new module instances over the same storage.
    vi.resetModules();
    const api2 = await import('../src/lib/api');
    const s2 = await import('../src/lib/session');
    api2.setBase(base);
    expect(await b.storage.meta.get('unlock')).toBeUndefined();
    const token = b.api.getToken();
    expect(token).toBeTruthy();
    await b.storage.meta.set('unlock', { token });
    await s2.boot(b.storage);
    expect(s2.session.phase).toBe('signed-out');
    expect(s2.session.unlocked).toBeNull();
    expect(api2.getToken()).toBeNull();
    expect(await b.storage.meta.get('unlock')).toBeUndefined();
    await expect.poll(async () => {
      const response = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
      return response.status;
    }).toBe(401);
    await expect(s2.signIn(name, 'wrong passphrase entirely')).rejects.toMatchObject({ status: 401 });
    await s2.signIn(name, PASS);
    expect(s2.session.unlocked!.me.uid).toBe(uid);
    // Same browser, same device: no second device was registered.
    expect(s2.session.unlocked!.me.deviceId).toBe(deviceId);
    const me = await api2.api('GET', '/me');
    expect(me.devices).toHaveLength(1);
    await s2.lock();
    expect(s2.session.phase).toBe('signed-out');
  });

  it('recovers with the recovery key and changes the passphrase', async () => {
    const b = await browser();
    const name = unique('grace');
    const { recoveryKey } = await b.signUp({ username: name, displayName: 'Grace', passphrase: PASS });
    const vault = new b.Vault(b.session.unlocked!);
    await vault.save(null, { type: 'note', title: 'Survives recovery', notes: 'still here' });

    // A different browser that has forgotten the passphrase.
    const other = await browser();
    await expect(other.recover(name, 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', 'new passphrase 12345')).rejects.toMatchObject({ status: 401 });
    await expect(other.recover(name, recoveryKey, 'elevenchars')).rejects.toThrow('Use at least 12 characters');
    await other.recover(name, recoveryKey, 'a brand new passphrase');
    expect(other.session.phase).toBe('ready');
    const recovered = new other.Vault(other.session.unlocked!);
    await recovered.sync();
    expect(recovered.list()[0].data.notes).toBe('still here');

    // The old passphrase is dead, the new one works, and it can be changed again.
    const third = await browser();
    await expect(third.signIn(name, PASS)).rejects.toMatchObject({ status: 401 });
    await expect(other.changePassphrase('a brand new passphrase', 'aaaaaaaaaaaa')).rejects.toThrow('Use a strong passphrase');
    await other.changePassphrase('a brand new passphrase', 'yet another passphrase');
    await third.signIn(name, 'yet another passphrase');
    expect(third.session.phase).toBe('ready');

    // A new recovery key replaces the old one.
    const next = await other.replaceRecoveryKey('yet another passphrase');
    const fourth = await browser();
    await expect(fourth.recover(name, recoveryKey, 'whatever it takes 1')).rejects.toMatchObject({ status: 401 });
    await fourth.recover(name, next, 'whatever it takes 1');
    expect(fourth.session.phase).toBe('ready');
  });
});

describe('vault', () => {
  it('syncs between two browsers and catches conflicting edits', async () => {
    const a = await browser();
    const name = unique('vault');
    await a.signUp({ username: name, displayName: 'V', passphrase: PASS });
    const b = await browser();
    await b.signIn(name, PASS);

    const va = new a.Vault(a.session.unlocked!);
    const vb = new b.Vault(b.session.unlocked!);
    const item = await va.save(null, { type: 'login', title: 'Mail', username: 'v@example.org', password: 'hunter2' });
    await vb.sync();
    expect(vb.list().map((i) => i.data.title)).toEqual(['Mail']);
    expect(vb.items.get(item.id)!.data.password).toBe('hunter2');

    // Both edit version 1. The second save must not silently win.
    await va.save(item.id, { ...item.data, password: 'from-a' }, 1);
    const stale = vb.items.get(item.id)!;
    await expect(vb.save(item.id, { ...stale.data, password: 'from-b' }, stale.version)).rejects.toBeInstanceOf(b.VersionConflict);
    // After the conflict the loser holds the winner's version and can decide.
    expect(vb.items.get(item.id)!.data.password).toBe('from-a');
    await vb.save(item.id, { ...stale.data, password: 'from-b' }, 2);
    await va.sync();
    expect(va.items.get(item.id)!.data.password).toBe('from-b');

    // History, trash, restore, destroy.
    const history = await va.history(item.id);
    expect(history.versions.map((v) => v.v)).toEqual([1, 2, 3]);
    expect((await va.version(item.id, 1)).password).toBe('hunter2');
    await va.trash(item.id);
    expect(va.list()).toHaveLength(0);
    expect(va.list({ trash: true })).toHaveLength(1);
    await vb.sync();
    expect(vb.list({ trash: true })).toHaveLength(1);
    await vb.restore(item.id);
    await va.sync();
    expect(va.list()).toHaveLength(1);
    await va.destroy(item.id);
    await vb.sync();
    expect(vb.items.size).toBe(0);

    // Search looks at titles, usernames, addresses and tags, never at secrets.
    await va.save(null, { type: 'login', title: 'Bank', username: 'me', url: 'https://bank.example', password: 'zebra-crossing' });
    await va.save(null, { type: 'secret', title: 'Deploy key', tags: ['prod'], fields: [{ k: 'API_TOKEN', v: 's3cr3t' }] });
    expect(va.list({ query: 'bank' }).map((i) => i.data.title)).toEqual(['Bank']);
    expect(va.list({ query: 'prod' }).map((i) => i.data.title)).toEqual(['Deploy key']);
    expect(va.list({ query: 'api_token' })).toHaveLength(1);
    expect(va.list({ query: 'zebra' })).toHaveLength(0);
    expect(va.counts()).toMatchObject({ all: 2, login: 1, secret: 1, trash: 0 });
  });

  it('opens from the local copy without the network', async () => {
    const a = await browser();
    await a.signUp({ username: unique('offline'), displayName: 'O', passphrase: PASS });
    const v1 = new a.Vault(a.session.unlocked!);
    for (let i = 0; i < 25; i++) await v1.save(null, { type: 'note', title: `Note ${i}`, notes: 'x'.repeat(100) });
    const v2 = new a.Vault(a.session.unlocked!);
    await v2.load();
    expect(v2.items.size).toBe(25);
    expect(v2.rev).toBe(25);
  });
});

describe('files', () => {
  it('uploads, lists, downloads and shares by link', async () => {
    const a = await browser();
    await a.signUp({ username: unique('files'), displayName: 'F', passphrase: PASS });
    const drive = new a.files.Files(a.session.unlocked!);

    // 9.5 MB of text: three chunks, highly compressible.
    const line = 'The quick brown fox jumps over the lazy dog. ';
    const text = new TextEncoder().encode(line.repeat(Math.ceil((9.5 * 1024 * 1024) / line.length)));
    const file = new File([text], 'fox.txt', { type: 'text/plain', lastModified: 1765000000000 });
    const entry = await drive.upload(file);
    expect(entry.name).toBe('fox.txt');
    expect(entry.size).toBe(text.length);
    expect(entry.chunks).toBe(3);
    expect(entry.stored).toBeLessThan(text.length / 20);

    await drive.refresh();
    expect(drive.entries.map((f) => f.name)).toEqual(['fox.txt']);
    const back = await a.files.downloadBlob(drive.ref(entry), await a.files.fetchManifest(drive.ref(entry)));
    expect(back.size).toBe(text.length);
    expect(same(new Uint8Array(await back.arrayBuffer()), text)).toBe(true);

    // Data that does not compress is stored as is, and survives the trip too.
    const noise = new Uint8Array(5 * 1024 * 1024 + 123);
    for (let i = 0; i < noise.length; i += 65536) crypto.getRandomValues(noise.subarray(i, Math.min(noise.length, i + 65536)));
    const blob = await drive.upload(new File([noise], 'noise.bin'));
    expect(blob.stored).toBeGreaterThan(noise.length);
    expect(blob.stored).toBeLessThan(noise.length + 100);
    const noiseBack = await a.files.downloadBlob(drive.ref(blob), await a.files.fetchManifest(drive.ref(blob)));
    expect(same(new Uint8Array(await noiseBack.arrayBuffer()), noise)).toBe(true);

    // An empty file is still a file.
    const empty = await drive.upload(new File([], 'empty.txt'));
    expect((await a.files.downloadBlob(drive.ref(empty), await a.files.fetchManifest(drive.ref(empty)))).size).toBe(0);

    // A stranger with the link: no account, no token.
    const link = drive.shareLink(entry, 'https://astronote.example');
    expect(link).toMatch(/^https:\/\/astronote\.example\/get\/#[0-9a-f]{32}\.[\w-]{43}$/);
    const stranger = await browser();
    const share = stranger.filecrypt.decodeShare(link.split('#')[1])!;
    const ref = { id: share.id, key: share.fileKey, own: false };
    await expect(stranger.files.fetchManifest(ref, null)).rejects.toMatchObject({ status: 401 });
    await drive.setLink(entry.id, true);
    const manifest = await stranger.files.fetchManifest(ref, null);
    expect(manifest.name).toBe('fox.txt');
    const viaLink = await stranger.files.downloadBlob(ref, manifest, null);
    expect(same(new Uint8Array(await viaLink.arrayBuffer()), text)).toBe(true);
    // A wrong key is refused by the server before any data moves.
    const wrong = { ...ref, key: crypto.getRandomValues(new Uint8Array(32)) };
    await expect(stranger.files.fetchManifest(wrong, null)).rejects.toMatchObject({ status: 401 });
    await drive.setLink(entry.id, false);
    await expect(stranger.files.downloadBlob(ref, manifest, null)).rejects.toThrow(/no longer available/);

    // What reached the disk is ciphertext.
    const chunks: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (f.isDirectory()) walk(join(dir, f.name));
        else chunks.push(join(dir, f.name));
      }
    };
    walk(join(dataDir, 'blobs'));
    expect(chunks.length).toBeGreaterThanOrEqual(6);
    for (const path of chunks) expect(readFileSync(path).includes('quick brown fox')).toBe(false);

    await drive.remove(entry.id);
    await drive.refresh();
    expect(drive.entries.map((f) => f.name).sort()).toEqual(['empty.txt', 'noise.bin']);
  });
});

describe('messaging', () => {
  async function person(name: string) {
    const b = await browser();
    const username = unique(name);
    await b.signUp({ username, displayName: name, passphrase: PASS });
    const m = new b.Messenger(b.session.unlocked!);
    await m.start();
    await until(() => m.link === 'online' && m.synced, `${name} to come online`);
    return { b, m, username, uid: b.session.unlocked!.me.uid };
  }

  it('delivers text and files between two people, with receipts', async () => {
    const alice = await person('alice');
    const bob = await person('bob');

    const bobAsContact = await alice.m.addContact(bob.username);
    expect(bobAsContact.uid).toBe(bob.uid);
    await expect(alice.m.addContact('nobody-by-this-name')).rejects.toThrow(/Nobody here/);
    await alice.m.openThread(bob.uid);

    const started = performance.now();
    await alice.m.sendText(bob.uid, 'Hello Bob');
    await until(() => bob.m.contacts.get(alice.uid)?.last?.text === 'Hello Bob', 'Bob to receive');
    const latency = performance.now() - started;
    expect(latency).toBeLessThan(500);

    // Bob had never heard of Alice: she is added on first contact, unverified, with one unread message.
    const aliceAsContact = bob.m.contacts.get(alice.uid)!;
    expect(aliceAsContact.username).toBe(alice.username);
    expect(aliceAsContact.verified).toBe(false);
    expect(aliceAsContact.unread).toBe(1);
    // Both sides compute the same safety number.
    expect(await bob.m.safetyNumber(alice.uid)).toBe(await alice.m.safetyNumber(bob.uid));

    await until(() => alice.m.thread[0]?.state === 'delivered', 'the delivery receipt');

    await bob.m.openThread(alice.uid);
    expect(bob.m.thread.map((m) => [m.out, m.body])).toEqual([[false, 'Hello Bob']]);
    expect(bob.m.contacts.get(alice.uid)!.unread).toBe(0);

    // A burst in both directions keeps its order.
    for (let i = 0; i < 20; i++) {
      await alice.m.sendText(bob.uid, `a${i}`);
      await bob.m.sendText(alice.uid, `b${i}`);
    }
    await until(() => bob.m.thread.length === 41 && alice.m.thread.length === 41, 'the burst');
    expect(alice.m.thread.map((m) => m.body)).toEqual(bob.m.thread.map((m) => m.body));
    await until(() => alice.m.thread.every((m) => !m.out || m.state === 'delivered'), 'all receipts');

    // A file: uploaded once, its key travels inside the encrypted message.
    const drive = new alice.b.files.Files(alice.b.session.unlocked!);
    const body = new TextEncoder().encode('quarterly numbers, do not forward\n'.repeat(1000));
    const entry = await drive.upload(new File([body], 'q3.csv', { type: 'text/csv' }), { scope: 'transfer' });
    const { b64, unb64 } = await import('../src/lib/bytes');
    await alice.m.sendFile(bob.uid, { id: entry.id, key: b64(entry.key), name: entry.name, size: entry.size, type: entry.type }, 'Here it is');
    await until(() => bob.m.thread.at(-1)?.kind === 'file', 'the file message');
    const received = bob.m.thread.at(-1)!;
    expect(received.body).toBe('Here it is');
    const ref = { id: received.file!.id, key: unb64(received.file!.key), own: false };
    const manifest = await bob.b.files.fetchManifest(ref);
    expect(manifest.name).toBe('q3.csv');
    const blob = await bob.b.files.downloadBlob(ref, manifest);
    expect(same(new Uint8Array(await blob.arrayBuffer()), body)).toBe(true);

    alice.m.stop();
    bob.m.stop();
  });

  it('queues messages for someone who is away and delivers them on return', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    await alice.m.addContact(bob.username);
    await alice.m.openThread(bob.uid);
    await alice.m.sendText(bob.uid, 'first');
    await until(() => bob.m.contacts.has(alice.uid), 'first contact');

    bob.m.stop();
    for (const t of ['while', 'you', 'were', 'away']) await alice.m.sendText(bob.uid, t);
    expect(alice.m.thread.slice(1).every((m) => m.state === 'sent')).toBe(true);

    await bob.m.start();
    await until(() => bob.m.synced, 'Bob to catch up');
    await bob.m.openThread(alice.uid);
    expect(bob.m.thread.map((m) => m.body)).toEqual(['first', 'while', 'you', 'were', 'away']);
    await until(() => alice.m.thread.every((m) => m.state === 'delivered'), 'receipts after return');
    alice.m.stop();
    bob.m.stop();
  });

  it('covers every device: a second browser gets copies and can join in', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    await alice.m.addContact(bob.username);
    await alice.m.sendText(bob.uid, 'before the second browser');
    await until(() => bob.m.contacts.has(alice.uid), 'first contact');

    // Alice signs in on a second browser.
    const b2 = await browser();
    await b2.signIn(alice.username, PASS);
    const alice2 = new b2.Messenger(b2.session.unlocked!);
    await alice2.start();
    await until(() => alice2.link === 'online' && alice2.synced, 'second browser online');

    // Bob does not know about the new device yet; the server tells him.
    await bob.m.openThread(alice.uid);
    await bob.m.sendText(alice.uid, 'to both of your browsers');
    await until(() => alice2.contacts.get(bob.uid)?.last?.text === 'to both of your browsers', 'second browser to receive');
    await until(() => alice.m.contacts.get(bob.uid)?.last?.text === 'to both of your browsers', 'first browser to receive');

    // What Alice sends from one browser shows up as sent on the other.
    await alice2.openThread(bob.uid);
    await alice2.sendText(bob.uid, 'from my second browser');
    await alice.m.openThread(bob.uid);
    await until(() => alice.m.thread.at(-1)?.body === 'from my second browser', 'copy on the first browser');
    expect(alice.m.thread.at(-1)!.out).toBe(true);
    await until(() => bob.m.thread.at(-1)?.body === 'from my second browser', 'Bob to receive it');

    // Removing the second browser: Bob's next message no longer goes to it.
    await alice.b.api.api('DELETE', `/devices/${b2.session.unlocked!.me.deviceId}`);
    await bob.m.sendText(alice.uid, 'after removal');
    await until(() => alice.m.thread.at(-1)?.body === 'after removal', 'delivery after removal');
    expect(bob.m.thread.at(-1)!.state).not.toBe('failed');
    expect(bob.m.contacts.get(alice.uid)!.devices).toHaveLength(1);

    alice.m.stop();
    alice2.stop();
    bob.m.stop();
  });

  it('refuses to encrypt to a device the account key did not certify', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const contact = await alice.m.addContact(bob.username);
    // Pretend the server later presents a different identity for Bob.
    contact.accountPub = (await person('mallory')).b.session.unlocked!.me.accountPub;
    await alice.m.openThread(bob.uid);
    await alice.m.sendText(bob.uid, 'this must not leave');
    const m = alice.m.thread[0];
    expect(m.state).toBe('failed');
    expect(m.error).toMatch(/different identity key/);
    expect(bob.m.contacts.size).toBe(0);
    alice.m.stop();
    bob.m.stop();
  });
});

describe('server at rest', () => {
  it('holds no plaintext names or contents in its database', async () => {
    const b = await browser();
    const name = unique('plaintext-probe');
    await b.signUp({ username: name, displayName: 'Probe Person', passphrase: PASS });
    const vault = new b.Vault(b.session.unlocked!);
    await vault.save(null, { type: 'login', title: 'Probe Title 4711', username: 'probe-user', password: 'probe-password-4711' });
    await new Promise((r) => setTimeout(r, 50));
    const raw = Buffer.concat(
      readdirSync(dataDir)
        .filter((f) => f.startsWith('astronote.db'))
        .map((f) => readFileSync(join(dataDir, f))),
    );
    expect(raw.length).toBeGreaterThan(1000);
    for (const needle of [name, 'Probe Person', 'Probe Title 4711', 'probe-user', 'probe-password-4711']) {
      expect(raw.includes(needle)).toBe(false);
    }
  });
});
