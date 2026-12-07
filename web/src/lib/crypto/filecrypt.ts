// The encrypted file format.
//
// A file is cut into fixed-size chunks. Each chunk is compressed if that
// helps, then encrypted on its own, so chunks can be processed and uploaded
// in parallel, retried one at a time, and decrypted without holding the whole
// file in memory.
//
//   file key (random, 256 bit)
//     |-- HKDF "chunks" -> AES-256-GCM key for chunk data (WebCrypto, native speed)
//     |-- HKDF "meta"   -> XChaCha20-Poly1305 key for the manifest
//     `-- HKDF "cap"    -> download capability; the server stores its SHA-256
//
//   chunk     = AES-GCM(chunk key, nonce = 0 || index || last, flag || data)
//   flag      = 0 stored as is, 1 compressed with Zstandard
//   manifest  = name, size, type, chunk size and count, sealed with the meta key
//
// The chunk index and a "this is the last chunk" bit are part of the nonce, so
// chunks cannot be reordered, swapped between positions or cut off the end
// without failing authentication. A file key is used for one file only, which
// makes a counter nonce safe.

import { type Bytes, b64, concat, fromUtf8, hex, random, u32, unb64, utf8 } from '../bytes';
import { CryptoError, derive, digest, open, seal } from './primitives';

export const CHUNK_SIZE = 4 * 1024 * 1024;
export const FLAG_STORED = 0;
export const FLAG_ZSTD = 1;

const CHUNK_AAD = utf8('airlock/v1/chunk');
const META_AAD = utf8('airlock/v1/manifest');
const WRAP_AAD = utf8('airlock/v1/file-key');

export interface Manifest {
  v: 1;
  name: string;
  size: number;
  type: string;
  modified: number;
  chunkSize: number;
  chunks: number;
}

export interface FileKeys {
  /** Raw bytes of the chunk key, for handing to a worker. */
  chunkKeyRaw: Bytes;
  metaKey: Bytes;
  /** Proves to the server that the caller holds the file key. */
  cap: string;
  capHash: string;
}

export const newFileKey = (): Bytes => random(32);

export function fileKeys(fileKey: Bytes): FileKeys {
  const cap = derive(fileKey, 'airlock/v1/file/cap');
  return {
    chunkKeyRaw: derive(fileKey, 'airlock/v1/file/chunks'),
    metaKey: derive(fileKey, 'airlock/v1/file/meta'),
    cap: b64(cap),
    capHash: hex(digest(cap)),
  };
}

export function importChunkKey(raw: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function chunkCount(size: number, chunkSize = CHUNK_SIZE): number {
  return Math.max(1, Math.ceil(size / chunkSize));
}

function chunkNonce(index: number, last: boolean): Bytes {
  return concat(u32(0), u32(index), u32(last ? 1 : 0));
}

export async function encryptChunk(
  key: CryptoKey,
  index: number,
  last: boolean,
  flag: number,
  data: Bytes,
): Promise<Bytes> {
  const plain = new Uint8Array(data.length + 1);
  plain[0] = flag;
  plain.set(data, 1);
  const out = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: chunkNonce(index, last) as BufferSource, additionalData: CHUNK_AAD as BufferSource },
    key,
    plain,
  );
  return new Uint8Array(out);
}

export async function decryptChunk(
  key: CryptoKey,
  index: number,
  last: boolean,
  data: Bytes,
): Promise<{ flag: number; data: Bytes }> {
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: chunkNonce(index, last) as BufferSource, additionalData: CHUNK_AAD as BufferSource },
      key,
      data as BufferSource,
    );
  } catch {
    throw new CryptoError(`Part ${index + 1} of the file is damaged or was tampered with.`);
  }
  const bytes = new Uint8Array(plain);
  if (bytes.length < 1) throw new CryptoError('empty chunk');
  return { flag: bytes[0], data: bytes.subarray(1) };
}

export function sealManifest(metaKey: Bytes, manifest: Manifest): string {
  return b64(seal(metaKey, utf8(JSON.stringify(manifest)), META_AAD));
}

export function openManifest(metaKey: Bytes, sealed: string): Manifest {
  const m = JSON.parse(fromUtf8(open(metaKey, unb64(sealed), META_AAD))) as Manifest;
  const sane =
    m.v === 1 &&
    typeof m.name === 'string' &&
    Number.isSafeInteger(m.size) &&
    m.size >= 0 &&
    Number.isInteger(m.chunkSize) &&
    m.chunkSize > 0 &&
    m.chunkSize <= 64 * 1024 * 1024 &&
    m.chunks === chunkCount(m.size, m.chunkSize);
  if (!sane) throw new CryptoError('This file has a manifest this version cannot read.');
  return m;
}

/** The owner's copy of the file key, stored next to the file. */
export const wrapFileKey = (filesKey: Bytes, fileKey: Bytes): string => b64(seal(filesKey, fileKey, WRAP_AAD));

export function unwrapFileKey(filesKey: Bytes, wrapped: string): Bytes {
  return open(filesKey, unb64(wrapped), WRAP_AAD);
}

/** `<id>.<key>`: everything someone needs to fetch and decrypt a file. */
export const encodeShare = (id: string, fileKey: Bytes): string => `${id}.${b64(fileKey)}`;

export function decodeShare(text: string): { id: string; fileKey: Bytes } | null {
  const m = /^([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/.exec(text.trim());
  if (!m) return null;
  return { id: m[1], fileKey: unb64(m[2]) };
}
