// The contract without a server, crypto or storage, for UI tests.
//
//   const server = new MemoryServer();
//   setClient(server.client());
//
// Clients of one MemoryServer see each other: they can sign in to the same
// account or message one another, and live events fire as they would for real.
// Pass the same MemoryBrowser twice to simulate a reload. Nothing here is
// secure; never ship it.

import { hex, random, randomId, b64 } from '../lib/bytes';
import { countItems, haystack, listItems } from '../lib/items';
import { normalizeUsername, passphraseProblem, usernameProblem } from '../lib/rules';
import type {
  AccountClient,
  ActivityEntry,
  ChatFile,
  ChatMessage,
  Client,
  ClientEvents,
  Contact,
  DeviceInfo,
  EventName,
  FileEntry,
  FileRef,
  FilesClient,
  Health,
  IdentityClient,
  Item,
  ItemData,
  ItemFilter,
  LinkState,
  Manifest,
  Me,
  MessagingClient,
  Phase,
  Prefs,
  ServerClient,
  SignUpInput,
  Transfer,
  TransfersClient,
  UploadOptions,
  UploadSource,
  VaultClient,
} from './contract';
import { ApiError, CryptoError, TooManyDevices, VersionConflict, explain } from './errors';
import { EventBus } from './events';

const MAX_DEVICES = 8;
const MAX_VERSIONS = 10;
const CHUNK = 4 * 1024 * 1024;
const PAGE = 200;
const TRANSFER_MS = 30 * 86_400_000;

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const unauthorized = () => new ApiError(401, 'unauthorized', 'Sign in again.');
const notFound = () => new ApiError(404, 'not_found', 'Not found.');

type Delivery = { t: 'message'; from: string; peer: string; message: ChatMessage } | { t: 'receipt'; from: string; id: string };

interface Device {
  id: string;
  label: string;
  created: number;
  lastSeen: number;
  queue: Delivery[];
}

interface StoredItem {
  id: string;
  created: number;
  updated: number;
  deleted: boolean;
  destroyed: boolean;
  current: number;
  versions: { v: number; created: number; data: ItemData }[];
}

interface StoredFile {
  owner: string;
  entry: FileEntry;
  blob: Blob;
}

interface User {
  uid: string;
  username: string;
  displayName: string;
  accountPub: string;
  passphrase: string | null;
  recoveryKey: string;
  /** Set while an admin has ended this identity and a new one may replace it. */
  enrollment?: string;
  devices: Device[];
  items: Map<string, StoredItem>;
  activity: ActivityEntry[];
}

interface Conversations {
  contacts: Map<string, Contact>;
  messages: Map<string, ChatMessage[]>;
}

/** What a browser profile remembers between page loads. */
export class MemoryBrowser {
  prefs: Prefs = { autoLockMinutes: 30 };
  devices = new Map<string, string>();
  conversations = new Map<string, Conversations>();
}

export class MemoryServer {
  readonly users = new Map<string, User>();
  /** User ids of named server admins. */
  readonly admins = new Set<string>();
  readonly files = new Map<string, StoredFile>();
  readonly clients = new Set<MemoryClient>();
  /** False simulates a lost network. Use `setOnline`. */
  online = true;
  initialized: boolean;
  sealed: boolean;
  term = 1;
  keys = { shares: [] as string[], threshold: 1, operatorToken: 'operator' };
  entered = new Set<string>();
  private lastStamp = 0;

  constructor(opts: { initialized?: boolean } = {}) {
    this.initialized = opts.initialized ?? true;
    this.sealed = !this.initialized;
  }

  /** A client, as if a page had been opened in `browser`. */
  client(browser: MemoryBrowser = new MemoryBrowser()): MemoryClient {
    const c = new MemoryClient(this, browser);
    this.clients.add(c);
    return c;
  }

  setOnline(online: boolean): void {
    this.online = online;
    for (const c of this.clients) c.networkChanged();
  }

  /** Every call "over the network" starts here. */
  async request(): Promise<void> {
    await tick();
    if (!this.online) throw new ApiError(0, 'offline', 'Cannot reach the server.');
    if (this.sealed) throw new ApiError(503, 'sealed', 'The server is sealed. An operator has to unseal it.');
  }

