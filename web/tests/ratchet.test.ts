import { describe, expect, it } from 'vitest';
import { b64, fromUtf8, random, unb64, utf8 } from '../src/lib/bytes';
import { accountKeys, newAccountKey, newDevice, newOneTimeKeys } from '../src/lib/crypto/keys';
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
} from '../src/lib/crypto/ratchet';

function party(label: string) {
  const account = accountKeys(newAccountKey());
  const device = newDevice(account, label);
  const opks = newOneTimeKeys(device, 2);
  return { account, device, opks };
}

const pair = (k: { priv: string; pub: string }) => ({ priv: unb64(k.priv), pub: unb64(k.pub) });

/** Alice opens a session with Bob and sends `first`; returns both ends. */
function handshake(withOneTimeKey = true, first = 'hello bob') {
  const alice = party('alice');
  const bob = party('bob');
  const opk = withOneTimeKey ? bob.opks.publicKeys[0] : null;

  let a = initiate(
    {
      ikDh: pair(alice.device.ikDh),
      ikSignPub: unb64(alice.device.ikSign.pub),
      cert: unb64(alice.device.cert),
      accountPub: alice.account.accountSign.pub,
    },
    {
      ikDh: unb64(bob.device.ikDh.pub),
      spkId: bob.device.spk.id,
      spk: unb64(bob.device.spk.pub),
      opk: opk ? { id: opk.id, key: unb64(opk.key) } : null,
      accountPub: bob.account.accountSign.pub,
    },
  );
  const sent = encrypt(a, utf8(first));
  a = sent.state;

  const parsed = parseMessage(sent.message);
  expect(parsed.pre).not.toBeNull();
  expect(parsed.pre!.opkId).toBe(opk ? opk.id : null);
  const opkPriv = opk ? unb64(bob.opks.privateKeys.find((k) => k.id === opk.id)!.priv) : null;
  let b = respond(
    { ikDh: pair(bob.device.ikDh), spk: pair(bob.device.spk), accountPub: bob.account.accountSign.pub },
    parsed.pre!,
    opkPriv,
    alice.account.accountSign.pub,
  );
  const got = decrypt(b, parsed);
  b = got.state;
  expect(fromUtf8(got.plaintext)).toBe(first);
  return { a, b, alice, bob, firstMessage: sent.message };
}

function send(from: SessionState, text: string) {
  const out = encrypt(from, utf8(text));
  return { state: out.state, message: out.message };
}

function receive(to: SessionState, message: Uint8Array) {
  const out = decrypt(to, parseMessage(message));
  return { state: out.state, text: fromUtf8(out.plaintext) };
}

describe('session setup', () => {
  it('works with and without a one-time prekey', () => {
    handshake(true);
    handshake(false);
  });

  it('fails when the one-time prekey is gone', () => {
    const alice = party('alice');
    const bob = party('bob');
    const opk = bob.opks.publicKeys[0];
    const a = initiate(
      {
        ikDh: pair(alice.device.ikDh),
        ikSignPub: unb64(alice.device.ikSign.pub),
        cert: unb64(alice.device.cert),
        accountPub: alice.account.accountSign.pub,
      },
      {
        ikDh: unb64(bob.device.ikDh.pub),
        spkId: 1,
        spk: unb64(bob.device.spk.pub),
        opk: { id: opk.id, key: unb64(opk.key) },
        accountPub: bob.account.accountSign.pub,
      },
    );
    const parsed = parseMessage(encrypt(a, utf8('x')).message);
    expect(() =>
      respond(
        { ikDh: pair(bob.device.ikDh), spk: pair(bob.device.spk), accountPub: bob.account.accountSign.pub },
        parsed.pre!,
        null,
        alice.account.accountSign.pub,
      ),
    ).toThrow(RatchetError);
  });

  it('binds the session to both account keys', () => {
    // If the server swapped in a different account key for Alice, Bob's
    // session would not decrypt what the real Alice sent.
    const alice = party('alice');
    const bob = party('bob');
    const a = initiate(
      {
        ikDh: pair(alice.device.ikDh),
        ikSignPub: unb64(alice.device.ikSign.pub),
        cert: unb64(alice.device.cert),
        accountPub: alice.account.accountSign.pub,
      },
      {
        ikDh: unb64(bob.device.ikDh.pub),
        spkId: 1,
        spk: unb64(bob.device.spk.pub),
        opk: null,
        accountPub: bob.account.accountSign.pub,
      },
    );
    const parsed = parseMessage(encrypt(a, utf8('x')).message);
    const b = respond(
      { ikDh: pair(bob.device.ikDh), spk: pair(bob.device.spk), accountPub: bob.account.accountSign.pub },
      parsed.pre!,
      null,
      random(32),
    );
    expect(() => decrypt(b, parsed)).toThrow(/authentication/);
  });

  it('keeps sending the prekey header until the peer answers', () => {
    let { a, b } = handshake();
    const second = send(a, 'still no answer');
    a = second.state;
    expect(parseMessage(second.message).pre).not.toBeNull();
    b = receive(b, second.message).state;

    const reply = send(b, 'got it');
    b = reply.state;
    expect(parseMessage(reply.message).pre).toBeNull();
    a = receive(a, reply.message).state;
    expect(parseMessage(send(a, 'good').message).pre).toBeNull();
  });
});

