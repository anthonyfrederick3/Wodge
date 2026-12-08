// End-to-end encrypted messaging, the way Wire does it:
//
//   * every browser is a device with its own identity keys;
//   * a message is encrypted separately for every device of the recipient and
//     for the sender's other devices, each over its own Double Ratchet session;
//   * the server checks that the sender covered exactly the right devices and
//     answers with the difference if not ("device mismatch"), so a sender can
//     never silently leave a device out, or keep writing to a removed one;
//   * the server stores a ciphertext only until the device acknowledges it.
//
// Devices are trusted only if the account key signed them. The account key of
// each contact is pinned when the contact is added and can be compared in
// person as a safety number.

import { ApiError, api, explain, getBase, getToken } from './api';
import { type Bytes, b64, fromUtf8, randomId, unb64, utf8 } from './bytes';
import { type DeviceKeys, newOneTimeKeys, safetyNumber, verifyDevice, verifySignedPrekey } from './crypto/keys';
import {
  type SessionState,
  RatchetError,
  decrypt,
  encrypt,
  initiate,
  pad,
  parseMessage,
  respond,
  unpad,
} from './crypto/ratchet';
import { PREKEY_BATCH, type Unlocked, opkRecords } from './session';
import type { Change } from './store/sealed';

export interface Contact {
  uid: string;
  username: string;
  displayName: string;
  /** The account key seen when this contact was added. It never changes. */
  accountPub: string;
  /** The safety number was compared with this person. */
  verified: boolean;
  added: number;
  /** Device ids the last successful send covered. */
  devices: string[];
  unread: number;
  last: { ts: number; text: string; out: boolean } | null;
}

export interface ChatFile {
  id: string;
  key: string;
  name: string;
  size: number;
  type: string;
}

export interface ChatMessage {
  id: string;
  ts: number;
  out: boolean;
  kind: 'text' | 'file' | 'notice';
  body: string;
  file?: ChatFile;
  state?: 'sending' | 'sent' | 'delivered' | 'failed';
  error?: string;
}

type Payload =
  | { t: 'text'; id: string; ts: number; peer: string; body: string }
  | { t: 'file'; id: string; ts: number; peer: string; body: string; file: ChatFile }
  | { t: 'receipt'; peer: string; items: [id: string, ts: number][] };

interface Envelope {
  id: string;
  from_user: string;
  from_device: string;
  ct: string;
  ts: number;
}

interface DeviceSessions {
  ikDh: string;
  /** Most recently used first. */
  sessions: SessionState[];
}

type Recipients = Record<string, Record<string, string>>;
type Targets = Map<string, Set<string>>;

/**
 * offline     no connection; sends fall back to plain requests
 * connecting  opening the socket
 * online      live
 * passive     another tab of this browser holds the connection
 */
export type LinkState = 'offline' | 'connecting' | 'online' | 'passive';
export type MessagingEvent = 'contacts' | 'thread' | 'link';
export type PushKind = 'vault' | 'files' | 'devices';

export class IdentityChanged extends Error {
  constructor(name: string, readonly uid?: string) {
    super(`The server presented a different identity key for ${name}. Nothing was sent.`);
    this.name = 'IdentityChanged';
  }
}

const MAX_SESSIONS = 4;
const MAX_BODY = 16_000;
const PAGE = 200;
const LOW_PREKEYS = 20;

const msgKey = (peer: string, ts: number, id: string) => `msg/${peer}/${String(ts).padStart(13, '0')}-${id}`;
const pair = (k: { priv: string; pub: string }) => ({ priv: unb64(k.priv), pub: unb64(k.pub) });
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

function preview(m: ChatMessage): string {
  if (m.kind === 'file') return `File: ${m.file?.name ?? 'file'}`;
  return m.body.length > 80 ? `${m.body.slice(0, 80)}…` : m.body;
}

export class Messenger {
  contacts = new Map<string, Contact>();
  link: LinkState = 'offline';
  /** The queue of messages that arrived while away has been drained. */
  synced = false;
  loaded = false;
  /** The conversation on screen, oldest first. */
  thread: ChatMessage[] = [];
  threadPeer: string | null = null;
  /** There are older messages than the ones loaded. */
  threadMore = false;