  /** Never the same twice, so order is kept. */
  stamp(): number {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  byId(uid: string): User | undefined {
    for (const u of this.users.values()) if (u.uid === uid) return u;
    return undefined;
  }

  log(user: User, kind: string, detail: Record<string, unknown> = {}): void {
    user.activity.push({ n: user.activity.length, ts: Date.now(), kind, detail });
  }

  clientsOf(uid: string, except?: MemoryClient): MemoryClient[] {
    return [...this.clients].filter((c) => c !== except && c.me?.uid === uid);
  }

  removeDevice(user: User, id: string): void {
    const device = user.devices.find((d) => d.id === id);
    if (!device) throw notFound();
    user.devices = user.devices.filter((d) => d.id !== id);
    this.log(user, 'device_revoked', { device: id, label: device.label });
    for (const c of this.clientsOf(user.uid)) {
      if (c.me?.deviceId === id) c.signedOut();
      else c.emit('devices', {});
    }
  }

  deliver(to: User, delivery: Delivery, exceptDevice?: string): void {
    for (const d of to.devices) if (d.id !== exceptDevice) d.queue.push(structuredClone(delivery));
    for (const c of this.clientsOf(to.uid)) c.drain();
  }
}

export class MemoryClient implements Client {
  readonly identity: IdentityClient;
  readonly transfers: TransfersClient;
  readonly server: ServerClient;
  account: (AccountClient & { vault: MemoryVault; files: MemoryFiles; messaging: MemoryMessaging }) | null = null;
  /** Files handed to `transfers.save`, for tests to look at. */
  readonly saved: { name: string; blob: Blob }[] = [];

  readonly transferList: Transfer[] = [];
  private bus = new EventBus();
  private phase: Phase = 'starting';
  private health: Health | null = null;
  private notice: string | null = null;
  private remembered: { username: string; displayName: string } | null = null;
  private transferSeq = 0;

  constructor(
    readonly world: MemoryServer,
    readonly browser: MemoryBrowser,
  ) {
    this.identity = this.makeIdentity();
    this.transfers = this.makeTransfers();
    this.server = this.makeServer();
  }

  get me(): Me | null {
    return this.account?.me ?? null;
  }

  on<N extends EventName>(name: N, fn: (payload: ClientEvents[N]) => void): () => void {
    return this.bus.on(name, fn);
  }

  emit<N extends EventName>(name: N, payload: ClientEvents[N]): void {
    this.bus.emit(name, payload);
  }

  catchUp(): void {
    void this.account?.vault.sync().catch(() => {});
    void this.account?.files.refresh().catch(() => {});
  }

  // ------------------------------------------------------------- session

  /** The server's record of the signed-in user. */
  user(): User {
    const user = this.me && this.world.byId(this.me.uid);
    if (!user) throw unauthorized();
    return user;
  }

  networkChanged(): void {
    this.account?.messaging.connect();
    if (this.world.online) this.catchUp();
  }

  drain(): void {
    this.account?.messaging.drain();
  }

  /** The server stopped accepting this session. */
  signedOut(): void {
    this.leave('You were signed out. Sign in again to continue.');
  }

  private setPhase(): void {
    const h = this.health;
    if (!h) this.phase = this.account ? 'ready' : 'offline';
    else if (!h.initialized) this.phase = 'setup';
    else if (h.sealed) this.phase = 'sealed';
    else this.phase = this.account ? 'ready' : 'signed-out';
    this.emit('session', { phase: this.phase });
  }

  private async refreshHealth(): Promise<Health | null> {
    await tick();
    const w = this.world;
    const next: Health | null = w.online
      ? {
          initialized: w.initialized,
          sealed: w.sealed,
          version: 'memory',
          time: Date.now(),
          dev: false,
          seal: w.initialized ? { type: 'shamir', shares: w.keys.shares.length || 1, threshold: w.keys.threshold, progress: w.entered.size } : null,
          term: w.sealed ? null : w.term,
        }
      : null;
    const last = this.health;
    this.health = next;
    this.setPhase();
    this.health = next ?? last;
    return next;
  }