describe('double ratchet', () => {
  it('carries a long conversation in both directions', () => {
    let { a, b } = handshake();
    for (let round = 0; round < 20; round++) {
      for (let i = 0; i < 3; i++) {
        const m = send(a, `a${round}.${i}`);
        a = m.state;
        const r = receive(b, m.message);
        b = r.state;
        expect(r.text).toBe(`a${round}.${i}`);
      }
      const m = send(b, `b${round}`);
      b = m.state;
      const r = receive(a, m.message);
      a = r.state;
      expect(r.text).toBe(`b${round}`);
    }
  });

  it('uses a new ratchet key after every change of direction', () => {
    let { a, b } = handshake();
    const keys = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const fromB = send(b, 'ping');
      b = fromB.state;
      keys.add(b64(parseMessage(fromB.message).dh));
      a = receive(a, fromB.message).state;
      const fromA = send(a, 'pong');
      a = fromA.state;
      keys.add(b64(parseMessage(fromA.message).dh));
      b = receive(b, fromA.message).state;
    }
    expect(keys.size).toBe(12);
  });

  it('never reuses a message key', () => {
    let { a } = handshake();
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const m = send(a, 'same text');
      a = m.state;
      seen.add(b64(m.message.subarray(m.message.length - 40)));
    }
    expect(seen.size).toBe(50);
  });

  it('delivers messages that arrive out of order, across ratchet steps', () => {
    let { a, b } = handshake();
    const batch1 = [];
    for (let i = 0; i < 4; i++) {
      const m = send(a, `one-${i}`);
      a = m.state;
      batch1.push(m.message);
    }
    // Bob sees only the last of the four, then replies, forcing a ratchet step.
    let r = receive(b, batch1[3]);
    b = r.state;
    expect(r.text).toBe('one-3');
    const reply = send(b, 'reply');
    b = reply.state;
    a = receive(a, reply.message).state;
    const later = send(a, 'two-0');
    a = later.state;
    r = receive(b, later.message);
    b = r.state;
    expect(r.text).toBe('two-0');
    // The stragglers from the old chain still decrypt, in any order.
    for (const i of [1, 0, 2]) {
      r = receive(b, batch1[i]);
      b = r.state;
      expect(r.text).toBe(`one-${i}`);
    }
    expect(Object.keys(b.skipped)).toHaveLength(0);
  });

  it('rejects replays, forgeries and tampering without damaging the session', () => {
    let { a, b, firstMessage } = handshake();
    const m1 = send(a, 'one');
    a = m1.state;
    b = receive(b, m1.message).state;

    // Replay of an ordinary message, and of the very first one.
    expect(() => receive(b, m1.message)).toThrow(/already received/);
    expect(() => receive(b, firstMessage)).toThrow(/already received/);

    // A flipped bit in the ciphertext, and in the header.
    const m2 = send(a, 'two');
    a = m2.state;
    const body = m2.message.slice();
    body[body.length - 1] ^= 1;
    expect(() => receive(b, body)).toThrow(/authentication/);
    const header = m2.message.slice();
    header[1 + 168 + 39] ^= 1; // message number
    expect(() => receive(b, header)).toThrow(RatchetError);

    // A made-up ratchet key.
    const forged = m2.message.slice();
    forged.set(random(32), 1 + 168);
    expect(() => receive(b, forged)).toThrow(RatchetError);

    // After all that, the real message still decrypts.
    expect(receive(b, m2.message).text).toBe('two');
  });

  it('refuses to derive an unreasonable number of skipped keys', () => {
    let { a, b } = handshake();
    for (let i = 0; i < 1002; i++) a = encrypt(a, utf8('x')).state;
    const far = send(a, 'far ahead');
    expect(() => receive(b, far.message)).toThrow(/too far ahead/);
    void b;
  });

  it('gives an attacker who copied the state nothing after the next exchange', () => {
    let { a, b } = handshake();
    const m = send(b, 'warm up');
    b = m.state;
    a = receive(a, m.message).state;

    // The attacker copies Bob's entire session state here.
    const stolen: SessionState = structuredClone(b);

    // One round trip later the conversation has moved to keys derived from a
    // fresh key exchange the attacker did not see.
    const fromA = send(a, 'ping');
    a = fromA.state;
    b = receive(b, fromA.message).state;
    const fromB = send(b, 'pong');
    b = fromB.state;
    a = receive(a, fromB.message).state;
    const secret = send(a, 'the attacker cannot read this');
    a = secret.state;

    // The stolen state still reads the message sent with keys it held...
    const withStolen = receive(stolen, fromA.message).state;
    // ...but not what follows Bob's fresh ratchet key.
    expect(() => receive(withStolen, secret.message)).toThrow(RatchetError);
    expect(receive(b, secret.message).text).toBe('the attacker cannot read this');
  });

  it('survives being stored as JSON', () => {
    let { a, b } = handshake();
    a = JSON.parse(JSON.stringify(a));
    b = JSON.parse(JSON.stringify(b));
    const m = send(a, 'after reload');
    expect(receive(b, m.message).text).toBe('after reload');
  });

  it('rejects malformed input', () => {
    expect(() => parseMessage(new Uint8Array([9, 1, 2, 3]))).toThrow(/unknown message type/);
    expect(() => parseMessage(new Uint8Array(20).fill(1))).toThrow(/too short/);
    expect(() => parseMessage(new Uint8Array([2, ...new Uint8Array(100)]))).toThrow(/too short/);
  });
});

describe('padding', () => {
  it('hides the exact length and round-trips', () => {
    for (const n of [0, 1, 62, 63, 64, 65, 200]) {
      const data = random(n);
      const padded = pad(data);
      expect(padded.length % 64).toBe(0);
      expect(padded.length).toBeGreaterThan(n);
      expect(unpad(padded)).toEqual(data);
    }
    expect(pad(utf8('hi')).length).toBe(pad(utf8('hello there')).length);
    expect(() => unpad(new Uint8Array(64))).toThrow(/padding/);
  });
});