  private ws: WebSocket | null = null;
  private stopped = false;
  private work: Promise<unknown> = Promise.resolve();
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private rid = 0;
  private clockOffset = 0;
  private lastStamp = 0;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private ownDevices = new Set<string>();
  private healed = new Map<string, number>();
  private inFlight = new Set<string>();
  private listeners = new Set<(what: MessagingEvent) => void>();
  private pushListeners = new Set<(kind: PushKind) => void>();
  private channel: BroadcastChannel | null = null;
  private releaseLock: (() => void) | null = null;
  private activating = false;
  private tabId = randomId();
  /** Is the open conversation actually being looked at? Set by the UI. */
  attentive: () => boolean = () => true;

  constructor(private u: Unlocked) {}

  private get me() {
    return this.u.me;
  }
  private get store() {
    return this.u.store;
  }
  private get device(): DeviceKeys {
    return this.u.device;
  }

  // ------------------------------------------------------------ plumbing

  watch(fn: (what: MessagingEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The server tells other devices of this account when something changed. */
  onPush(fn: (kind: PushKind) => void): () => void {
    this.pushListeners.add(fn);
    return () => this.pushListeners.delete(fn);
  }

  private emit(what: MessagingEvent): void {
    for (const fn of this.listeners) fn(what);
  }

  /** Ratchet state must change one step at a time: everything that touches it queues here. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.work.then(job, job);
    this.work = run.catch(() => {});
    return run;
  }

  private now(): number {
    return Date.now() + this.clockOffset;
  }

  /** A timestamp for an outgoing message: server time, and never the same twice, so order is kept. */
  private stamp(): number {
    this.lastStamp = Math.max(this.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  private setLink(state: LinkState): void {
    if (this.link === state) return;
    this.link = state;
    this.emit('link');
  }

  // ------------------------------------------------------------ start/stop

  async load(): Promise<void> {
    if (this.loaded) return;
    for (const [, contact] of await this.store.list<Contact>('contact/')) {
      this.contacts.set(contact.uid, contact);
      const pin = `pin/${contact.uid}`;
      if (!(await this.store.get<string>(pin))) await this.store.put(pin, contact.accountPub);
    }
    this.ownDevices = new Set((await this.store.get<string[]>('own-devices')) ?? []);
    this.loaded = true;
    this.emit('contacts');
  }

  /** Load contacts and go live. Safe to call again after `stop`. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.load();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline);
      window.addEventListener('focus', this.onFocus);
    }
    if (typeof BroadcastChannel !== 'undefined' && typeof navigator !== 'undefined' && navigator.locks) {
      this.channel = new BroadcastChannel(`astronote-live-${this.me.uid}`);
      this.channel.onmessage = (e) => {
        if (e.data?.t === 'yield' && e.data.from !== this.tabId) void this.yieldToOtherTab();
      };
    }
    await this.activate();
  }

  /**
   * Only one tab per browser may hold the connection, because two tabs
   * advancing the same ratchets would corrupt them. The tab in use takes over.
   */
  private async activate(): Promise<void> {
    if (this.stopped || this.activating) return;
    if (this.channel && !this.releaseLock) {
      this.activating = true;
      try {
        this.channel.postMessage({ t: 'yield', from: this.tabId });
        await new Promise<void>((granted) => {
          void navigator.locks.request(`astronote-live-${this.me.uid}`, () => {
            granted();
            return new Promise<void>((release) => (this.releaseLock = release));
          });
        });
        if (this.stopped) return this.release();
        // Another tab may have moved things on while this one was passive.
        await this.reload();
      } finally {
        this.activating = false;
      }
    }
    this.link = 'offline';
    this.connect();
  }

  private release(): void {
    this.releaseLock?.();
    this.releaseLock = null;
  }

  private async yieldToOtherTab(): Promise<void> {
    if (!this.releaseLock) return;
    this.disconnect();
    this.setLink('passive');
    await this.work;
    this.release();
  }

  private async reload(): Promise<void> {
    this.contacts.clear();
    this.loaded = false;
    await this.load();
    const fresh = await this.store.get<DeviceKeys>('device');
    if (fresh) Object.assign(this.u.device, fresh);
    if (this.threadPeer) await this.openThread(this.threadPeer);
  }

  private onOnline = () => {
    if (this.link === 'offline') this.connect();
  };

  private onFocus = () => {
    if (this.link === 'passive') void this.activate();
  };

  /** Make this tab the live one. */
  takeOver(): Promise<void> {
    return this.activate();
  }

  stop(): void {
    this.stopped = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline);
      window.removeEventListener('focus', this.onFocus);
    }
    this.disconnect();
    this.channel?.close();
    this.channel = null;
    this.release();
    this.setLink('offline');
  }

  // ------------------------------------------------------------ connection

  private wsUrl(): string {
    const base = getBase() || location.origin;
    return `${base.replace(/^http/, 'ws')}/v1/ws`;
  }

  private connect(): void {
    if (this.stopped || this.ws || this.link === 'passive') return;
    const token = getToken();
    if (!token) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.setLink('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl());
    } catch {
      return this.retryLater();
    }
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', token }));
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      try {
        this.onFrame(JSON.parse(e.data as string));
      } catch {
        // A frame this version does not understand is ignored.
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.dropSocket();
      if (this.link !== 'passive') {
        this.setLink('offline');
        this.retryLater();
      }
    };
  }

  private dropSocket(): void {
    this.ws = null;
    this.synced = false;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pingTimer = this.pongTimer = null;
    for (const [rid, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new ApiError(0, 'offline', 'The connection dropped before the server answered.'));
      this.pending.delete(rid);
    }
  }

  private disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.dropSocket();
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
  }

  private retryLater(): void {
    if (this.stopped || this.reconnectTimer) return;
    const steps = [400, 1000, 2000, 5000, 10000, 15000];
    const wait = steps[Math.min(this.attempts++, steps.length - 1)] * (0.75 + Math.random() / 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  private wsSend(frame: unknown): boolean {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  private onFrame(f: any): void {
    switch (f.t) {
      case 'ready':
        this.clockOffset = f.time - Date.now();
        this.attempts = 0;
        this.setLink('online');
        this.pingTimer = setInterval(() => this.ping(), 25_000);
        void this.enqueue(() => this.replenish(f.prekeys));
        void this.refreshOwnDevices();
        break;
      case 'batch':
        void this.enqueue(() => this.receive(f.items));
        break;
      case 'msg':
        void this.enqueue(() => this.receive([f.env]));
        break;
      case 'synced':
        void this.enqueue(async () => {
          this.synced = true;
          this.emit('link');
        });
        break;
      case 'sent':
      case 'failed': {
        const p = this.pending.get(f.rid);
        if (!p) break;
        this.pending.delete(f.rid);
        clearTimeout(p.timer);
        if (f.t === 'sent') p.resolve({ id: f.id, ts: f.ts });
        else p.reject(new ApiError(f.error === 'device_mismatch' ? 412 : 400, f.error, f.message, f.detail));
        break;
      }
      case 'pong':
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = null;
        this.clockOffset = f.time - Date.now();
        break;
      case 'replaced':
        // Another tab, or another copy of this browser profile, took over.
        this.setLink('passive');
        break;
      case 'vault':
      case 'files':
      case 'devices':
        for (const fn of this.pushListeners) fn(f.t);
        if (f.t === 'devices') void this.refreshOwnDevices();
        break;
      case 'error':
        // Let the ordinary request path discover that the session ended.
        void api('GET', '/me').catch(() => {});
        break;
    }
  }

  private ping(): void {
    if (!this.wsSend({ t: 'ping', n: Date.now() })) return;
    this.pongTimer ??= setTimeout(() => {
      this.pongTimer = null;
      this.ws?.close();
    }, 10_000);
  }

  private async refreshOwnDevices(): Promise<void> {
    try {
      const me = await api<{ devices: { id: string; current: boolean }[] }>('GET', '/me');
      this.ownDevices = new Set(me.devices.filter((d) => !d.current).map((d) => d.id));
      await this.store.put('own-devices', [...this.ownDevices]);
    } catch {
      // Not essential: a send learns the right list from the server anyway.
    }
  }

  /** Keep enough one-time prekeys on the server for people to start sessions while this browser is closed. */
  private async replenish(onServer: number): Promise<void> {
    if (onServer >= LOW_PREKEYS) return;
    const fresh = newOneTimeKeys(this.device, PREKEY_BATCH);
    // Store the private halves first: a published key without its private half would break a session.
    await this.store.write([['device', this.device], ...opkRecords(fresh.privateKeys)]);
    await api('POST', '/prekeys', { opks: fresh.publicKeys }).catch(() => {});
  }

  // -------------------------------------------------------------- contacts

  list(): Contact[] {
    return [...this.contacts.values()].sort((a, b) => (b.last?.ts ?? b.added) - (a.last?.ts ?? a.added));
  }

  unreadTotal(): number {
    let n = 0;
    for (const c of this.contacts.values()) n += c.unread;
    return n;
  }

  private async adopt(user: { id: string; username: string; display_name: string; account_pub: string; devices?: string[] }): Promise<Contact> {
    const existing = this.contacts.get(user.id);
    const pinned = existing?.accountPub ?? await this.store.get<string>(`pin/${user.id}`);
    if (pinned && pinned !== user.account_pub) throw new IdentityChanged(user.username, user.id);
    if (existing) return existing;
    const contact: Contact = {
      uid: user.id,
      username: user.username,
      displayName: user.display_name,
      accountPub: user.account_pub,
      verified: false,
      added: this.now(),
      devices: user.devices ?? [],
      unread: 0,
      last: null,
    };
    this.contacts.set(contact.uid, contact);
    await this.store.write([[`contact/${contact.uid}`, contact], [`pin/${contact.uid}`, contact.accountPub]]);
    return contact;
  }

  /** Find someone by exact username and remember their identity key. */
  async addContact(username: string): Promise<Contact> {
    const name = username.trim().toLowerCase().replace(/^@/, '');
    if (name === this.me.username) throw new Error('That is your own username.');
    const found = [...this.contacts.values()].find((c) => c.username === name);
    if (found) return found;
    let user;
    try {
      user = await api('POST', '/users/lookup', { username: name });
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new Error(`Nobody here is called “${name}”. Usernames must match exactly.`);
      throw e;
    }
    const contact = await this.adopt(user);
    this.emit('contacts');
    return contact;
  }

  private async contactFor(uid: string): Promise<Contact> {
    return this.contacts.get(uid) ?? this.adopt(await api('GET', `/users/${uid}`));
  }

  async setVerified(uid: string, verified: boolean): Promise<void> {
    const c = this.contacts.get(uid);
    if (!c) return;
    c.verified = verified;
    await this.store.put(`contact/${uid}`, c);
    this.emit('contacts');
  }

  /** Remove a contact and the conversation with them from this browser. */
  async removeContact(uid: string): Promise<void> {
    await this.enqueue(async () => {
      this.contacts.delete(uid);
      await Promise.all([this.store.del(`contact/${uid}`), this.store.clear(`msg/${uid}/`), this.store.clear(`sess/${uid}/`), this.store.del(`pin/${uid}`)]);
    });
    if (this.threadPeer === uid) this.closeThread();
    this.emit('contacts');
  }

  safetyNumber(uid: string): Promise<string> {
    const c = this.contacts.get(uid);
    if (!c) return Promise.resolve('');
    return safetyNumber(unb64(this.me.accountPub), unb64(c.accountPub));
  }

  // --------------------------------------------------------------- threads

  async openThread(uid: string): Promise<void> {
    const rows = await this.store.tail<ChatMessage>(`msg/${uid}/`, PAGE + 1);
    this.threadMore = rows.length > PAGE;
    this.thread = rows.slice(-PAGE).map(([, m]) => this.settleStale(m));
    this.threadPeer = uid;
    await this.markRead(uid);
    this.emit('thread');
  }

  /** A message still marked as sending after a reload did not go out. */
  private settleStale(m: ChatMessage): ChatMessage {
    if (m.state === 'sending' && !this.inFlight.has(m.id)) {
      m.state = 'failed';
      m.error = 'Not sent. The page was closed before the server confirmed it.';
    }
    return m;
  }

  async loadEarlier(): Promise<void> {
    const uid = this.threadPeer;
    const first = this.thread[0];
    if (!uid || !first) return;
    const rows = await this.store.tail<ChatMessage>(`msg/${uid}/`, PAGE + 1, msgKey(uid, first.ts, first.id));
    this.threadMore = rows.length > PAGE;
    this.thread = [...rows.slice(-PAGE).map(([, m]) => this.settleStale(m)), ...this.thread];
    this.emit('thread');
  }

  closeThread(): void {
    this.threadPeer = null;
    this.thread = [];
    this.emit('thread');
  }

  async markRead(uid: string): Promise<void> {
    const c = this.contacts.get(uid);
    if (!c || c.unread === 0) return;
    c.unread = 0;
    await this.store.put(`contact/${uid}`, c);
    this.emit('contacts');
  }

  /** Put a message into the open thread at its place, or replace it there. */
  private show(peer: string, m: ChatMessage): void {
    if (this.threadPeer !== peer) return;
    const at = this.thread.findIndex((x) => x.id === m.id);
    if (at >= 0) {
      this.thread[at] = m;
      return;
    }
    let i = this.thread.length;
    while (i > 0 && (this.thread[i - 1].ts > m.ts || (this.thread[i - 1].ts === m.ts && this.thread[i - 1].id > m.id))) i--;
    this.thread.splice(i, 0, m);
  }

  /** Changes that record a message and move its conversation to the top. */
  private record(peer: string, contact: Contact, m: ChatMessage, countUnread: boolean): Change[] {
    if (!contact.last || m.ts >= contact.last.ts) contact.last = { ts: m.ts, text: preview(m), out: m.out };
    if (countUnread && !(this.threadPeer === peer && this.attentive())) contact.unread += 1;
    this.show(peer, m);
    return [
      [msgKey(peer, m.ts, m.id), m],
      [`contact/${peer}`, contact],
    ];
  }

  // --------------------------------------------------------------- receive

  private async receive(envelopes: Envelope[]): Promise<void> {
    const done: string[] = [];
    const receipts = new Map<string, [string, number][]>();
    let touchedContacts = false;
    let touchedThread = false;
    for (const env of envelopes) {
      try {
        const result = await this.openEnvelope(env);
        if (result) {
          touchedContacts = true;
          touchedThread ||= result.peer === this.threadPeer;
          if (result.receipt) {
            const list = receipts.get(result.peer) ?? [];
            list.push(result.receipt);
            receipts.set(result.peer, list);
          }
        }
      } catch (e) {
        touchedContacts = true;
        touchedThread = true;
        await this.undecryptable(env, e).catch(() => {});
      }
      done.push(env.id);
    }
    // Acknowledge after the ratchet updates have been saved and messages displayed.
    this.wsSend({ t: 'ack', ids: done });
    if (touchedContacts) this.emit('contacts');
    if (touchedThread) this.emit('thread');
    for (const [peer, items] of receipts) {
      void this.deliver(peer, { t: 'receipt', peer, items }).catch(() => {});
    }
  }

  private async openEnvelope(env: Envelope): Promise<{ peer: string; receipt?: [string, number] } | null> {
    const own = env.from_user === this.me.uid;
    const sender = own ? null : await this.contactFor(env.from_user);
    const accountPub = unb64(own ? this.me.accountPub : sender!.accountPub);
    const parsed = parseMessage(unb64(env.ct));
    const key = `sess/${env.from_user}/${env.from_device}`;
    const rec = (await this.store.get<DeviceSessions>(key)) ?? { ikDh: '', sessions: [] };
    const changes: Change[] = [];
    let plaintext: Bytes | null = null;

    for (let i = 0; i < rec.sessions.length && !plaintext; i++) {
      try {
        const out = decrypt(rec.sessions[i], parsed);
        plaintext = out.plaintext;
        rec.sessions.splice(i, 1);
        rec.sessions.unshift(out.state);
      } catch (e) {
        // The server delivered this one before and the acknowledgement was lost.
        if (e instanceof RatchetError && e.code === 'duplicate') return null;
      }
    }

    if (!plaintext && parsed.pre) {
      const pre = parsed.pre;
      if (!verifyDevice(accountPub, env.from_device, pre.ikSign, pre.ikDh, pre.cert)) {
        const current = !own && await api<{ account_pub: string }>('GET', `/users/${env.from_user}`).catch(() => null);
        if (sender && current && current.account_pub !== sender.accountPub) {
          throw new IdentityChanged(sender.displayName);
        }
        throw new Error('The sending device is not certified by the account key.');
      }
      if (rec.sessions.some((s) => s.origin === b64(pre.ek))) return null;
      if (pre.spkId !== this.device.spk.id) throw new Error('The message was encrypted to a prekey this browser no longer has.');
      let opk: string | undefined;
      if (pre.opkId !== null) {
        opk = await this.store.get<string>(`opk/${pre.opkId}`);
        if (!opk) throw new Error('The one-time prekey this message used was already consumed.');
        changes.push([`opk/${pre.opkId}`, null]);
      }
      const state = respond(
        { ikDh: pair(this.device.ikDh), spk: pair(this.device.spk), accountPub: unb64(this.me.accountPub) },
        pre,
        opk ? unb64(opk) : null,
        accountPub,
        this.now(),
      );
      const out = decrypt(state, parsed);
      plaintext = out.plaintext;
      rec.ikDh = b64(pre.ikDh);
      rec.sessions.unshift(out.state);
    }
    if (!plaintext) throw new Error('No session could decrypt this message.');

    rec.sessions.length = Math.min(rec.sessions.length, MAX_SESSIONS);
    changes.push([key, rec]);

    const payload = JSON.parse(fromUtf8(unpad(plaintext))) as Payload;
    let result: { peer: string; receipt?: [string, number] } | null = null;

    if (payload.t === 'text' || payload.t === 'file') {
      // A message from one of my own devices belongs to the conversation it names.
      const peer = own ? text(payload.peer, 64) : env.from_user;
      if (!peer || peer === this.me.uid) throw new Error('The message names no conversation.');
      const contact = own ? await this.contactFor(peer) : sender!;
      const id = text(payload.id, 64);
      // Order by the sender's clock, unless it disagrees wildly with the server's.
      const claimed = Number(payload.ts);
      const ts = Number.isFinite(claimed) && Math.abs(claimed - env.ts) < 300_000 ? claimed : env.ts;
      const m: ChatMessage = { id, ts, out: own, kind: payload.t, body: text(payload.body, MAX_BODY) };
      if (own) m.state = 'sent';
      if (payload.t === 'file') {
        const f = payload.file ?? ({} as ChatFile);
        m.file = { id: text(f.id, 32), key: text(f.key, 64), name: text(f.name, 255) || 'file', size: Number(f.size) || 0, type: text(f.type, 127) };
      }
      changes.push(...this.record(peer, contact, m, !own));
      result = { peer, receipt: own ? undefined : [id, claimed] };
    } else if (payload.t === 'receipt' && !own && Array.isArray(payload.items)) {
      for (const item of payload.items.slice(0, 500)) {
        const [id, ts] = item;
        const k = msgKey(env.from_user, Number(ts), text(id, 64));
        const m = this.thread.find((x) => x.id === id && this.threadPeer === env.from_user) ?? (await this.store.get<ChatMessage>(k));
        if (m && m.out && m.state !== 'delivered') {
          m.state = 'delivered';
          delete m.error;
          changes.push([k, m]);
          this.show(env.from_user, m);
        }
      }
      result = { peer: env.from_user };
    }
    // One write: the ratchet step, the message and the spent prekey land together or not at all.
    await this.store.write(changes);
    return result;
  }

  /**
   * A message that cannot be decrypted is reported in the conversation, and
   * the broken session is replaced: our next message to that device starts a
   * fresh one, which the other side then adopts.
   */
  private async undecryptable(env: Envelope, cause: unknown): Promise<void> {
    if (env.from_user === this.me.uid) return;
    const contact = this.contacts.get(env.from_user);
    if (!contact) return;
    const m: ChatMessage = {
      id: `n-${env.id}`,
      ts: env.ts,
      out: false,
      kind: 'notice',
      body: cause instanceof IdentityChanged
        ? `The identity key for ${contact.displayName} changed. Verify their new safety number before continuing.`
        : `A message from ${contact.displayName} could not be decrypted. Ask them to send it again.`,
      error: cause instanceof Error ? cause.message : String(cause),
    };
    await this.store.write([[`sess/${env.from_user}/${env.from_device}`, null], ...this.record(env.from_user, contact, m, false)]);
    if (cause instanceof IdentityChanged) return;
    const last = this.healed.get(env.from_device) ?? 0;
    if (Date.now() - last > 60_000) {
      this.healed.set(env.from_device, Date.now());
      void this.deliver(env.from_user, { t: 'receipt', peer: env.from_user, items: [] }).catch(() => {});
    }
  }

  // ------------------------------------------------------------------ send

  private transport(body: { peer: string; recipients: Recipients }): Promise<{ id: string; ts: number }> {
    if (this.link === 'online' && this.ws?.readyState === 1) {
      const rid = ++this.rid;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(rid);
          reject(new ApiError(0, 'offline', 'The server did not answer in time.'));
        }, 15_000);
        this.pending.set(rid, { resolve, reject, timer });
        this.wsSend({ t: 'send', rid, ...body });
      });
    }
    return api('POST', '/messages', body);
  }

