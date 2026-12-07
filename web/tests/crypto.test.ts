import { describe, expect, it } from 'vitest';
import { b64, concat, equal, random, unb64, utf8 } from '../src/lib/bytes';
import { declaredSize, pack, unpack } from '../src/lib/compress';
import {
  CHUNK_SIZE,
  chunkCount,
  decodeShare,
  decryptChunk,
  encodeShare,
  encryptChunk,
  fileKeys,
  importChunkKey,
  newFileKey,
  openManifest,
  sealManifest,
  unwrapFileKey,
  wrapFileKey,
} from '../src/lib/crypto/filecrypt';
import {
  accountKeys,
  newAccountKey,
  newDevice,
  newKdfParams,
  newRecoveryKey,
  recoveryUnlockKeys,
  safetyNumber,
  stretchInline,
  unlockKeys,
  unwrapAccountKey,
  verifyDevice,
  verifySignedPrekey,
  wrapAccountKey,
} from '../src/lib/crypto/keys';
import { CryptoError, open, seal } from '../src/lib/crypto/primitives';

describe('sealed boxes', () => {
  it('round-trip and are bound to their context', () => {
    const key = random(32);
    const box = seal(key, utf8('hello'), utf8('ctx'));
    expect(open(key, box, utf8('ctx'))).toEqual(utf8('hello'));
    expect(() => open(key, box, utf8('other'))).toThrow(CryptoError);
    expect(() => open(random(32), box, utf8('ctx'))).toThrow(CryptoError);
    const flipped = box.slice();
    flipped[30] ^= 1;
    expect(() => open(key, flipped, utf8('ctx'))).toThrow(CryptoError);
    expect(() => open(key, box.subarray(0, 10))).toThrow(CryptoError);
  });

  it('never repeat a ciphertext for the same message', () => {
    const key = random(32);
    expect(equal(seal(key, utf8('same')), seal(key, utf8('same')))).toBe(false);
  });
});

describe('account keys', () => {
  it('derive the same keys from the same passphrase and different ones otherwise', async () => {
    const params = { ...newKdfParams(), m: 1024, t: 1 };
    const a = unlockKeys(await stretchInline('correct horse battery staple', params));
    const b = unlockKeys(await stretchInline('correct horse battery staple', params));
    const c = unlockKeys(await stretchInline('correct horse battery stapler', params));
    expect(a.auth.pub).toEqual(b.auth.pub);
    expect(a.kek).toEqual(b.kek);
    expect(equal(a.auth.pub, c.auth.pub)).toBe(false);
    expect(equal(a.kek, a.auth.priv)).toBe(false);
  });

  it('treats composed and decomposed characters as the same passphrase', async () => {
    const params = { ...newKdfParams(), m: 1024, t: 1 };
    const composed = await stretchInline('café au lait', params);
    const decomposed = await stretchInline('café au lait', params);
    expect(composed).toEqual(decomposed);
  });

  it('wrap the account key under the passphrase and under the recovery key', async () => {
    const ak = newAccountKey();
    const pass = unlockKeys(random(32));
    const recoveryKey = newRecoveryKey();
    const rec = recoveryUnlockKeys(recoveryKey);

    const wrapped = wrapAccountKey(pass.kek, ak);
    expect(unb64(wrapped).length).toBe(72);
    expect(unwrapAccountKey(pass.kek, wrapped)).toEqual(ak);
    expect(() => unwrapAccountKey(rec.kek, wrapped)).toThrow(CryptoError);
    expect(unwrapAccountKey(rec.kek, wrapAccountKey(rec.kek, ak))).toEqual(ak);
  });

  it('accept a recovery key however it is typed', () => {
    const key = newRecoveryKey();
    expect(key).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    const expected = recoveryUnlockKeys(key).auth.pub;
    const sloppy = key.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l');
    expect(recoveryUnlockKeys(sloppy).auth.pub).toEqual(expected);
    expect(() => recoveryUnlockKeys(key.slice(0, -1))).toThrow(/32 characters/);
    expect(() => recoveryUnlockKeys(key.slice(0, -1) + 'U')).toThrow(/never used/);
  });

  it('derive independent keys for each purpose', () => {
    const keys = accountKeys(newAccountKey());
    const all = [keys.vaultKey, keys.filesKey, keys.localKey, keys.accountSign.priv].map(b64);
    expect(new Set(all).size).toBe(4);
    expect(accountKeys(keys.ak).vaultKey).toEqual(keys.vaultKey);
  });

  it('certify devices so a server cannot add one of its own', () => {
    const alice = accountKeys(newAccountKey());
    const mallory = accountKeys(newAccountKey());
    const device = newDevice(alice, 'Laptop');
    const args = [device.id, unb64(device.ikSign.pub), unb64(device.ikDh.pub), unb64(device.cert)] as const;
    expect(verifyDevice(alice.accountSign.pub, ...args)).toBe(true);
    expect(verifyDevice(mallory.accountSign.pub, ...args)).toBe(false);
    expect(verifyDevice(alice.accountSign.pub, 'other-device', args[1], args[2], args[3])).toBe(false);
    expect(verifySignedPrekey(args[1], unb64(device.spk.pub), unb64(device.spk.sig))).toBe(true);
    expect(verifySignedPrekey(args[1], random(32), unb64(device.spk.sig))).toBe(false);
  });

  it('give both people the same safety number', async () => {
    const a = random(32);
    const b = random(32);
    const n = await safetyNumber(a, b);
    expect(n).toMatch(/^(\d{5} ){5}\d{5}$/);
    expect(await safetyNumber(b, a)).toBe(n);
    expect(await safetyNumber(a, random(32))).not.toBe(n);
  });
});