  private enter(user: User, device: Device): void {
    const me: Me = { uid: user.uid, username: user.username, displayName: user.displayName, accountPub: user.accountPub, deviceId: device.id };
    const conversations = this.browser.conversations.get(user.uid) ?? { contacts: new Map(), messages: new Map() };
    this.browser.conversations.set(user.uid, conversations);
    this.browser.devices.set(user.username, device.id);
    this.remembered = { username: user.username, displayName: user.displayName };
    this.notice = null;
    const vault = new MemoryVault(this);
    const files = new MemoryFiles(this);
    const messaging = new MemoryMessaging(this, device, conversations);
    this.account = { me, vault, files, messaging };
    this.emit('unlocked', { me });
    this.catchUp();
    void tick().then(() => messaging.connect());
    this.phase = 'ready';
    this.emit('session', { phase: 'ready' });
  }

  private leave(notice: string | null): void {
    if (!this.account) return;
    this.emit('locked', { me: this.account.me });
    this.account.messaging.stop();
    this.account = null;
    this.remembered = null;
    this.notice = notice;
    this.setPhase();
  }

  /** Reuse this browser's device, or register it as a new one. */
  private attach(user: User): void {
    const known = user.devices.find((d) => d.id === this.browser.devices.get(user.username));
    if (known) {
      known.lastSeen = Date.now();
      return this.enter(user, known);
    }
    const register = () => {
      const now = Date.now();
      const device: Device = { id: randomId(), label: 'In-memory browser', created: now, lastSeen: now, queue: [] };
      user.devices.push(device);
      this.world.log(user, 'device_added', { label: device.label });
      for (const c of this.world.clientsOf(user.uid)) c.emit('devices', {});
      this.enter(user, device);
    };
    if (user.devices.length >= MAX_DEVICES) {
      throw new TooManyDevices(this.deviceList(user), async (id) => {
        await this.world.request();
        this.world.removeDevice(user, id);
        register();
      });
    }
    register();
  }

  private deviceList(user: User): DeviceInfo[] {
    return user.devices.map(({ queue: _, ...d }) => ({ ...d, current: d.id === this.me?.deviceId }));
  }

  private authenticate(username: string, secret: string, method: 'passphrase' | 'recovery'): User {
    const user = this.world.users.get(normalizeUsername(username));
    if (!user) throw unauthorized();
    if ((method === 'passphrase' ? user.passphrase : user.recoveryKey) !== secret) {
      this.world.log(user, 'sign_in_failed', { method });
      throw unauthorized();
    }
    this.world.log(user, 'sign_in', { method });
    return user;
  }

  private setPassphrase(user: User, next: string, via: string): void {
    user.passphrase = next;
    this.world.log(user, 'passphrase_changed', { via });
    for (const c of this.world.clientsOf(user.uid, this)) c.signedOut();
  }