  /** Encrypt for every target device that has no ciphertext yet, opening sessions where needed. */
  private async seal(peer: string, targets: Targets, cts: Recipients, plaintext: Bytes, discover: boolean): Promise<void> {
    const changes: Change[] = [];
    for (const [uid, dids] of targets) {
      const ready = new Map<string, DeviceSessions>();
      const need: string[] = [];
      for (const did of dids) {
        if (cts[uid]?.[did]) continue;
        const rec = await this.store.get<DeviceSessions>(`sess/${uid}/${did}`);
        if (rec?.sessions[0]?.cks) ready.set(did, rec);
        else need.push(did);
      }
      const all = discover && uid === peer && dids.size === 0;
      if (need.length || all) {
        const pinned = uid === this.me.uid ? this.me.accountPub : this.contacts.get(uid)!.accountPub;
        const res = await api('POST', `/users/${uid}/bundles`, all ? {} : { devices: need });
        if (res.user.account_pub !== pinned) throw new IdentityChanged(res.user.username);
        const accountPub = unb64(pinned);
        for (const b of res.bundles) {
          const ikSign = unb64(b.ik_sign);
          const ikDh = unb64(b.ik_dh);
          const spk = unb64(b.spk.key);
          // A device the account key did not sign gets nothing. The send then
          // fails as incomplete instead of leaking to a device the server made up.
          if (!verifyDevice(accountPub, b.device_id, ikSign, ikDh, unb64(b.cert))) continue;
          if (!verifySignedPrekey(ikSign, spk, unb64(b.spk.sig))) continue;
          const state = initiate(
            {
              ikDh: pair(this.device.ikDh),
              ikSignPub: unb64(this.device.ikSign.pub),
              cert: unb64(this.device.cert),
              accountPub: unb64(this.me.accountPub),
            },
            { ikDh, spkId: b.spk.id, spk, opk: b.opk ? { id: b.opk.id, key: unb64(b.opk.key) } : null, accountPub },
            this.now(),
          );
          const old = await this.store.get<DeviceSessions>(`sess/${uid}/${b.device_id}`);
          ready.set(b.device_id, { ikDh: b.ik_dh, sessions: [state, ...(old?.sessions ?? [])].slice(0, MAX_SESSIONS) });
          dids.add(b.device_id);
        }
      }
      for (const [did, rec] of ready) {
        const out = encrypt(rec.sessions[0], plaintext);
        rec.sessions[0] = out.state;
        (cts[uid] ??= {})[did] = b64(out.message);
        changes.push([`sess/${uid}/${did}`, rec]);
      }
      cts[uid] ??= {};
    }
    // Persist the advanced ratchets before anything leaves, so a key is never used twice.
    await this.store.write(changes);
  }

