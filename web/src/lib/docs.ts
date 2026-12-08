import type * as Y from 'yjs';
import type { DocInfo, DocKind, DocLink, DocsClient, OpenDoc, Peer } from '../client/docs';
import { ApiError } from '../client/errors';
import type { Wire } from '../client/wire';
import { api } from './api';
import { type Bytes, b64, fromUtf8, unb64, utf8 } from './bytes';
import { open, seal } from './crypto/primitives';
import type { Live } from './live';
import { type Rooms, newId } from './rooms';
import type { Unlocked } from './session';

const aad = (...parts: string[]): Bytes => utf8(['airlock/v1', ...parts].join('\n'));
const FLUSH_MS = 60;
const COMPACT_AFTER = 150;
const REMOTE = Symbol('remote');

export class Docs implements DocsClient {
  onChange: (room: string) => void = () => {};
  private wire = new Map<string, Wire<'Doc'>>();
  private live_ = new Map<string, LiveDoc>();

  constructor(
    readonly u: Unlocked,
    readonly live: Live,
    readonly rooms: Rooms,
  ) {
    live.on((f) => {
      if (f.t === 'doc') {
        this.wire.set(f.doc.id, f.doc);
        this.live_.get(f.doc.id)?.changed();
        this.onChange(f.doc.room);
      } else if (f.t === 'update') {
        this.live_.get(f.doc)?.receive([f.update]);
      } else if (f.t === 'signal' && f.doc) {
        this.live_.get(f.doc)?.onSignal(f.from, f.device, f.ct);
      } else if (f.t === 'ready') {
        for (const d of this.live_.values()) void d.sync();
      }
    });
  }

  roomChanged(): void {
    for (const d of this.live_.values()) d.changed();
  }

  linkChanged(): void {
    for (const d of this.live_.values()) d.linkChanged();
  }

  stop(): void {
    for (const d of [...this.live_.values()]) d.close();
  }

  private describe(d: Wire<'Doc'>): DocInfo {
    let name = 'Untitled';
    const key = this.rooms.keyFor(d.room, d.meta_epoch);
    if (key) {
      try {
        name = (JSON.parse(fromUtf8(open(key, unb64(d.meta), aad('doc-meta', d.id)))) as { name: string }).name;
      } catch {
        name = 'Untitled';
      }
    }
    return { id: d.id, room: d.room, kind: d.kind, name, creator: d.creator, created: d.created, updated: d.updated, live: d.live, frozen: d.frozen, deleted: d.deleted };
  }

  list(room: string): DocInfo[] {
    return [...this.wire.values()].filter((d) => d.room === room).map((d) => this.describe(d)).sort((a, b) => b.updated - a.updated);
  }

  get(id: string): DocInfo | undefined {
    const d = this.wire.get(id);
    return d && this.describe(d);
  }

  raw(id: string): Wire<'Doc'> | undefined {
    return this.wire.get(id);
  }

  remember(d: Wire<'Doc'>): void {
    this.wire.set(d.id, d);
  }

  async load(room: string): Promise<void> {
    const { docs } = await api<Wire<'DocList'>>('GET', `/rooms/${room}/docs`);
    for (const [id, d] of this.wire) if (d.room === room) this.wire.delete(id);
    for (const d of docs) this.wire.set(d.id, d);
    this.onChange(room);
  }

  private meta(key: Bytes, id: string, name: string): string {
    return b64(seal(key, utf8(JSON.stringify({ name: name.trim() || 'Untitled' })), aad('doc-meta', id)));
  }

  async create(room: string, kind: DocKind, name: string, start?: (doc: Y.Doc) => void): Promise<DocInfo> {
    const Yjs = await import('yjs');
    const id = newId();
    const ydoc = new Yjs.Doc();
    start?.(ydoc);
    const state = Yjs.encodeStateAsUpdate(ydoc);
    const doc = await this.rooms.withKey(room, (key, epoch) =>
      api<Wire<'Doc'>>('POST', `/rooms/${room}/docs`, {
        id,
        kind,
        epoch,
        meta: this.meta(key, id, name),
        ct: b64(seal(key, state, aad('doc', id))),
      } satisfies Wire<'DocCreateReq'>),
    );
    this.wire.set(doc.id, doc);
    this.onChange(room);
    return this.describe(doc);
  }

  private async act(room: string, id: string, req: Wire<'DocUpdateReq'>): Promise<void> {
    const doc = await api<Wire<'Doc'>>('POST', `/rooms/${room}/docs/${id}`, req);
    this.wire.set(id, doc);
    this.live_.get(id)?.changed();
    this.onChange(room);
  }

  rename(room: string, id: string, name: string): Promise<void> {
    return this.rooms.withKey(room, (key, epoch) => this.act(room, id, { action: 'rename', epoch, meta: this.meta(key, id, name) }));
  }