  private makeIdentity(): IdentityClient {
    const self = this;
    const { world, browser } = this;
    const newRecoveryKey = () => hex(random(16)).toUpperCase().replace(/.{4}(?=.)/g, '$&-');
    const requireStrong = (value: string) => {
      const problem = passphraseProblem(value);
      if (problem) throw new CryptoError(problem);
    };
    const enrollAccount = async (input: SignUpInput, recoveryKey: string): Promise<void> => {
      await world.request();
      const username = normalizeUsername(input.username);
      const problem = usernameProblem(username);
      if (problem) throw new ApiError(400, 'bad_request', problem);
      const old = world.users.get(username);
      if (input.enrollmentCode ? !old?.enrollment || old.enrollment !== input.enrollmentCode : old) {
        if (input.enrollmentCode) throw unauthorized();
        throw new ApiError(409, 'username_taken', 'The request conflicts with the current state.');
      }
      const now = Date.now();
      const device: Device = { id: randomId(), label: 'In-memory browser', created: now, lastSeen: now, queue: [] };
      const user: User = {
        uid: old?.uid ?? hex(random(16)),
        username,
        displayName: old?.displayName ?? (input.displayName.trim() || username),
        accountPub: b64(random(32)),
        passphrase: input.passphrase ?? null,
        recoveryKey,
        devices: [device],
        items: new Map(),
        activity: old?.activity ?? [],
      };
      world.users.set(username, user);
      world.log(user, 'account_created', { label: device.label });
      self.enter(user, device);
    };
    return {
      get phase() {
        return self.phase;
      },
      get health() {
        return self.health;
      },
      get me() {
        return self.me;
      },
      get remembered() {
        return self.remembered;
      },
      get prefs() {
        return browser.prefs;
      },
      get notice() {
        return self.notice;
      },
      async boot() {
        await self.refreshHealth();
      },
      refreshHealth: () => self.refreshHealth(),
      warm() {},
      get isAdmin() {
        return self.me !== null && world.admins.has(self.me.uid);
      },
      async signUp(input) {
        const { recoveryKey, enroll } = await this.prepareSignUp(input);
        await enroll();
        return { recoveryKey };
      },
      async prepareSignUp(input: SignUpInput) {
        if (input.passphrase !== undefined) requireStrong(input.passphrase);
        const recoveryKey = newRecoveryKey();
        return { recoveryKey, enroll: () => enrollAccount(input, recoveryKey) };
      },
      async verifyWithProvider() {
        throw new ApiError(404, 'not_found', 'Organization sign-in is not configured.');
      },
      async signInWithProvider() {
        throw unauthorized();
      },
      async linkProvider() {
        throw new ApiError(404, 'not_found', 'Organization sign-in is not configured.');
      },
      async reprovision(username) {
        await world.request();
        if (!world.admins.has(self.user().uid)) throw new ApiError(403, 'forbidden', 'This operation requires a named server admin.');
        const user = world.users.get(normalizeUsername(username));
        if (!user) throw notFound();
        for (const d of [...user.devices]) world.removeDevice(user, d.id);
        user.enrollment = hex(random(32));
        return { code: user.enrollment, expires: Date.now() + 15 * 60_000 };
      },
      async signIn(username, passphrase) {
        await world.request();
        self.attach(self.authenticate(username, passphrase, 'passphrase'));
      },
      async recover(username, recoveryKey, newPassphrase) {
        await world.request();
        requireStrong(newPassphrase);
        const user = self.authenticate(username, recoveryKey, 'recovery');
        self.setPassphrase(user, newPassphrase, 'recovery');
        self.attach(user);
      },
      async changePassphrase(current, next) {
        requireStrong(next);
        await world.request();
        self.setPassphrase(self.authenticate(self.user().username, current, 'passphrase'), next, 'passphrase');
      },
      async replaceRecoveryKey(passphrase) {
        await world.request();
        const user = passphrase ? self.authenticate(self.user().username, passphrase, 'passphrase') : self.user();
        user.recoveryKey = newRecoveryKey();
        world.log(user, 'recovery_key_replaced');
        return user.recoveryKey;
      },
      async setPrefs(change) {
        browser.prefs = { ...browser.prefs, ...change };
        self.emit('session', { phase: self.phase });
      },
      async lock(notice = null) {
        self.leave(notice);
      },
      async forgetThisBrowser() {
        const me = self.me;
        if (!me) return;
        const user = self.user();
        self.leave(null);
        if (world.online && !world.sealed) world.removeDevice(user, me.deviceId);
        browser.conversations.delete(me.uid);
        browser.devices.delete(me.username);
        self.emit('session', { phase: self.phase });
      },
      async devices() {
        await world.request();
        return self.deviceList(self.user());
      },
      async removeDevice(id) {
        await world.request();
        world.removeDevice(self.user(), id);
      },
      async activity() {
        await world.request();
        const { activity } = self.user();
        return { entries: structuredClone(activity).reverse().slice(0, 200), count: activity.length, intact: true };
      },
    };
  }

  // ----------------------------------------------------------- transfers

  private touchTransfers(): void {
    this.emit('transfers', { active: this.transferList.filter((t) => t.state === 'active').length });
  }

  /** Run `job` as a transfer that shows up in the list and can be cancelled. */
  async track<T>(kind: Transfer['kind'], name: string, size: number, job: () => T): Promise<T> {
    const t: Transfer = {
      id: ++this.transferSeq,
      kind,
      name,
      size,
      done: 0,
      wire: 0,
      state: 'active',
      started: performance.now(),
      cancel: () => {
        if (t.state !== 'active') return;
        t.state = 'cancelled';
        this.touchTransfers();
      },
    };
    this.transferList.unshift(t);
    this.touchTransfers();
    try {
      await this.world.request();
      if ((t.state as Transfer['state']) === 'cancelled') throw new DOMException('cancelled', 'AbortError');
      const result = job();
      t.state = 'done';
      t.done = t.wire = size;
      return result;
    } catch (e) {
      if ((t.state as Transfer['state']) !== 'cancelled') {
        t.state = 'failed';
        t.error = explain(e);
      }
      throw e;
    } finally {
      t.finished = performance.now();
      this.touchTransfers();
    }
  }

