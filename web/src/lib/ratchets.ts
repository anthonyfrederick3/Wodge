import type { Trust } from '../client/rooms';
import type { Wire } from '../client/wire';
import { api } from './api';
import { type Bytes, b64, fromUtf8, unb64, utf8 } from './bytes';
import { type DeviceKeys, boxMessage, newOneTimeKeys, verifyDevice, verifySignedPrekey } from './crypto/keys';
import { verify } from './crypto/primitives';
import { type SessionState, RatchetError, decrypt, encrypt, initiate, pad, parseMessage, respond, unpad } from './crypto/ratchet';
import type { Live } from './live';
import type { Records } from './records';
import { PREKEY_BATCH, type Unlocked, opkRecords } from './session';
import type { Change } from './store/sealed';

interface DeviceSessions {
  ikDh: string;
  sessions: SessionState[];
}

export type Targets = Map<string, Set<string>>;
export type Recipients = Wire<'RoomSendReq'>['recipients'];

interface Identity {
  account_pub: string;
  box_pub: string;
  box_sig: string;
}

interface Pin {
  pub: string;
  verified: boolean;
}

const MAX_SESSIONS = 4;
const LOW_PREKEYS = 20;

const pair = (k: { priv: string; pub: string }) => ({ priv: unb64(k.priv), pub: unb64(k.pub) });

export class IdentityChanged extends Error {
  constructor(readonly uid: string) {
    super('The identity key for this person changed. Compare safety numbers with them before continuing.');
    this.name = 'IdentityChanged';
  }
}

export class Ratchets {
  private work: Promise<unknown> = Promise.resolve();
  private pins = new Map<string, string>();
  private seen = new Map<string, string>();

  constructor(
    private u: Unlocked,
    private live: Live,
    private records: Records,
  ) {}

  enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.work.then(job, job);
    this.work = run.catch(() => {});
    return run;
  }

  idle(): Promise<void> {
    return this.work.then(() => {});
  }

  private get device(): DeviceKeys {
    return this.u.device;
  }

  async load(): Promise<void> {
    for (const [key, pub] of await this.u.store.list<string>('pin/')) this.pins.set(key.slice(4), pub);
  }

  async reload(): Promise<void> {
    const fresh = await this.u.store.get<DeviceKeys>('device');
    if (fresh) Object.assign(this.u.device, fresh);
    await this.load();
  }

  pinned(uid: string): string | undefined {
    if (uid === this.u.me.uid) return this.u.me.accountPub;
    return this.pins.get(uid) ?? this.records.get<Pin>(`pin.${uid}`)?.pub;
  }

  async observe(uid: string, id: Identity): Promise<void> {
    if (uid === this.u.me.uid) return;
    const pub = unb64(id.account_pub);
    if (!verify(pub, boxMessage(pub, unb64(id.box_pub)), unb64(id.box_sig))) return;
    this.seen.set(uid, id.account_pub);
    if (!this.pins.has(uid)) {
      const pin = this.records.get<Pin>(`pin.${uid}`)?.pub ?? id.account_pub;
      this.pins.set(uid, pin);
      await this.u.store.put(`pin/${uid}`, pin);
    }
  }

  trust(uid: string): Trust {
    if (uid === this.u.me.uid) return 'verified';
    const pin = this.pinned(uid);
    const now = this.seen.get(uid);
    if (pin && now && pin !== now) return 'changed';
    const record = this.records.get<Pin>(`pin.${uid}`);
    return record?.verified && record.pub === pin ? 'verified' : 'known';
  }

  requireTrusted(uid: string): string {
    const pin = this.pinned(uid);
    if (!pin || this.trust(uid) === 'changed') throw new IdentityChanged(uid);
    return pin;
  }

  async accept(uid: string): Promise<void> {
    const pub = this.seen.get(uid);
    if (!pub) return;
    this.pins.set(uid, pub);
    await this.enqueue(async () => {
      await this.u.store.clear(`sess/${uid}/`);
      await this.u.store.put(`pin/${uid}`, pub);
    });
    await this.records.set(`pin.${uid}`, { pub, verified: false } satisfies Pin);
  }

  async setVerified(uid: string, verified: boolean): Promise<void> {
    await this.records.set(`pin.${uid}`, { pub: this.requireTrusted(uid), verified } satisfies Pin);
  }

  async replenish(onServer: number): Promise<void> {
    if (onServer >= LOW_PREKEYS) return;
    await this.enqueue(async () => {
      const fresh = newOneTimeKeys(this.device, PREKEY_BATCH);
      await this.u.store.write([['device', this.device], ...opkRecords(fresh.privateKeys)]);
      await api('POST', '/prekeys', { opks: fresh.publicKeys } satisfies Wire<'PrekeyReq'>).catch(() => {});
    });
  }

  async open<T>(env: Wire<'Envelope'>, keep: (payload: T) => Change[]): Promise<T | null> {
    const accountPub = unb64(this.requireTrusted(env.from_user));
    const parsed = parseMessage(unb64(env.ct));
    const key = `sess/${env.from_user}/${env.from_device}`;
    const rec = (await this.u.store.get<DeviceSessions>(key)) ?? { ikDh: '', sessions: [] };
    const changes: Change[] = [];
    let plaintext: Bytes | null = null;
    for (let i = 0; i < rec.sessions.length && !plaintext; i++) {
      try {
        const out = decrypt(rec.sessions[i], parsed);
        plaintext = out.plaintext;
        rec.sessions.splice(i, 1);
        rec.sessions.unshift(out.state);
      } catch (e) {
        if (e instanceof RatchetError && e.code === 'duplicate') return null;
      }
    }
    if (!plaintext && parsed.pre) {
      const pre = parsed.pre;
      if (!verifyDevice(accountPub, env.from_device, pre.ikSign, pre.ikDh, pre.cert)) {
        throw new Error('The sending device is not certified by the account key.');
      }
      if (rec.sessions.some((s) => s.origin === b64(pre.ek))) return null;
      if (pre.spkId !== this.device.spk.id) throw new Error('The message was encrypted to a prekey this browser no longer has.');
      let opk: string | undefined;
      if (pre.opkId !== null) {
        opk = await this.u.store.get<string>(`opk/${pre.opkId}`);
        if (!opk) throw new Error('The one-time prekey this message used was already consumed.');
        changes.push([`opk/${pre.opkId}`, null]);
      }
      const state = respond(
        { ikDh: pair(this.device.ikDh), spk: pair(this.device.spk), accountPub: unb64(this.u.me.accountPub) },
        pre,
        opk ? unb64(opk) : null,
        accountPub,
        this.live.now(),
      );
      const out = decrypt(state, parsed);
      plaintext = out.plaintext;
      rec.ikDh = b64(pre.ikDh);
      rec.sessions.unshift(out.state);
    }
    if (!plaintext) throw new Error('No session could decrypt this message.');
    rec.sessions.length = Math.min(rec.sessions.length, MAX_SESSIONS);
    const payload = JSON.parse(fromUtf8(unpad(plaintext))) as T;
    await this.u.store.write([...changes, [key, rec], ...keep(payload)]);
    return payload;
  }

  forget(uid: string, did: string): Promise<void> {
    return this.u.store.del(`sess/${uid}/${did}`);
  }

  seal(targets: Targets, cts: Recipients, payload: unknown): Promise<void> {
    return this.enqueue(async () => {
      const plaintext = pad(utf8(JSON.stringify(payload)));
      const ready = new Map<string, Map<string, DeviceSessions>>();
      const need = new Map<string, string[]>();
      for (const [uid, dids] of targets) {
        cts[uid] ??= {};
        const mine = new Map<string, DeviceSessions>();
        ready.set(uid, mine);
        for (const did of dids) {
          if (cts[uid][did]) continue;
          const rec = await this.u.store.get<DeviceSessions>(`sess/${uid}/${did}`);
          if (rec?.sessions[0]?.cks) mine.set(did, rec);
          else need.set(uid, [...(need.get(uid) ?? []), did]);
        }
      }
      const queue = [...need];
      await Promise.all(
        Array.from({ length: Math.min(8, queue.length) }, async () => {
          for (let next = queue.pop(); next; next = queue.pop()) await this.begin(next[0], next[1], ready.get(next[0])!);
        }),
      );
      const changes: Change[] = [];
      for (const [uid, devices] of ready) {
        for (const [did, rec] of devices) {
          const out = encrypt(rec.sessions[0], plaintext);
          rec.sessions[0] = out.state;
          cts[uid][did] = b64(out.message);
          changes.push([`sess/${uid}/${did}`, rec]);
        }
      }
      await this.u.store.write(changes);
    });
  }

  private async begin(uid: string, devices: string[], ready: Map<string, DeviceSessions>): Promise<void> {
    const pinned = this.requireTrusted(uid);
    const res = await api<Wire<'Bundles'>>('POST', `/users/${uid}/bundles`, { devices } satisfies Wire<'BundleReq'>);
    if (res.user.account_pub !== pinned) {
      await this.observe(uid, res.user);
      throw new IdentityChanged(uid);
    }
    const accountPub = unb64(pinned);
    for (const b of res.bundles) {
      const ikSign = unb64(b.ik_sign);
      const ikDh = unb64(b.ik_dh);
      const spk = unb64(b.spk.key);
      if (!verifyDevice(accountPub, b.device_id, ikSign, ikDh, unb64(b.cert))) continue;
      if (!verifySignedPrekey(ikSign, spk, unb64(b.spk.sig))) continue;
      const state = initiate(
        {
          ikDh: pair(this.device.ikDh),
          ikSignPub: unb64(this.device.ikSign.pub),
          cert: unb64(this.device.cert),
          accountPub: unb64(this.u.me.accountPub),
        },
        { ikDh, spkId: b.spk.id, spk, opk: b.opk ? { id: b.opk.id, key: unb64(b.opk.key) } : null, accountPub },
        this.live.now(),
      );
      const old = await this.u.store.get<DeviceSessions>(`sess/${uid}/${b.device_id}`);
      ready.set(b.device_id, { ikDh: b.ik_dh, sessions: [state, ...(old?.sessions ?? [])].slice(0, MAX_SESSIONS) });
    }
  }
}