describe('file encryption', () => {
  it('encrypts chunks that cannot be moved, truncated or altered', async () => {
    const keys = fileKeys(newFileKey());
    const key = await importChunkKey(keys.chunkKeyRaw);
    const data = random(5000);
    const c0 = await encryptChunk(key, 0, false, 0, data);
    expect(c0.length).toBe(data.length + 1 + 16);
    const back = await decryptChunk(key, 0, false, c0);
    expect(back.flag).toBe(0);
    expect(back.data).toEqual(data);

    // Wrong position, wrong "last" marker, wrong key, flipped bit.
    await expect(decryptChunk(key, 1, false, c0)).rejects.toThrow(/damaged/);
    await expect(decryptChunk(key, 0, true, c0)).rejects.toThrow(/damaged/);
    const other = await importChunkKey(fileKeys(newFileKey()).chunkKeyRaw);
    await expect(decryptChunk(other, 0, false, c0)).rejects.toThrow(/damaged/);
    const bad = c0.slice();
    bad[100] ^= 0x40;
    await expect(decryptChunk(key, 0, false, bad)).rejects.toThrow(/damaged/);
  });

  it('derives a capability the server can check without learning the key', () => {
    const fileKey = newFileKey();
    const keys = fileKeys(fileKey);
    expect(keys.capHash).toMatch(/^[0-9a-f]{64}$/);
    expect(fileKeys(fileKey).cap).toBe(keys.cap);
    expect(fileKeys(newFileKey()).cap).not.toBe(keys.cap);
    expect(keys.cap).not.toBe(b64(fileKey));
  });

  it('seals the manifest and refuses one that does not add up', () => {
    const keys = fileKeys(newFileKey());
    const manifest = {
      v: 1 as const,
      name: 'résumé.pdf',
      size: CHUNK_SIZE * 2 + 5,
      type: 'application/pdf',
      modified: 1765000000000,
      chunkSize: CHUNK_SIZE,
      chunks: 3,
    };
    expect(openManifest(keys.metaKey, sealManifest(keys.metaKey, manifest))).toEqual(manifest);
    expect(() => openManifest(fileKeys(newFileKey()).metaKey, sealManifest(keys.metaKey, manifest))).toThrow();
    expect(() => openManifest(keys.metaKey, sealManifest(keys.metaKey, { ...manifest, chunks: 2 }))).toThrow(
      /cannot read/,
    );
    expect(chunkCount(0)).toBe(1);
    expect(chunkCount(CHUNK_SIZE)).toBe(1);
    expect(chunkCount(CHUNK_SIZE + 1)).toBe(2);
  });

  it('wraps file keys for the owner and encodes share links', () => {
    const filesKey = random(32);
    const fileKey = newFileKey();
    expect(unwrapFileKey(filesKey, wrapFileKey(filesKey, fileKey))).toEqual(fileKey);
    const id = '0123456789abcdef0123456789abcdef';
    const share = decodeShare(encodeShare(id, fileKey));
    expect(share?.id).toBe(id);
    expect(share?.fileKey).toEqual(fileKey);
    expect(decodeShare('nonsense')).toBeNull();
    expect(decodeShare(`../../etc/passwd.${b64(fileKey)}`)).toBeNull();
  });
});

describe('compression', () => {
  it('shrinks text and leaves random data alone', async () => {
    const text = utf8('All work and no play makes Jack a dull boy.\n'.repeat(20000));
    const packed = await pack(text);
    expect(packed.compressed).toBe(true);
    expect(packed.data.length).toBeLessThan(text.length / 50);
    expect(await unpack(packed.data, text.length)).toEqual(text);

    const noise = concat(...Array.from({ length: 16 }, () => random(65536)));
    const kept = await pack(noise);
    expect(kept.compressed).toBe(false);
    expect(kept.data).toBe(noise);
  });

  it('refuses a frame that claims a different size before expanding it', async () => {
    const text = utf8('abc'.repeat(5000));
    const packed = await pack(text);
    expect(declaredSize(packed.data)).toBe(text.length);
    await expect(unpack(packed.data, text.length + 1)).rejects.toThrow(/wrong size/);
    await expect(unpack(random(64), 64)).rejects.toThrow(/wrong size/);
  });
});