  /** The server's rule for who may read a file. */
  private readable(ref: FileRef): StoredFile {
    const file = this.world.files.get(ref.id);
    const holdsKey = !!file && b64(file.entry.key) === b64(ref.key);
    if (this.me) {
      if (file && holdsKey && (!ref.own || file.owner === this.me.uid)) return file;
      throw notFound();
    }
    if (file && holdsKey && file.entry.link) return file;
    throw unauthorized();
  }

  private makeTransfers(): TransfersClient {
    const download = (ref: FileRef, m: Manifest) => this.track('download', m.name, m.size, () => this.readable(ref).blob);
    return {
      list: this.transferList,
      clearFinished: () => {
        const active = this.transferList.filter((t) => t.state === 'active');
        this.transferList.splice(0, this.transferList.length, ...active);
        this.touchTransfers();
      },
      manifest: async (ref) => {
        await this.world.request();
        const { name, size, type, modified, chunkSize, chunks, stored, expires } = this.readable(ref).entry;
        return { v: 1, name, size, type, modified, chunkSize, chunks, stored, expires };
      },
      download,
      save: async (ref, m) => {
        this.saved.push({ name: m.name, blob: await download(ref, m) });
      },
    };
  }

  // -------------------------------------------------------------- server

  private makeServer(): ServerClient {
    const w = this.world;
    const reach = async () => {
      await tick();
      if (!w.online) throw new ApiError(0, 'offline', 'Cannot reach the server.');
    };
    const operator = async (token: string) => {
      await w.request();
      if (token !== w.keys.operatorToken) throw unauthorized();
    };
    const sealStatus = () => ({ sealed: w.sealed, progress: w.entered.size, threshold: w.keys.threshold });
    return {
      async init(shares, threshold) {
        await reach();
        if (w.initialized) throw new ApiError(409, 'already_initialized', 'The request conflicts with the current state.');
        w.keys = { shares: Array.from({ length: shares }, () => b64(random(33))), threshold, operatorToken: b64(random(32)) };
        w.initialized = true;
        w.sealed = false;
        return { ...w.keys, shares: [...w.keys.shares] };
      },
      async unseal(raw) {
        await reach();
        const share = raw.trim();
        if (!w.sealed) return sealStatus();
        if (!w.keys.shares.includes(share)) throw new ApiError(400, 'bad_request', 'That is not a key share.');
        w.entered.add(share);
        if (w.entered.size >= w.keys.threshold) {
          w.sealed = false;
          w.entered.clear();
          for (const c of w.clients) c.networkChanged();
        }
        return sealStatus();
      },
      async resetUnseal() {
        await reach();
        w.entered.clear();
      },
      async seal(token) {
        await operator(token);
        w.sealed = true;
        for (const c of w.clients) c.networkChanged();
      },
      async rotate(token) {
        await operator(token);
        return { term: ++w.term };
      },
      async status(token) {
        await operator(token);
        const users = [...w.users.values()];
        const devices = users.flatMap((u) => u.devices);
        const connections = [...w.clients].filter((c) => c.account).length;
        return {
          term: w.term,
          terms: Array.from({ length: w.term }, (_, i) => ({ term: i + 1, created: 0 })),
          encryptions_since_unseal: 0,
          uptime_s: 0,
          connections,
          db_bytes: 0,
          counts: {
            users: users.length,
            devices: devices.length,
            vault_items: users.reduce((n, u) => n + u.items.size, 0),
            files: w.files.size,
            queued_messages: devices.reduce((n, d) => n + d.queue.length, 0),
            tokens: connections,
          },
        };
      },
    };
  }
}

// ------------------------------------------------------------------- vault

class MemoryVault implements VaultClient {
  readonly items = new Map<string, Item>();
  loaded = true;
  synced = false;

  constructor(private c: MemoryClient) {}

  async sync(): Promise<void> {
    await this.c.world.request();
    this.pull();
  }

  private pull(): void {
    this.items.clear();
    for (const s of this.c.user().items.values()) {
      if (s.destroyed) continue;
      const data = structuredClone(s.versions.at(-1)!.data);
      this.items.set(s.id, { id: s.id, version: s.current, created: s.created, updated: s.updated, deleted: s.deleted, data, haystack: haystack(data) });
    }
    this.synced = true;
    this.c.emit('vault', { synced: true });
  }

