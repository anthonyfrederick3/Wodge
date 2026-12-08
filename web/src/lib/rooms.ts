import { ApiError, explain } from '../client/errors';
import type {
  Draft,
  FoundRoom,
  LinkState,
  MemberAction,
  Message,
  NewRoom,
  Person,
  Role,
  Room,
  RoomChange,
  RoomMember,
  RoomsClient,
  SearchHit,
  SearchQuery,
  Timeline,
} from '../client/rooms';
import type { Wire } from '../client/wire';
import { api } from './api';
import { type Bytes, b64, concat, equal, fromUtf8, hex, random, randomId, unb64, utf8 } from './bytes';
import { safetyNumber } from './crypto/keys';
import { derive, dh, dhKeyPair, digest, open, seal, sign, verify } from './crypto/primitives';
import { pad, unpad } from './crypto/ratchet';
import type { Live } from './live';
import { IdentityChanged, type Ratchets, type Recipients, type Targets } from './ratchets';
import type { Records } from './records';
import { rank } from './search';
import type { Unlocked } from './session';

type Item = Wire<'Item'>;

interface MessageKey {
  room: string;
  mid: string;
  mk: string;
  h: string;
}

type Content =
  | { t: 'text'; body: string; file?: Message['file']; thread?: string }
  | { t: 'edit'; mid: string; body: string }
  | { t: 'react'; mid: string; emoji: string; on: boolean };

interface Outgoing {
  room: string;
  mid: string;
  ts: number;
  content: Content;
}

interface Log {
  items: Map<string, Item>;
  contents: Map<string, Content | Error>;
  view: Message[] | null;
  more: boolean;
  loaded: boolean;
  loading: Promise<void> | null;
}

interface Meta {
  name: string;
  topic: string;
  image: string | null;
}

export interface Settings {
  typing: boolean;
  receipts: boolean;
}

const PAGE = 100;
const MAX_BODY = 16_000;
const LEVEL: Record<Role, number> = { member: 0, moderator: 50, owner: 100 };
const roleOf = (level: number): Role => (level >= 100 ? 'owner' : level >= 50 ? 'moderator' : 'member');
const label = (...parts: (string | number)[]): Bytes => utf8(['airlock/v1', ...parts].join('\n'));

export const newId = (): string => hex(random(16));

export class Rooms implements RoomsClient {
  people = new Map<string, Person>();
  synced = false;
  loaded = false;
  onRooms: () => void = () => {};
  onTimeline: (room: string) => void = () => {};
  onTyping: (room: string) => void = () => {};

