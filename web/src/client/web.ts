// The contract over the real thing: keys and caches in this browser, the
// server over HTTP and a WebSocket. The work is done in ../lib; this file
// joins it up and turns its notifications into contract events.

import { api, setBase } from '../lib/api';
import { hex, utf8 } from '../lib/bytes';
import { warmKdf } from '../lib/crypto/keys';
import { digest } from '../lib/crypto/primitives';
import { Files, clearFinishedTransfers, downloadBlob, fetchManifest, saveFile, transfers, warmFiles, watchTransfers } from '../lib/files';
import { Messenger } from '../lib/messaging';
import { verifyWithProvider } from '../lib/oidc';
import * as account from '../lib/session';
import type { Storage } from '../lib/store/kv';
import { Vault } from '../lib/vault';
import type { AccountClient, Activity, ActivityEntry, Client, IdentityClient, ServerClient, TransfersClient } from './contract';
import { EventBus } from './events';
import type { Wire } from './wire';

export interface WebClientOptions {
  /** Where the server is. In the browser it is the page's own origin. */
  base?: string;
  /** Tests pass their own; the default is IndexedDB. */
  storage?: Storage;
}

/** Recompute the hash chain, so an edited or missing entry shows. */
export function checkActivity(log: Wire<'AuditLog'>): Activity {
  let intact = true;
  let prev: string | null = null;
  const entries: ActivityEntry[] = [];
  for (const e of log.entries) {
    if (prev !== null && e.prev !== prev) intact = false;
    if (e.n === 0 && e.prev !== log.genesis) intact = false;
    if (hex(digest(utf8(`${e.prev}\n${e.body}`))) !== e.hash) intact = false;
    prev = e.hash;
    const body = JSON.parse(e.body) as { ts: number; kind: string; detail?: Record<string, unknown> };
    entries.push({ n: e.n, ts: body.ts, kind: body.kind, detail: body.detail ?? {} });
  }
  if (log.entries.length && prev !== log.head) intact = false;
  return { entries: entries.reverse(), count: log.count, intact };
}

const server: ServerClient = {
  async init(shares, threshold) {
    const res = await api<Wire<'Initialized'>>('POST', '/sys/init', { shares, threshold } satisfies Wire<'InitReq'>, { token: null });
    return { shares: res.shares, threshold: res.threshold, operatorToken: res.operator_token };
  },
  unseal: (share) => api('POST', '/sys/unseal', { share } satisfies Wire<'UnsealReq'>, { token: null }),
  async resetUnseal() {
    await api('POST', '/sys/unseal', { reset: true } satisfies Wire<'UnsealReq'>, { token: null });
  },
  async seal(token) {
    await api('POST', '/sys/seal', {}, { token });
  },
  rotate: (token) => api<Wire<'Rotated'>>('POST', '/sys/rotate', {}, { token }),
  status: (token) => api('GET', '/sys/status', undefined, { token }),
};

const transfersClient: TransfersClient = {
  list: transfers,
  clearFinished: clearFinishedTransfers,
  manifest: (ref) => fetchManifest(ref),
  download: (ref, manifest) => downloadBlob(ref, manifest),
  save: (ref, manifest) => saveFile(ref, manifest),
};

/** Call once per page: the session underneath is shared by the whole page. */
export function createWebClient(opts: WebClientOptions = {}): Client {
  if (opts.base) setBase(opts.base);
  const bus = new EventBus();
  const { session } = account;
  const quiet = () => {};
  let current: (AccountClient & { messaging: Messenger }) | null = null;

  function open(u: account.Unlocked): void {
    const vault = new Vault(u);
    const files = new Files(u);
    const messaging = new Messenger(u);
    current = { me: u.me, vault, files, messaging };
    vault.watch(() => bus.emit('vault', { synced: vault.synced }));
    files.watch(() => bus.emit('files', { synced: files.synced }));
    messaging.watch((what) => {
      if (what === 'contacts') bus.emit('contacts', { unread: messaging.unreadTotal() });
      else if (what === 'thread') bus.emit('thread', { peer: messaging.threadPeer });
      else bus.emit('link', { state: messaging.link, synced: messaging.synced });
    });
    // Another browser of this account changed something: fetch it now.
    messaging.onPush((kind) => {
      if (kind === 'vault') void vault.sync().catch(quiet);
      else if (kind === 'files') void files.refresh().catch(quiet);
      else bus.emit('devices', {});
    });
    // What this browser already holds is shown first; the network catches up.
    void vault.load().then(() => vault.sync()).catch(quiet);
    void files.load().then(() => files.refresh()).catch(quiet);
    void messaging.start().catch(quiet);
    const idle = (globalThis as { requestIdleCallback?: (fn: () => void) => void }).requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 300));
    idle(() => warmFiles());
    bus.emit('unlocked', { me: u.me });
  }

  function close(): void {
    if (!current) return;
    bus.emit('locked', { me: current.me });
    current.messaging.stop();
    current = null;
  }

  account.onUnlock(open);
  account.onLock(close);
  account.watchSession((s) => bus.emit('session', { phase: s.phase }));
  watchTransfers(() => bus.emit('transfers', { active: transfers.filter((t) => t.state === 'active').length }));

  const identity: IdentityClient = {
    get phase() {
      return session.phase;
    },
    get health() {
      return session.health;
    },
    get me() {
      return session.unlocked?.me ?? null;
    },
    get remembered() {
      return session.remembered;
    },
    get prefs() {
      return session.prefs;
    },
    get notice() {
      return session.notice;
    },
    boot: () => account.boot(opts.storage),
    refreshHealth: account.refreshHealth,
    warm: warmKdf,
    get isAdmin() {
      return session.unlocked?.isAdmin ?? false;
    },
    signUp: account.signUp,
    prepareSignUp: account.prepareSignUp,
    verifyWithProvider: () => verifyWithProvider(),
    signInWithProvider: account.signInWithOidc,
    async linkProvider(passphrase) {
      const { grant } = await verifyWithProvider(true, async () => {
        if (passphrase) await account.refreshPassphraseSession(passphrase);
      });
      await api('POST', '/auth/oidc/link', { grant } satisfies Wire<'OidcPollReq'>);
    },
    async reprovision(username, passphrase) {
      if (passphrase) await account.refreshPassphraseSession(passphrase);
      const res = await api<Wire<'Reprovisioned'>>('POST', '/admin/reprovision', { username } satisfies Wire<'ReprovisionReq'>);
      return { code: res.enrollment_code, expires: res.expires };
    },
    signIn: account.signIn,
    recover: account.recover,
    changePassphrase: account.changePassphrase,
    replaceRecoveryKey: account.replaceRecoveryKey,
    setPrefs: account.setPrefs,
    lock: account.lock,
    forgetThisBrowser: account.forgetThisBrowser,
    devices: () => account.listDevices(),
    async removeDevice(id) {
      await api('DELETE', `/devices/${id}`);
    },
    activity: async () => checkActivity(await api<Wire<'AuditLog'>>('GET', '/audit')),
  };

  return {
    identity,
    transfers: transfersClient,
    server,
    get account() {
      return current;
    },
    on: (name, fn) => bus.on(name, fn),
    catchUp() {
      void current?.vault.sync().catch(quiet);
      void current?.files.refresh().catch(quiet);
    },
  };
}
