// Zstandard, compiled to WebAssembly, applied one chunk at a time.
//
// Compression happens before encryption because ciphertext does not compress.
// Level 3 is zstd's default: on text-like data it removes most of the bytes at
// several hundred MB/s, which is faster than most uplinks. Data that is
// already compressed (photos, video, archives) gains nothing, so a quick probe
// on the start of each chunk decides whether to bother.

import type { Bytes } from './bytes';

interface Codec {
  compress(data: Bytes, level?: number): Bytes;
  decompress(data: Bytes): Bytes;
}

let codec: Promise<Codec> | null = null;

export function loadZstd(): Promise<Codec> {
  codec ??= import('@hpcc-js/wasm-zstd').then((m) => m.Zstd.load());
  return codec;
}

const LEVEL = 3;
const PROBE = 64 * 1024;
/** Keep the compressed form only if it saves at least this share of the bytes. */
const WORTH_IT = 0.95;

export interface Packed {
  compressed: boolean;
  data: Bytes;
}

export async function pack(data: Bytes): Promise<Packed> {
  if (data.length < 256) return { compressed: false, data };
  const zstd = await loadZstd();
  if (data.length > PROBE * 4) {
    const sample = zstd.compress(data.subarray(0, PROBE), 1);
    if (sample.length > PROBE * WORTH_IT) return { compressed: false, data };
  }
  const out = zstd.compress(data, LEVEL);
  if (out.length > data.length * WORTH_IT) return { compressed: false, data };
  return { compressed: true, data: out };
}

/**
 * The size a zstd frame says it will expand to, read from its header.
 * https://datatracker.ietf.org/doc/html/rfc8878#section-3.1.1
 */
export function declaredSize(frame: Bytes): number | null {
  if (frame.length < 6) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (view.getUint32(0, true) !== 0xfd2fb528) return null;
  const descriptor = frame[4];
  const sizeFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const dictFlag = descriptor & 3;
  let offset = 5 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][dictFlag];
  const width = sizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << sizeFlag;
  if (width === 0 || frame.length < offset + width) return null;
  if (width === 1) return frame[offset];
  if (width === 2) return view.getUint16(offset, true) + 256;
  if (width === 4) return view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  return high > 0x1fffff ? Number.MAX_SAFE_INTEGER : high * 2 ** 32 + view.getUint32(offset, true);
}

/**
 * Expand one chunk. `expected` is the exact size the chunk must have; a frame
 * that claims anything else is rejected before any memory is allocated for it.
 */
export async function unpack(data: Bytes, expected: number): Promise<Bytes> {
  if (declaredSize(data) !== expected) throw new Error('compressed chunk has the wrong size');
  const out = (await loadZstd()).decompress(data);
  if (out.length !== expected) throw new Error('compressed chunk has the wrong size');
  return out;
}