  private changed(): void {
    this.pull();
    for (const c of this.c.world.clientsOf(this.c.user().uid, this.c)) void c.account?.vault.sync().catch(() => {});
  }

  list(filter: ItemFilter = {}): Item[] {
    return listItems(this.items.values(), filter);
  }

  counts() {
    return countItems(this.items.values());
  }

  async save(id: string | null, data: ItemData, basedOn = 0): Promise<Item> {
    await this.c.world.request();
    const { items } = this.c.user();
    const itemId = id ?? randomId();
    const now = Date.now();
    const s = items.get(itemId) ?? { id: itemId, created: now, updated: now, deleted: false, destroyed: false, current: 0, versions: [] };
    if (s.destroyed) throw new ApiError(409, 'destroyed', 'The request conflicts with the current state.');
    if (s.current !== basedOn) {
      this.pull();
      throw new VersionConflict(this.items.get(itemId) ?? null);
    }
    s.current++;
    s.updated = now;
    s.deleted = false;
    s.versions = [...s.versions, { v: s.current, created: now, data: structuredClone(data) }].slice(-MAX_VERSIONS);
    items.set(itemId, s);
    this.changed();
    return this.items.get(itemId)!;
  }

  private async stored(id: string): Promise<StoredItem> {
    await this.c.world.request();
    const s = this.c.user().items.get(id);
    if (!s) throw notFound();
    return s;
  }

  private async flag(id: string, deleted: boolean): Promise<void> {
    if (!this.items.has(id)) return;
    const s = await this.stored(id);
    if (s.destroyed) throw notFound();
    s.deleted = deleted;
    s.updated = Date.now();
    this.changed();
  }

  trash(id: string): Promise<void> {
    return this.flag(id, true);
  }

  restore(id: string): Promise<void> {
    return this.flag(id, false);
  }

  async destroy(id: string): Promise<void> {
    const s = await this.stored(id);
    if (s.destroyed) throw notFound();
    s.destroyed = true;
    s.versions = [];
    this.changed();
  }

  async history(id: string) {
    const s = await this.stored(id);
    return { current: s.current, versions: s.versions.map(({ v, created }) => ({ v, created })) };
  }

  async version(id: string, v: number): Promise<ItemData> {
    const found = (await this.stored(id)).versions.find((x) => x.v === v);
    if (!found) throw notFound();
    return structuredClone(found.data);
  }
}

// ------------------------------------------------------------------- files

class MemoryFiles implements FilesClient {
  entries: FileEntry[] = [];
  loaded = true;
  synced = false;

  constructor(private c: MemoryClient) {}

  async refresh(): Promise<void> {
    await this.c.world.request();
    this.pull();
  }

  private pull(): void {
    const { uid } = this.c.user();
    this.entries = [...this.c.world.files.values()]
      .filter((f) => f.owner === uid)
      .map((f) => ({ ...f.entry }))
      .sort((a, b) => b.created - a.created);
    this.synced = true;
    this.c.emit('files', { synced: true });
  }

  private changed(): void {
    this.pull();
    for (const c of this.c.world.clientsOf(this.c.user().uid, this.c)) void c.account?.files.refresh().catch(() => {});
  }

  get(id: string): FileEntry | undefined {
    return this.entries.find((f) => f.id === id);
  }

  usage() {
    const sum = (k: 'size' | 'stored') => this.entries.reduce((n, f) => n + f[k], 0);
    return { count: this.entries.length, size: sum('size'), stored: sum('stored') };
  }

  upload(file: UploadSource, opts: UploadOptions = {}): Promise<FileEntry> {
    const name = file.name || 'untitled';
    return this.c.track('upload', name, file.size, () => {
      const owner = this.c.user().uid;
      const created = this.c.world.stamp();
      const scope = opts.scope ?? 'drive';
      const entry: FileEntry = {
        id: hex(random(16)),
        name,
        size: file.size,
        type: file.type || '',
        modified: file.lastModified ?? created,
        created,
        stored: file.size,
        chunks: Math.max(1, Math.ceil(file.size / CHUNK)),
        chunkSize: CHUNK,
        scope,
        link: !!opts.link,
        expires: scope === 'transfer' ? created + TRANSFER_MS : 0,
        key: random(32),
      };
      this.c.world.files.set(entry.id, { owner, entry, blob: file.slice(0, file.size, file.type) });
      this.changed();
      return this.get(entry.id)!;
    });
  }