  async finish(room: string, id: string): Promise<void> {
    await this.live_.get(id)?.flush();
    await this.act(room, id, { action: 'close' });
  }

  remove(room: string, id: string): Promise<void> {
    return this.act(room, id, { action: 'delete' });
  }

  restore(room: string, id: string): Promise<void> {
    return this.act(room, id, { action: 'restore' });
  }

  async open(room: string, id: string): Promise<OpenDoc> {
    const existing = this.live_.get(id);
    if (existing) {
      existing.users += 1;
      return existing;
    }
    const Yjs = await import('yjs');
    const again = this.live_.get(id);
    if (again) {
      again.users += 1;
      return again;
    }
    const doc = new LiveDoc(this, Yjs, room, id, () => this.live_.delete(id));
    this.live_.set(id, doc);
    await doc.sync();
    return doc;
  }
}

class LiveDoc implements OpenDoc {
  readonly ydoc: Y.Doc;
  readonly peers = new Map<string, Peer>();
  link: DocLink = 'loading';
  users = 1;

  private watchers = new Set<() => void>();
  private pending: Bytes[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sweep: ReturnType<typeof setInterval>;
  private flushing: Promise<void> | null = null;
  private syncing: Promise<void> | null = null;
  private applied = 0;
  private early = new Map<number, Wire<'DocUpdate'>>();
  private presence: Record<string, unknown> = {};
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    private docs: Docs,
    private Yjs: typeof Y,
    readonly room: string,
    readonly id: string,
    private onClose: () => void,
  ) {
    this.ydoc = new Yjs.Doc();
    this.ydoc.on('update', (update: Bytes, origin: unknown) => {
      if (origin === REMOTE || this.closed) return;
      this.pending.push(update);
      this.notify();
      this.schedule(FLUSH_MS);
    });
    this.sweep = setInterval(() => {
      const cutoff = Date.now() - 15_000;
      for (const [k, p] of this.peers) if (p.seen < cutoff) this.peers.delete(k);
      if (Object.keys(this.presence).length) this.beat();
      this.notify();
    }, 5000);
  }

  get kind(): DocKind {
    return this.docs.raw(this.id)?.kind ?? 'doc';
  }

  get editable(): boolean {
    const d = this.docs.raw(this.id);
    const room = this.docs.rooms.get(this.room);
    if (!d || !room || d.frozen || d.deleted || this.link === 'closed' || this.link === 'loading' || room.me.state !== 'joined') return false;
    const order = { member: 0, moderator: 1, owner: 2 };
    return room.readable && order[room.me.role] >= order[room.editRole];
  }