  private views = new Map<string, Wire<'RoomView'>>();
  private cards = new Map<string, Wire<'UserCard'>>();
  private devices = new Map<string, string[]>();
  private keys = new Map<string, Map<number, Bytes>>();
  private rooms = new Map<string, Room>();
  private logs = new Map<string, Log>();
  private outgoing = new Map<string, Message & { room: string; content: Content }>();
  private writers = new Map<string, Map<string, number>>();
  private lastTyping = 0;
  private healed = new Map<string, number>();
  private refreshing = new Map<string, Promise<void>>();
  private again = new Set<string>();
  private upkeep = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private u: Unlocked,
    private live: Live,
    private ratchets: Ratchets,
    private records: Records,
  ) {
    live.on((f) => {
      switch (f.t) {
        case 'ready':
          this.synced = false;
          void this.ratchets.replenish(f.prekeys);
          void this.refresh().catch(() => {});
          break;
        case 'batch':
          void this.receive(f.items);
          break;
        case 'msg':
          void this.receive([{ env: f.env, item: f.item }]);
          break;
        case 'synced':
          void this.ratchets.enqueue(async () => {
            this.synced = true;
            this.onRooms();
          });
          break;
        case 'room':
          void this.refreshRoom(f.room);
          break;
        case 'item':
          this.accept(f.room, f.item);
          break;
        case 'read':
          this.onRead(f.room, f.uid, f.id);
          break;
        case 'signal':
          if (f.doc === null) this.onSignal(f.room, f.from, f.ct);
          break;
        case 'devices':
          void this.refresh().catch(() => {});
          break;
      }
    });
  }

  get link(): LinkState {
    return this.live.link;
  }

  private get uid(): string {
    return this.u.me.uid;
  }

  get settings(): Settings {
    return { typing: true, receipts: true, ...this.records.get<Partial<Settings>>('settings') };
  }

  takeOver(): Promise<void> {
    return this.live.takeOver();
  }

  stop(): void {
    for (const t of this.upkeep.values()) clearTimeout(t);
    this.upkeep.clear();
  }

  private log(room: string): Log {
    let log = this.logs.get(room);
    if (!log) {
      log = { items: new Map(), contents: new Map(), view: null, more: true, loaded: false, loading: null };
      this.logs.set(room, log);
    }
    return log;
  }

  async refresh(): Promise<void> {
    const list = await api<Wire<'RoomList'>>('GET', '/rooms');
    await this.learn(list);
    const present = new Set(list.rooms.map((r) => r.room.id));
    for (const id of this.views.keys()) if (!present.has(id)) this.forget(id);
    for (const v of list.rooms) this.adopt(v);
    if (!this.loaded) {
      this.loaded = true;
      this.restoreOutbox();
    }
    this.onRooms();
    for (const [id, log] of this.logs) if (log.loaded) void this.catchUp(id);
  }

  refreshRoom(id: string): Promise<void> {
    const running = this.refreshing.get(id);
    if (running) {
      this.again.add(id);
      return running;
    }
    const run = (async () => {
      do {
        this.again.delete(id);
        try {
          const list = await api<Wire<'RoomList'>>('GET', `/rooms/${id}`);
          await this.learn(list);
          this.adopt(list.rooms[0]);
          if (this.logs.get(id)?.loaded) void this.catchUp(id);
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) this.forget(id);
          else throw e;
        }
      } while (this.again.has(id));
      this.onRooms();
    })().finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, run);
    return run;
  }

  private async learn(list: Wire<'RoomList'>): Promise<void> {
    for (const card of Object.values(list.users)) {
      this.cards.set(card.id, card);
      await this.ratchets.observe(card.id, card);
      this.meet(card);
    }
    for (const [uid, dids] of Object.entries(list.devices)) this.devices.set(uid, dids);
  }

  private meet(card: Wire<'UserCard'>): Person {
    const person: Person = {
      uid: card.id,
      username: card.username,
      displayName: card.display_name,
      accountPub: card.account_pub,
      service: card.service,
      disabled: card.disabled,
      trust: this.ratchets.trust(card.id),
    };
    this.people.set(card.id, person);
    return person;
  }

  private forget(id: string): void {
    this.views.delete(id);
    this.rooms.delete(id);
    this.logs.delete(id);
    this.keys.delete(id);
    this.onTimeline(id);
  }

  private adopt(view: Wire<'RoomView'>): void {
    const id = view.room.id;
    this.views.set(id, view);
    this.unlock(view);
    this.rooms.set(id, this.describe(view));
    const last = view.last ? Number(view.last.slice(0, 13)) : view.room.created;
    const log = this.logs.get(id);
    if (log) log.view = null;
    this.rooms.get(id)!.activity = last;
    this.tend(view);
    this.onTimeline(id);
  }

  private describe(view: Wire<'RoomView'>): Room {
    const r = view.room;
    const members: RoomMember[] = view.members.map((m) => ({ uid: m.uid, role: roleOf(m.level), state: m.state, since: m.since, by: m.by }));
    const me = members.find((m) => m.uid === this.uid)!;
    const meta = this.readMeta(view);
    let name = meta?.name || r.label || 'Encrypted room';
    if (r.kind === 'dm') {
      const other = members.find((m) => m.uid !== this.uid);
      name = (other && this.people.get(other.uid)?.displayName) || 'Direct message';
    }
    return {
      id: r.id,
      kind: r.kind,
      name,
      topic: meta?.topic ?? '',
      image: meta?.image ?? null,
      label: r.label,
      visibility: r.visibility,
      invite: r.invite,
      parent: r.parent,
      boards: r.boards,
      editRole: roleOf(r.edit_level),
      recorded: r.recorded,
      creator: r.creator,
      created: r.created,
      me,
      members,
      readable: this.keys.get(r.id)?.has(r.epoch) ?? false,
      unread: me.state === 'joined' || r.kind === 'dm' ? view.unread : 0,
      marker: view.marker,
      readBy: view.read,
      activity: r.created,
    };
  }

  private readMeta(view: Wire<'RoomView'>): Meta | null {
    const key = this.keys.get(view.room.id)?.get(view.room.meta_epoch);
    if (!key || !view.room.meta) return null;
    try {
      return JSON.parse(fromUtf8(open(key, unb64(view.room.meta), label('room-meta', view.room.id)))) as Meta;
    } catch {
      return null;
    }
  }

  private sealMeta(room: string, key: Bytes, meta: Meta): string {
    return b64(seal(key, utf8(JSON.stringify(meta)), label('room-meta', room)));
  }

  private grantMessage(room: string, epoch: number, uid: string, eph: Bytes, box: Bytes): Bytes {
    return concat(label('room-grant', room, epoch, uid, ''), eph, box);
  }

  private grant(room: string, epoch: number, uid: string, key: Bytes): string {
    const card = this.cards.get(uid);
    const accountPub = this.ratchets.requireTrusted(uid);
    const boxPub = uid === this.uid ? b64(this.u.keys.box.pub) : card?.account_pub === accountPub ? card.box_pub : null;
    if (!boxPub) throw new IdentityChanged(uid);
    const eph = dhKeyPair();
    const box = seal(derive(dh(eph.priv, unb64(boxPub)), 'airlock/v1/room-grant'), key, label('room-grant', room, epoch, uid));
    const sig = sign(this.u.keys.accountSign.priv, this.grantMessage(room, epoch, uid, eph.pub, box));
    return b64(concat(eph.pub, sig, box));
  }

  private openGrant(room: string, g: Wire<'RoomKey'>): Bytes {
    const raw = unb64(g.sealed);
    const eph = raw.subarray(0, 32);
    const sig = raw.subarray(32, 96);
    const box = raw.subarray(96);
    const from = this.ratchets.pinned(g.from);
    if (!from || !verify(unb64(from), this.grantMessage(room, g.epoch, this.uid, eph, box), sig)) {
      throw new Error('The room key was not signed by a known person.');
    }
    return open(derive(dh(this.u.keys.box.priv, eph), 'airlock/v1/room-grant'), box, label('room-grant', room, g.epoch, this.uid));
  }

  private unlock(view: Wire<'RoomView'>): void {
    const id = view.room.id;
    const known = this.keys.get(id) ?? new Map<number, Bytes>();
    this.keys.set(id, known);
    if (view.key && !known.has(view.key.epoch)) {
      try {
        known.set(view.key.epoch, this.openGrant(id, view.key));
      } catch {
        return;
      }
    }
    for (let epoch = view.room.epoch; epoch > 1; epoch--) {
      const key = known.get(epoch);
      if (!key || known.has(epoch - 1)) continue;
      try {
        known.set(epoch - 1, open(key, unb64(view.chain[epoch - 2]), label('room-chain', id, epoch)));
      } catch {
        return;
      }
    }
  }

  private tend(view: Wire<'RoomView'>): void {
    const id = view.room.id;
    const mine = view.members.find((m) => m.uid === this.uid);
    if (mine?.state !== 'joined' || this.upkeep.has(id)) return;
    if (!this.keys.get(id)?.has(view.room.epoch)) return;
    if (!view.room.stale && !view.keyless.length) return;
    const timer = setTimeout(
      () => {
        this.upkeep.delete(id);
        void this.maintain(id).catch(() => {});
      },
      150 + Math.random() * 900,
    );
    this.upkeep.set(id, timer);
  }

  private async maintain(id: string): Promise<void> {
    const view = this.views.get(id);
    if (!view) return;
    if (view.room.stale) return this.rotate(id);
    const key = this.keys.get(id)?.get(view.room.epoch);
    if (!key || !view.keyless.length) return;
    const grants: Record<string, string> = {};
    for (const uid of view.keyless) {
      try {
        grants[uid] = this.grant(id, view.room.epoch, uid, key);
      } catch {
        continue;
      }
    }
    if (Object.keys(grants).length) await api('POST', `/rooms/${id}/keys`, { epoch: view.room.epoch, grants } satisfies Wire<'RoomKeysReq'>);
  }

  private async rotate(id: string): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const view = this.views.get(id);
      if (!view?.room.stale) return;
      const old = this.keys.get(id)?.get(view.room.epoch);
      if (!old) throw new Error('Waiting for another member to share this room’s key.');
      const key = random(32);
      const epoch = view.room.epoch + 1;
      const grants: Record<string, string> = {};
      for (const m of view.members) {
        if (m.state === 'banned' || this.cards.get(m.uid)?.disabled) continue;
        grants[m.uid] = this.grant(id, epoch, m.uid, key);
      }
      const meta = this.readMeta(view);
      try {
        await api('POST', `/rooms/${id}/keys`, {
          epoch,
          grants,
          prev: b64(seal(key, old, label('room-chain', id, epoch))),
          meta: meta ? this.sealMeta(id, key, meta) : undefined,
        } satisfies Wire<'RoomKeysReq'>);
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 409) throw e;
      }
      await this.refreshRoom(id);
    }
  }

  async withKey<T>(id: string, fn: (key: Bytes, epoch: number) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const view = this.views.get(id);
      if (!view) throw new ApiError(404, 'not_found', 'That room no longer exists.');
      if (view.room.stale) await this.rotate(id);
      const epoch = this.views.get(id)!.room.epoch;
      const key = this.keys.get(id)?.get(epoch);
      if (!key) throw new Error('Waiting for another member to share this room’s key.');
      try {
        return await fn(key, epoch);
      } catch (e) {
        if (attempt > 3 || !(e instanceof ApiError) || !['rekey_needed', 'epoch_taken'].includes(e.code)) throw e;
        await this.refreshRoom(id);
      }
    }
  }

  epochOf(id: string): number {
    return this.views.get(id)?.room.epoch ?? 0;
  }

  keyFor(id: string, epoch: number): Bytes | undefined {
    return this.keys.get(id)?.get(epoch);
  }

  list(): Room[] {
    return [...this.rooms.values()].sort((a, b) => b.activity - a.activity);
  }

  get(id: string): Room | undefined {
    return this.rooms.get(id);
  }

  unreadTotal(): number {
    let n = 0;
    for (const r of this.rooms.values()) n += r.unread + (r.me.state === 'invited' && r.kind !== 'dm' ? 1 : 0);
    return n;
  }

  async find(username: string): Promise<Person> {
    const name = username.trim().toLowerCase().replace(/^@/, '');
    if (name === this.u.me.username) throw new Error('That is your own username.');
    let user: Wire<'PublicUser'>;
    try {
      user = await api('POST', '/users/lookup', { username: name } satisfies Wire<'LookupReq'>);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new Error(`Nobody here is called “${name}”. Usernames must match exactly.`);
      throw e;
    }
    const card = this.cards.get(user.id) ?? { ...user, service: false, disabled: false };
    this.cards.set(user.id, { ...card, ...user });
    await this.ratchets.observe(user.id, user);
    return this.meet(this.cards.get(user.id)!);
  }

  async create(room: NewRoom): Promise<string> {
    const id = newId();
    const key = random(32);
    const grants: Record<string, string> = {};
    for (const uid of new Set([this.uid, ...(room.people ?? [])])) grants[uid] = this.grant(id, 1, uid, key);
    const name = room.name.trim();
    await api<Wire<'RoomCreated'>>('POST', '/rooms', {
      id,
      kind: room.kind,
      visibility: room.visibility,
      invite: room.invite ?? 'members',
      label: room.visibility === 'private' ? undefined : name,
      parent: room.parent,
      meta: this.sealMeta(id, key, { name, topic: room.topic?.trim() ?? '', image: null }),
      boards: room.boards ?? true,
      grants,
    } satisfies Wire<'RoomCreateReq'>);
    await this.refreshRoom(id);
    return id;
  }

  async direct(uid: string): Promise<string> {
    const found = [...this.rooms.values()].find((r) => r.kind === 'dm' && r.members.some((m) => m.uid === uid));
    if (found) {
      if (found.me.state === 'invited') await this.join(found.id);
      return found.id;
    }
    const id = newId();
    const key = random(32);
    const res = await api<Wire<'RoomCreated'>>('POST', '/rooms', {
      id,
      kind: 'dm',
      visibility: 'private',
      invite: 'moderators',
      meta: this.sealMeta(id, key, { name: '', topic: '', image: null }),
      boards: true,
      grants: { [this.uid]: this.grant(id, 1, this.uid, key), [uid]: this.grant(id, 1, uid, key) },
    } satisfies Wire<'RoomCreateReq'>);
    await this.refreshRoom(res.id);
    if (this.rooms.get(res.id)?.me.state === 'invited') await this.join(res.id);
    return res.id;
  }

  async update(id: string, change: RoomChange): Promise<void> {
    const { name, topic, image, editRole, parent, ...rest } = change;
    const req: Wire<'RoomUpdateReq'> = { ...rest };
    if (parent !== undefined) req.parent = parent ?? '';
    if (editRole) req.edit_level = LEVEL[editRole];
    const room = this.rooms.get(id);
    if (!room) return;
    const renamed = name !== undefined || topic !== undefined || image !== undefined;
    const visibility = change.visibility ?? room.visibility;
    if (visibility !== 'private' && (change.visibility || (name !== undefined && room.me.role === 'owner'))) {
      req.label = change.label ?? name?.trim() ?? room.name;
      req.visibility = visibility;
    }
    if (renamed) {
      await this.withKey(id, (key) => {
        const meta: Meta = {
          name: name?.trim() ?? room.name,
          topic: topic?.trim() ?? room.topic,
          image: image === undefined ? room.image : image,
        };
        return api('POST', `/rooms/${id}`, { ...req, meta: this.sealMeta(id, key, meta) } satisfies Wire<'RoomUpdateReq'>);
      });
    } else {
      await api('POST', `/rooms/${id}`, req);
    }
    await this.refreshRoom(id);
  }

  async invite(id: string, uid: string): Promise<void> {
    await this.withKey(id, (key, epoch) => api('POST', `/rooms/${id}/invite`, { uid, grant: this.grant(id, epoch, uid, key) } satisfies Wire<'RoomInviteReq'>));
    await this.refreshRoom(id);
  }

  async join(id: string): Promise<void> {
    await api('POST', `/rooms/${id}/join`, {});
    await this.refreshRoom(id);
  }

  async leave(id: string): Promise<void> {
    await api('POST', `/rooms/${id}/leave`, {});
    this.forget(id);
    this.onRooms();
  }

  async destroy(id: string): Promise<void> {
    await api('DELETE', `/rooms/${id}`);
    this.forget(id);
    this.onRooms();
  }

  async setMember(id: string, uid: string, action: MemberAction): Promise<void> {
    const req: Wire<'RoomMemberReq'> =
      action === 'member' || action === 'moderator' || action === 'owner'
        ? { uid, action: action === 'owner' ? 'transfer' : 'level', level: LEVEL[action] }
        : { uid, action };
    await api('POST', `/rooms/${id}/members`, req);
    await this.refreshRoom(id);
  }

  async directory(): Promise<FoundRoom[]> {
    return (await api<Wire<'Directory'>>('GET', '/rooms/directory')).rooms;
  }

  private async receive(deliveries: Wire<'Delivery'>[]): Promise<void> {
    await this.ratchets.enqueue(async () => {
      const done: string[] = [];
      const broken: Wire<'Envelope'>[] = [];
      const touched = new Set<string>();
      for (const { env, item } of deliveries) {
        try {
          if (!this.ratchets.pinned(env.from_user)) {
            await this.ratchets.observe(env.from_user, await api<Wire<'UserWithDevices'>>('GET', `/users/${env.from_user}`));
          }
          await this.ratchets.open<MessageKey>(env, (k) => {
            if (k.room !== env.room) throw new Error('The message names another room.');
            return [[`mk/${env.room}/${env.id}`, { ...k, from: env.from_user }]];
          });
          if (item) this.log(env.room).items.set(item.id, item);
        } catch (e) {
          if (item) {
            const log = this.log(env.room);
            log.items.set(item.id, item);
            log.contents.set(item.id, e instanceof Error ? e : new Error(String(e)));
          }
          if (e instanceof IdentityChanged) continue;
          broken.push(env);
        }
        touched.add(env.room);
        done.push(env.id);
      }
      await this.saveKeys();
      this.live.send({ t: 'ack', ids: done });
      for (const { env, item } of deliveries) if (item) this.accept(env.room, item, true);
      for (const id of touched) if (!this.views.has(id)) void this.refreshRoom(id).catch(() => {});
      for (const env of broken) await this.heal(env);
    }).catch(() => {});
  }

  private async heal(env: Wire<'Envelope'>): Promise<void> {
    await this.ratchets.forget(env.from_user, env.from_device);
    if (Date.now() - (this.healed.get(env.from_device) ?? 0) < 60_000) return;
    this.healed.set(env.from_device, Date.now());
    void this.deliver(env.room, randomId(), { t: 'react', mid: '', emoji: '', on: false }).catch(() => {});
  }

  private historyAad(room: string, mid: string): Bytes {
    return label('history', this.uid, room, mid);
  }

  private async saveKeys(): Promise<void> {
    const rows = await this.u.store.list<MessageKey & { from: string }>('mk/');
    const byRoom = new Map<string, [string, string, MessageKey & { from: string }][]>();
    for (const [path, k] of rows) {
      const [, room, id] = path.split('/');
      byRoom.set(room, [...(byRoom.get(room) ?? []), [path, id, k]]);
    }
    for (const [room, list] of byRoom) {
      const keys = Object.fromEntries(list.map(([, id, k]) => [id, this.wrapKey(k)]));
      for (const [, id, k] of list) this.opened.set(id, k);
      try {
        await api('POST', `/rooms/${room}/messages/keys`, { keys } satisfies Wire<'SaveKeysReq'>);
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 404) throw e;
      }
      await this.u.store.write(list.map(([path]) => [path, null]));
    }
  }

  private wrapKey(k: MessageKey & { from: string }): string {
    return b64(seal(this.u.keys.historyKey, utf8(JSON.stringify(k)), this.historyAad(k.room, k.mid)));
  }

  private opened = new Map<string, MessageKey & { from: string }>();

  private bodyAad(room: string, mid: string, from: string): Bytes {
    return label('room-body', room, mid, from);
  }

  private read(room: string, item: Item, wrapped?: string): Content | Error {
    try {
      let k = this.opened.get(item.id);
      if (!k && wrapped) k = JSON.parse(fromUtf8(open(this.u.keys.historyKey, unb64(wrapped), this.historyAad(room, item.mid!)))) as MessageKey & { from: string };
      if (!k) return new Error('This browser has no key for this message.');
      const body = unb64(item.body!);
      if (k.from !== item.from || k.mid !== item.mid || k.room !== room || !equal(digest(body), unb64(k.h))) {
        return new Error('This message was changed after it was sent.');
      }
      this.opened.delete(item.id);
      return JSON.parse(fromUtf8(unpad(open(unb64(k.mk), body, this.bodyAad(room, k.mid, k.from))))) as Content;
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  }

  private accept(room: string, item: Item, fresh = false): void {
    const log = this.log(room);
    log.items.set(item.id, item);
    if (item.removed_by) log.contents.delete(item.id);
    else if (item.kind === 'message') {
      const known = log.contents.get(item.id);
      if (!known || (known instanceof Error && this.opened.has(item.id))) log.contents.set(item.id, this.read(room, item));
    }
    log.view = null;
    if (item.mid) this.settle(item.mid);
    const r = this.rooms.get(room);
    if (r && fresh) {
      const view = this.views.get(room)!;
      r.activity = Math.max(r.activity, item.ts);
      if (item.id > (view.last ?? '')) {
        view.last = item.id;
        if (!item.aux && item.from !== this.uid && item.id > (r.marker ?? '')) r.unread += 1;
      }
      this.writers.get(room)?.delete(item.from);
      this.onRooms();
    }
    this.onTimeline(room);
  }

  private settle(mid: string): void {
    this.outgoing.delete(mid);
    void this.records.set(`out.${mid}`, null).catch(() => {});
  }

  private merge(room: string, page: Wire<'History'>): void {
    const log = this.log(room);
    for (const item of page.items) {
      log.items.set(item.id, item);
      if (item.kind !== 'message' || item.removed_by || item.body === null) continue;
      const known = log.contents.get(item.id);
      if (!known || (known instanceof Error && page.keys[item.id])) log.contents.set(item.id, this.read(room, item, page.keys[item.id]));
    }
    log.view = null;
  }

  async open(id: string): Promise<void> {
    const log = this.log(id);
    if (log.loaded) return;
    log.loading ??= this.older(id).finally(() => (log.loading = null));
    await log.loading;
    log.loaded = true;
    log.view = null;
    this.onTimeline(id);
  }

  private async older(id: string): Promise<void> {
    const log = this.log(id);
    const first = log.loaded ? [...log.items.keys()].sort()[0] : undefined;
    const page = await api<Wire<'History'>>('GET', `/rooms/${id}/messages?limit=${PAGE}${first ? `&before=${first}` : ''}`);
    this.merge(id, page);
    log.more = page.more;
  }

  async loadEarlier(id: string): Promise<void> {
    const log = this.log(id);
    if (!log.more || log.loading) return log.loading ?? undefined;
    log.loading = this.older(id).finally(() => (log.loading = null));
    await log.loading;
    this.onTimeline(id);
  }

  private async catchUp(id: string): Promise<void> {
    const log = this.log(id);
    let last = [...log.items.keys()].sort().pop();
    for (;;) {
      if (!last) return;
      const page = await api<Wire<'History'>>('GET', `/rooms/${id}/messages?limit=500&after=${last}`);
      if (!page.items.length) return;
      this.merge(id, page);
      this.onTimeline(id);
      if (!page.more) return;
      last = page.items[page.items.length - 1].id;
    }
  }

  async reveal(id: string, mid: string): Promise<boolean> {
    await this.open(id);
    const has = () => this.timeline(id).messages.some((m) => m.mid === mid);
    while (!has() && this.log(id).more) await this.loadEarlier(id);
    return has();
  }

  timeline(id: string): Timeline {
    const log = this.log(id);
    log.view ??= this.build(id, log);
    return { messages: log.view, more: log.more, loaded: log.loaded };
  }

  private build(room: string, log: Log): Message[] {
    const out: Message[] = [];
    const byMid = new Map<string, Message>();
    const blank = { replies: 0, reactions: {} as Record<string, string[]> };
    for (const id of [...log.items.keys()].sort()) {
      const item = log.items.get(id)!;
      const base = { id, mid: item.mid ?? id, ts: item.ts, from: item.from, body: '', ...blank, reactions: {} };
      if (item.kind !== 'message') {
        out.push({ ...base, kind: 'event', event: { kind: item.kind, target: item.target, role: item.level === null ? null : roleOf(item.level) } });
        continue;
      }
      if (item.removed_by) {
        if (!item.aux) out.push({ ...base, kind: 'removed', removedBy: item.removed_by });
        continue;
      }
      const content = log.contents.get(id);
      if (!content) continue;
      if (content instanceof Error) {
        if (!item.aux) out.push({ ...base, kind: 'unreadable', warning: explain(content) });
        continue;
      }
      if (content.t === 'text') {
        const trust = this.ratchets.trust(item.from);
        const m: Message = {
          ...base,
          kind: content.file ? 'file' : 'text',
          body: String(content.body ?? '').slice(0, MAX_BODY),
          file: content.file,
          thread: content.thread,
          warning: trust === 'changed' ? 'This person’s identity key changed. Compare safety numbers before trusting this.' : undefined,
        };
        out.push(m);
        byMid.set(m.mid, m);
        const root = m.thread ? byMid.get(m.thread) : undefined;
        if (root) {
          root.replies += 1;
          root.lastReply = m.ts;
        }
      } else {
        const target = byMid.get(content.mid);
        if (!target) continue;
        if (content.t === 'edit') {
          if (target.from !== item.from) continue;
          target.body = String(content.body ?? '').slice(0, MAX_BODY);
          target.edited = item.ts;
        } else {
          const emoji = String(content.emoji).slice(0, 16);
          const who = new Set(target.reactions[emoji] ?? []);
          if (content.on) who.add(item.from);
          else who.delete(item.from);
          if (who.size) target.reactions[emoji] = [...who];
          else delete target.reactions[emoji];
        }
      }
    }
    for (const m of this.outgoing.values()) {
      if (m.room !== room || byMid.has(m.mid)) continue;
      if (m.content.t === 'text') out.push({ ...m });
    }
    return out;
  }

  private restoreOutbox(): void {
    for (const name of this.records.names('out.')) {
      const o = this.records.get<Outgoing>(name)!;
      if (this.outgoing.has(o.mid) || !this.rooms.has(o.room)) continue;
      this.track(o, 'failed', 'Not sent. The page was closed before the server confirmed it.');
    }
  }

  private track(o: Outgoing, state: 'sending' | 'failed', error?: string): void {
    const text = o.content.t === 'text' ? o.content : null;
    this.outgoing.set(o.mid, {
      id: `~${o.mid}`,
      mid: o.mid,
      ts: o.ts,
      from: this.uid,
      kind: text?.file ? 'file' : 'text',
      body: text?.body ?? '',
      file: text?.file,
      thread: text?.thread,
      replies: 0,
      reactions: {},
      state,
      error,
      room: o.room,
      content: o.content,
    });
    this.log(o.room).view = null;
    this.onTimeline(o.room);
  }

  async send(id: string, draft: Draft): Promise<void> {
    const body = draft.body.trim().slice(0, MAX_BODY);
    if (!body && !draft.file) return;
    this.setTyping(id, false);
    await this.post(id, { t: 'text', body, file: draft.file, thread: draft.thread });
  }

  private async post(room: string, content: Content, mid = randomId()): Promise<void> {
    const o: Outgoing = { room, mid, ts: this.live.now(), content };
    this.track(o, 'sending');
    const saved = this.records.set(`out.${mid}`, o).catch(() => {});
    try {
      await this.deliver(room, mid, content);
      await saved;
      this.settle(mid);
    } catch (e) {
      if (this.outgoing.has(mid)) this.track(o, 'failed', explain(e));
      if (content.t !== 'text') {
        this.settle(mid);
        throw e;
      }
    }
    this.log(room).view = null;
    this.onTimeline(room);
  }

  private async deliver(room: string, mid: string, content: Content): Promise<void> {
    const mk = random(32);
    const body = seal(mk, pad(utf8(JSON.stringify(content))), this.bodyAad(room, mid, this.uid));
    const key: MessageKey & { from: string } = { room, mid, mk: b64(mk), h: b64(digest(body)), from: this.uid };
    const cts: Recipients = {};
    for (let attempt = 0; attempt < 8; attempt++) {
      const view = this.views.get(room);
      if (!view) throw new ApiError(404, 'not_found', 'That room no longer exists.');
      const targets: Targets = new Map();
      for (const m of view.members) {
        if (m.state !== 'joined' && !(view.room.kind === 'dm' && m.state === 'invited')) continue;
        const dids = new Set(this.devices.get(m.uid) ?? []);
        if (m.uid === this.uid) dids.delete(this.u.me.deviceId);
        targets.set(m.uid, dids);
      }
      for (const uid of Object.keys(cts)) if (!targets.has(uid)) delete cts[uid];
      await this.ratchets.seal(targets, cts, { room, mid, mk: key.mk, h: key.h } satisfies MessageKey);
      try {
        const sent = await api<Wire<'Sent'>>('POST', `/rooms/${room}/messages`, {
          rev: view.room.rev,
          mid,
          body: b64(body),
          aux: content.t !== 'text',
          recipients: cts,
          key: this.wrapKey(key),
        } satisfies Wire<'RoomSendReq'>);
        this.opened.set(sent.id, key);
        this.accept(room, {
          id: sent.id,
          ts: sent.ts,
          kind: 'message',
          from: this.uid,
          from_device: this.u.me.deviceId,
          body: b64(body),
          mid,
          aux: content.t !== 'text',
          target: null,
          level: null,
          removed_by: null,
        });
        const r = this.rooms.get(room);
        if (r) r.activity = Math.max(r.activity, sent.ts);
        this.onRooms();
        return;
      } catch (e) {
        if (e instanceof ApiError && e.code === 'stale_roster') {
          await this.refreshRoom(room);
        } else if (e instanceof ApiError && e.code === 'device_mismatch') {
          const detail = e.detail as Wire<'DeviceMismatch'>;
          for (const [uid, dids] of Object.entries(detail.missing)) this.devices.set(uid, [...new Set([...(this.devices.get(uid) ?? []), ...dids])]);
          for (const [uid, dids] of Object.entries(detail.deleted)) {
            this.devices.set(uid, (this.devices.get(uid) ?? []).filter((d) => !dids.includes(d)));
            for (const d of dids) {
              if (cts[uid]) delete cts[uid][d];
              await this.ratchets.forget(uid, d);
            }
          }
        } else {
          throw e;
        }
      }
    }
    throw new Error('A device in this room could not be verified, so nothing was sent.');
  }

  edit(id: string, mid: string, body: string): Promise<void> {
    return this.post(id, { t: 'edit', mid, body: body.trim().slice(0, MAX_BODY) });
  }

  react(id: string, mid: string, emoji: string): Promise<void> {
    const m = this.timeline(id).messages.find((x) => x.mid === mid);
    const on = !m?.reactions[emoji]?.includes(this.uid);
    return this.post(id, { t: 'react', mid, emoji, on });
  }

  async remove(id: string, mid: string): Promise<void> {
    const item = [...this.log(id).items.values()].find((i) => i.mid === mid);
    if (!item) return this.cancel(id, mid);
    await api('POST', `/rooms/${id}/messages/redact`, { id: item.id } satisfies Wire<'RedactReq'>);
    this.accept(id, { ...item, body: null, removed_by: this.uid });
  }

  async retry(id: string, mid: string): Promise<void> {
    const m = this.outgoing.get(mid);
    if (m?.state === 'failed') await this.post(id, m.content, mid);
  }

  async cancel(id: string, mid: string): Promise<void> {
    this.settle(mid);
    this.log(id).view = null;
    this.onTimeline(id);
  }

  async markRead(id: string): Promise<void> {
    const room = this.rooms.get(id);
    const last = [...this.log(id).items.keys()].sort().pop();
    if (!room || !last || room.me.state !== 'joined' || last <= (room.marker ?? '')) return;
    room.marker = last;
    room.unread = 0;
    this.onRooms();
    await api('POST', `/rooms/${id}/read`, { id: last, private: !this.settings.receipts } satisfies Wire<'ReadReq'>);
  }

  private onRead(id: string, uid: string, at: string): void {
    const room = this.rooms.get(id);
    if (!room) return;
    if (uid === this.uid) {
      room.marker = at;
      const items = [...this.log(id).items.values()];
      room.unread = items.filter((i) => i.id > at && !i.aux && i.from !== this.uid && !i.removed_by).length;
    } else {
      room.readBy = { ...room.readBy, [uid]: at };
    }
    this.onRooms();
    this.onTimeline(id);
  }

  typing(id: string): string[] {
    const now = Date.now();
    return [...(this.writers.get(id) ?? [])].filter(([, until]) => until > now).map(([uid]) => uid);
  }

  setTyping(id: string, on: boolean): void {
    if (!this.settings.typing || (on && Date.now() - this.lastTyping < 3000) || (!on && !this.lastTyping)) return;
    this.lastTyping = on ? Date.now() : 0;
    const epoch = this.views.get(id)?.room.epoch ?? 0;
    const key = this.keys.get(id)?.get(epoch);
    if (key) this.live.send({ t: 'signal', room: id, ct: `${epoch}.${b64(seal(key, utf8(JSON.stringify({ typing: on })), label('signal', id, this.uid)))}` });
  }

  private onSignal(id: string, from: string, ct: string): void {
    const [epoch, data] = ct.split('.');
    const key = this.keys.get(id)?.get(Number(epoch));
    if (!key || from === this.uid) return;
    try {
      const msg = JSON.parse(fromUtf8(open(key, unb64(data), label('signal', id, from)))) as { typing?: boolean };
      const who = this.writers.get(id) ?? new Map<string, number>();
      this.writers.set(id, who);
      if (msg.typing) {
        who.set(from, Date.now() + 6000);
        setTimeout(() => this.onTyping(id), 6100);
      } else {
        who.delete(from);
      }
      this.onTyping(id);
    } catch {
      return;
    }
  }

  async search(query: SearchQuery): Promise<SearchHit[]> {
    const ids = query.room ? [query.room] : [...this.rooms.values()].filter((r) => r.kind !== 'space' && r.me.state === 'joined').map((r) => r.id);
    const hits: SearchHit[] = [];
    for (const id of ids) {
      await this.open(id);
      while (this.log(id).more) await this.loadEarlier(id);
      hits.push(...rank(query, id, this.timeline(id).messages, (uid) => this.people.get(uid)?.displayName ?? ''));
    }
    return hits.sort((a, b) => b.score - a.score || b.message.ts - a.message.ts).slice(0, 200);
  }

  safetyNumber(uid: string): Promise<string> {
    const card = this.cards.get(uid);
    return card ? safetyNumber(unb64(this.u.me.accountPub), unb64(card.account_pub)) : Promise.resolve('');
  }

  private retrust(uid: string): void {
    const card = this.cards.get(uid);
    if (card) this.meet(card);
    for (const log of this.logs.values()) log.view = null;
    this.onRooms();
    for (const id of this.logs.keys()) this.onTimeline(id);
  }

  async setVerified(uid: string, verified: boolean): Promise<void> {
    await this.ratchets.setVerified(uid, verified);
    this.retrust(uid);
  }

  async acceptIdentity(uid: string): Promise<void> {
    await this.ratchets.accept(uid);
    this.live.reconnect();
    this.retrust(uid);
  }
}