  private async own(id: string): Promise<StoredFile> {
    await this.c.world.request();
    const f = this.c.world.files.get(id);
    if (!f || f.owner !== this.c.user().uid) throw notFound();
    return f;
  }

  async remove(id: string): Promise<void> {
    await this.own(id);
    this.c.world.files.delete(id);
    this.changed();
  }

  async setLink(id: string, enabled: boolean): Promise<void> {
    const f = await this.own(id);
    if (f.entry.link !== enabled) this.c.world.log(this.c.user(), enabled ? 'file_link_on' : 'file_link_off', { file: id });
    f.entry.link = enabled;
    this.changed();
  }

  shareLink(entry: FileEntry, origin: string = location.origin): string {
    return `${origin}/get/#${entry.id}.${b64(entry.key)}`;
  }

  ref(entry: FileEntry): FileRef {
    return { id: entry.id, key: entry.key, own: true };
  }
}

// --------------------------------------------------------------- messaging

class MemoryMessaging implements MessagingClient {
  readonly contacts: Map<string, Contact>;
  link: LinkState = 'connecting';
  loaded = true;
  synced = false;
  threadPeer: string | null = null;
  attentive: () => boolean = () => true;
  private shown = PAGE;
  private stopped = false;

  constructor(
    private c: MemoryClient,
    private device: Device,
    private local: Conversations,
  ) {
    this.contacts = local.contacts;
  }

  // -------------------------------------------------------- connection

  connect(): void {
    if (this.stopped) return;
    const up = this.c.world.online && !this.c.world.sealed;
    this.link = up ? 'online' : 'offline';
    this.synced = false;
    if (up) {
      this.drain();
      this.synced = true;
    }
    this.c.emit('link', { state: this.link, synced: this.synced });
  }

  stop(): void {
    this.stopped = true;
    this.link = 'offline';
    this.synced = false;
    this.c.emit('link', { state: 'offline', synced: false });
  }

  async takeOver(): Promise<void> {
    this.connect();
  }

  /** Take in what the server queued for this device. */
  drain(): void {
    if (this.link !== 'online' || this.stopped) return;
    const uid = this.c.me!.uid;
    for (let d = this.device.queue.shift(); d; d = this.device.queue.shift()) {
      if (d.t === 'receipt') {
        const id = d.id;
        const m = this.messages(d.from).find((x) => x.id === id);
        if (m) {
          m.state = 'delivered';
          delete m.error;
        }
        this.changed(d.from);
        continue;
      }
      const own = d.from === uid;
      const peer = own ? d.peer : d.from;
      const contact = this.contacts.get(peer) ?? this.adopt(this.c.world.byId(peer)!);
      this.record(contact, d.message);
      if (!own && !(this.threadPeer === peer && this.attentive())) contact.unread++;
      this.changed(peer);
      if (!own) this.c.world.deliver(this.c.world.byId(peer)!, { t: 'receipt', from: uid, id: d.message.id });
    }
  }

  private changed(peer: string): void {
    this.c.emit('contacts', { unread: this.unreadTotal() });
    if (this.threadPeer === peer) this.c.emit('thread', { peer });
  }

  // ---------------------------------------------------------- contacts

  list(): Contact[] {
    return [...this.contacts.values()].sort((a, b) => (b.last?.ts ?? b.added) - (a.last?.ts ?? a.added));
  }

  unreadTotal(): number {
    let n = 0;
    for (const c of this.contacts.values()) n += c.unread;
    return n;
  }

  private adopt(user: User): Contact {
    const contact: Contact = {
      uid: user.uid,
      username: user.username,
      displayName: user.displayName,
      accountPub: user.accountPub,
      verified: false,
      added: this.c.world.stamp(),
      devices: [],
      unread: 0,
      last: null,
    };
    this.contacts.set(contact.uid, contact);
    return contact;
  }

  async addContact(username: string): Promise<Contact> {
    const name = normalizeUsername(username).replace(/^@/, '');
    if (name === this.c.me!.username) throw new Error('That is your own username.');
    const known = [...this.contacts.values()].find((c) => c.username === name);
    if (known) return known;
    await this.c.world.request();
    const user = this.c.world.users.get(name);
    if (!user) throw new Error(`Nobody here is called “${name}”. Usernames must match exactly.`);
    const contact = this.contacts.get(user.uid) ?? this.adopt(user);
    this.changed(contact.uid);
    return contact;
  }