  get saved(): boolean {
    return !this.pending.length && !this.flushing;
  }

  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => void this.watchers.delete(fn);
  }

  private notify(): void {
    for (const fn of this.watchers) fn();
  }

  changed(): void {
    const room = this.docs.rooms.get(this.room);
    if (this.docs.rooms.loaded && (!room || room.me.state !== 'joined')) this.end();
    this.notify();
  }

  linkChanged(): void {
    if (this.link === 'live' && this.docs.live.link !== 'online') {
      this.link = 'offline';
      this.peers.clear();
      this.notify();
    }
  }

  private end(): void {
    this.link = 'closed';
    this.pending = [];
    this.peers.clear();
  }

  sync(): Promise<void> {
    this.syncing ??= this.pull().finally(() => (this.syncing = null));
    return this.syncing;
  }

  private async pull(): Promise<void> {
    if (this.closed || this.link === 'closed') return;
    this.docs.live.send({ t: 'watch', room: this.room, doc: this.id, on: true });
    let state: Wire<'DocState'>;
    try {
      state = await api<Wire<'DocState'>>('GET', `/rooms/${this.room}/docs/${this.id}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) this.end();
      else this.link = 'offline';
      this.notify();
      return;
    }
    this.docs.remember(state.doc);
    const epochs = [state.snapshot?.epoch ?? 0, ...state.updates.map((u) => u.epoch)];
    if (epochs.some((e) => e && !this.docs.rooms.keyFor(this.room, e))) await this.docs.rooms.refreshRoom(this.room);
    if (state.snapshot && (state.snapshot.seq > this.applied || this.link === 'loading')) {
      this.apply(state.snapshot.epoch, state.snapshot.ct);
      this.applied = Math.max(this.applied, state.snapshot.seq);
    }
    this.receive(state.updates);
    this.link = this.docs.live.link === 'online' ? 'live' : 'offline';
    this.notify();
    if (this.pending.length) this.schedule(0);
    if (Object.keys(this.presence).length) this.beat();
  }

  private apply(epoch: number, ct: string): void {
    const key = this.docs.rooms.keyFor(this.room, epoch);
    if (!key) return;
    try {
      this.Yjs.applyUpdate(this.ydoc, open(key, unb64(ct), aad('doc', this.id)), REMOTE);
    } catch {
      return;
    }
  }

  receive(updates: Wire<'DocUpdate'>[]): void {
    for (const u of updates) if (u.seq > this.applied) this.early.set(u.seq, u);
    for (let next = this.early.get(this.applied + 1); next; next = this.early.get(this.applied + 1)) {
      this.apply(next.epoch, next.ct);
      this.applied = next.seq;
      this.early.delete(next.seq);
    }
    if (this.early.size && !this.syncing) setTimeout(() => this.early.size && void this.sync(), 300);
  }

  private schedule(ms: number): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => {});
    }, ms);
  }

  flush(): Promise<void> {
    this.flushing ??= this.push().finally(() => {
      this.flushing = null;
      this.notify();
      if (this.pending.length && this.link !== 'closed') this.schedule(this.link === 'live' ? FLUSH_MS : 3000);
    });
    return this.flushing;
  }

  private async push(): Promise<void> {
    while (this.pending.length) {
      const count = this.pending.length;
      const update = count === 1 ? this.pending[0] : this.Yjs.mergeUpdates(this.pending.slice(0, count));
      try {
        const { seq } = await this.docs.rooms.withKey(this.room, async (key, epoch) => {
          const ct = b64(seal(key, update, aad('doc', this.id)));
          const res = await api<Wire<'Appended'>>('POST', `/rooms/${this.room}/docs/${this.id}/updates`, { epoch, ct } satisfies Wire<'DocAppendReq'>);
          this.receive([{ seq: res.seq, epoch, ct, from: this.docs.u.me.uid, ts: Date.now() }]);
          return res;
        });
        this.pending.splice(0, count);
        const base = this.docs.raw(this.id)?.base ?? 0;
        if (seq - base > COMPACT_AFTER && this.applied >= seq) await this.compact();
      } catch (e) {
        if (e instanceof ApiError && (e.code === 'frozen' || e.status === 403 || e.status === 404)) {
          this.pending = [];
          if (e.status === 404) this.end();
          return;
        }
        throw e;
      }
    }
  }

  private async compact(): Promise<void> {
    const seq = this.applied;
    const state = this.Yjs.encodeStateAsUpdate(this.ydoc);
    try {
      await this.docs.rooms.withKey(this.room, (key, epoch) =>
        api('POST', `/rooms/${this.room}/docs/${this.id}/snapshot`, { seq, epoch, ct: b64(seal(key, state, aad('doc', this.id))) } satisfies Wire<'DocSnapshot'>),
      );
      const d = this.docs.raw(this.id);
      if (d) this.docs.remember({ ...d, base: seq });
    } catch {
      return;
    }
  }

  signal(data: Record<string, unknown>): void {
    this.presence = { ...this.presence, ...data };
    this.presenceTimer ??= setTimeout(() => {
      this.presenceTimer = null;
      this.beat();
    }, 50);
  }

  private beat(): void {
    const epoch = this.docs.rooms.epochOf(this.room);
    const key = this.docs.rooms.keyFor(this.room, epoch);
    if (!key || this.closed) return;
    const ct = b64(seal(key, utf8(JSON.stringify(this.presence)), aad('doc-signal', this.id, this.docs.u.me.uid)));
    this.docs.live.send({ t: 'signal', room: this.room, doc: this.id, ct: `${epoch}.${ct}` });
  }

  onSignal(uid: string, device: string, raw: string): void {
    const [epoch, ct] = raw.split('.');
    const key = this.docs.rooms.keyFor(this.room, Number(epoch));
    if (!key) return;
    try {
      const data = JSON.parse(fromUtf8(open(key, unb64(ct), aad('doc-signal', this.id, uid)))) as Record<string, unknown>;
      const fresh = !this.peers.has(device);
      if (data.gone) this.peers.delete(device);
      else this.peers.set(device, { uid, device, data, seen: Date.now() });
      if (fresh && !data.gone && Object.keys(this.presence).length) this.beat();
      this.notify();
    } catch {
      return;
    }
  }

  close(): void {
    this.users -= 1;
    if (this.users > 0 || this.closed) return;
    const finish = () => {
      this.closed = true;
      if (Object.keys(this.presence).length) {
        const epoch = this.docs.rooms.epochOf(this.room);
        const key = this.docs.rooms.keyFor(this.room, epoch);
        if (key) {
          const ct = b64(seal(key, utf8('{"gone":true}'), aad('doc-signal', this.id, this.docs.u.me.uid)));
          this.docs.live.send({ t: 'signal', room: this.room, doc: this.id, ct: `${epoch}.${ct}` });
        }
      }
      this.docs.live.send({ t: 'watch', room: this.room, doc: this.id, on: false });
      clearInterval(this.sweep);
      this.ydoc.destroy();
      this.onClose();
    };
    if (this.pending.length) void this.flush().catch(() => {}).then(() => (this.users > 0 ? undefined : finish()));
    else finish();
  }
}