  private async reconcile(detail: any, targets: Targets, cts: Recipients): Promise<void> {
    const changes: Change[] = [];
    for (const [uid, dids] of Object.entries<string[]>(detail?.missing ?? {})) {
      const set = targets.get(uid) ?? new Set<string>();
      for (const d of dids) set.add(d);
      targets.set(uid, set);
    }
    for (const [uid, dids] of Object.entries<string[]>(detail?.deleted ?? {})) {
      for (const d of dids) {
        targets.get(uid)?.delete(d);
        if (cts[uid]) delete cts[uid][d];
        changes.push([`sess/${uid}/${d}`, null]);
      }
    }
    await this.store.write(changes);
  }

  private async deliver(peer: string, payload: Payload): Promise<{ id: string; ts: number }> {
    const contact = this.contacts.get(peer);
    if (!contact) throw new Error('Add this person as a contact first.');
    const plaintext = pad(utf8(JSON.stringify(payload)));
    const targets: Targets = new Map([
      [peer, new Set(contact.devices)],
      [this.me.uid, new Set(this.ownDevices)],
    ]);
    const cts: Recipients = {};
    for (let attempt = 0; attempt < 4; attempt++) {
      await this.enqueue(() => this.seal(peer, targets, cts, plaintext, attempt === 0));
      try {
        const sent = await this.transport({ peer, recipients: cts });
        await this.enqueue(() => this.remember(contact, targets));
        return sent;
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'device_mismatch') throw e;
        await this.enqueue(() => this.reconcile(e.detail, targets, cts));
      }
    }
    throw new Error(`A device on ${contact.displayName}’s account could not be verified, so nothing was sent.`);
  }

  private async remember(contact: Contact, targets: Targets): Promise<void> {
    const peerDevices = [...(targets.get(contact.uid) ?? [])].sort();
    const own = [...(targets.get(this.me.uid) ?? [])].sort();
    const changes: Change[] = [];
    if (peerDevices.join() !== [...contact.devices].sort().join()) {
      contact.devices = peerDevices;
      changes.push([`contact/${contact.uid}`, contact]);
    }
    if (own.join() !== [...this.ownDevices].sort().join()) {
      this.ownDevices = new Set(own);
      changes.push(['own-devices', own]);
    }
    if (changes.length) await this.store.write(changes);
  }

  private async post(peer: string, m: ChatMessage, payload: Payload): Promise<void> {
    const contact = this.contacts.get(peer);
    if (!contact) throw new Error('Add this person as a contact first.');
    this.inFlight.add(m.id);
    m.state = 'sending';
    delete m.error;
    // Show it at once; the network catches up.
    await this.store.write(this.record(peer, contact, m, false));
    this.emit('thread');
    this.emit('contacts');
    try {
      await this.deliver(peer, payload);
      if (m.state === 'sending') m.state = 'sent';
    } catch (e) {
      m.state = 'failed';
      m.error = explain(e);
    } finally {
      this.inFlight.delete(m.id);
    }
    await this.enqueue(async () => {
      // A delivery receipt may have overtaken the server's own confirmation.
      const key = msgKey(peer, m.ts, m.id);
      const stored = await this.store.get<ChatMessage>(key);
      if (stored?.state === 'delivered' && m.state === 'sent') m.state = 'delivered';
      await this.store.put(key, m);
    });
    this.show(peer, m);
    this.emit('thread');
  }

  sendText(peer: string, body: string): Promise<void> {
    const trimmed = body.trim().slice(0, MAX_BODY);
    if (!trimmed) return Promise.resolve();
    const m: ChatMessage = { id: randomId(), ts: this.stamp(), out: true, kind: 'text', body: trimmed };
    return this.post(peer, m, { t: 'text', id: m.id, ts: m.ts, peer, body: trimmed });
  }

  /** Send a file that is already uploaded: the message carries its id and key. */
  sendFile(peer: string, file: ChatFile, caption = ''): Promise<void> {
    const m: ChatMessage = { id: randomId(), ts: this.stamp(), out: true, kind: 'file', body: caption.trim().slice(0, MAX_BODY), file };
    return this.post(peer, m, { t: 'file', id: m.id, ts: m.ts, peer, body: m.body, file });
  }

  /** Try a failed message again, under the same id so it cannot arrive twice. */
  retry(peer: string, id: string): Promise<void> {
    const m = this.thread.find((x) => x.id === id);
    if (!m || !m.out || m.state !== 'failed') return Promise.resolve();
    const payload: Payload =
      m.kind === 'file' && m.file
        ? { t: 'file', id: m.id, ts: m.ts, peer, body: m.body, file: m.file }
        : { t: 'text', id: m.id, ts: m.ts, peer, body: m.body };
    return this.post(peer, m, payload);
  }

  /** Resolves once everything queued so far has been processed. For tests. */
  idle(): Promise<void> {
    return this.work.then(() => {});
  }
}