  async setVerified(uid: string, verified: boolean): Promise<void> {
    const c = this.contacts.get(uid);
    if (!c) return;
    c.verified = verified;
    this.changed(uid);
  }

  async removeContact(uid: string): Promise<void> {
    this.contacts.delete(uid);
    this.local.messages.delete(uid);
    if (this.threadPeer === uid) this.closeThread();
    this.changed(uid);
  }

  /** Looks like the real one and is the same for both people; proves nothing. */
  async safetyNumber(uid: string): Promise<string> {
    const c = this.contacts.get(uid);
    if (!c) return '';
    const text = [this.c.me!.accountPub, c.accountPub].sort().join();
    return Array.from({ length: 6 }, (_, i) => {
      let n = i + 1;
      for (const ch of text) n = (n * 31 + ch.charCodeAt(0)) % 99991;
      return String(n).padStart(5, '0');
    }).join(' ');
  }

  // ----------------------------------------------------------- threads

  private messages(peer: string): ChatMessage[] {
    const list = this.local.messages.get(peer) ?? [];
    this.local.messages.set(peer, list);
    return list;
  }

  get thread(): ChatMessage[] {
    return this.threadPeer ? this.messages(this.threadPeer).slice(-this.shown) : [];
  }

  get threadMore(): boolean {
    return !!this.threadPeer && this.messages(this.threadPeer).length > this.shown;
  }

  async openThread(uid: string): Promise<void> {
    this.shown = PAGE;
    this.threadPeer = uid;
    await this.markRead(uid);
    this.c.emit('thread', { peer: uid });
  }

  async loadEarlier(): Promise<void> {
    if (!this.threadPeer) return;
    this.shown += PAGE;
    this.c.emit('thread', { peer: this.threadPeer });
  }

  closeThread(): void {
    this.threadPeer = null;
    this.c.emit('thread', { peer: null });
  }

  async markRead(uid: string): Promise<void> {
    const c = this.contacts.get(uid);
    if (!c || c.unread === 0) return;
    c.unread = 0;
    this.c.emit('contacts', { unread: this.unreadTotal() });
  }

  // -------------------------------------------------------------- send

  private record(contact: Contact, m: ChatMessage): void {
    const list = this.messages(contact.uid);
    const at = list.findIndex((x) => x.id === m.id);
    if (at >= 0) list[at] = m;
    else list.push(m);
    list.sort((a, b) => a.ts - b.ts);
    const text = m.kind === 'file' ? `File: ${m.file?.name ?? 'file'}` : m.body.length > 80 ? `${m.body.slice(0, 80)}…` : m.body;
    if (!contact.last || m.ts >= contact.last.ts) contact.last = { ts: m.ts, text, out: m.out };
  }

  private async post(peer: string, m: ChatMessage): Promise<void> {
    const contact = this.contacts.get(peer);
    if (!contact) throw new Error('Add this person as a contact first.');
    const world = this.c.world;
    const { uid, deviceId } = this.c.me!;
    m.state = 'sending';
    delete m.error;
    this.record(contact, m);
    this.changed(peer);
    try {
      await world.request();
      const to = world.byId(peer)!;
      m.state = 'sent';
      contact.devices = to.devices.map((d) => d.id);
      world.deliver(this.c.user(), { t: 'message', from: uid, peer, message: m }, deviceId);
      world.deliver(to, { t: 'message', from: uid, peer, message: { ...m, out: false, state: undefined } });
    } catch (e) {
      m.state = 'failed';
      m.error = explain(e);
    }
    this.changed(peer);
  }

  async sendText(peer: string, body: string): Promise<void> {
    const text = body.trim().slice(0, 16_000);
    if (text) await this.post(peer, { id: randomId(), ts: this.c.world.stamp(), out: true, kind: 'text', body: text });
  }

  sendFile(peer: string, file: ChatFile, caption = ''): Promise<void> {
    return this.post(peer, { id: randomId(), ts: this.c.world.stamp(), out: true, kind: 'file', body: caption.trim(), file });
  }

  async retry(peer: string, id: string): Promise<void> {
    const m = this.messages(peer).find((x) => x.id === id);
    if (m?.out && m.state === 'failed') await this.post(peer, m);
  }
}
