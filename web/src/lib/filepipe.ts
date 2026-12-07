// One chunk through the pipeline, in either direction. This code runs inside
// the file workers in the browser, and directly on the calling thread where
// workers do not exist (tests).
//
//   up:    slice -> compress (zstd, if it helps) -> encrypt (AES-256-GCM) -> PUT
//   down:  GET -> decrypt -> expand -> hand back

import { pack, unpack } from './compress';
import { FLAG_STORED, FLAG_ZSTD, decryptChunk, encryptChunk, importChunkKey } from './crypto/filecrypt';

export interface ChunkTask {
  op: 'up' | 'down';
  /** Identifies the transfer, so every chunk of it can be cancelled at once. */
  job: number;
  url: string;
  token: string | null;
  /** Download capability, for files that belong to someone else. */
  cap: string | null;
  keyRaw: Uint8Array;
  index: number;
  last: boolean;
  /** up: the slice of the file to send. */
  blob?: Blob;
  /** down: the exact number of plaintext bytes this chunk must hold. */
  expected?: number;
}

export interface ChunkResult {
  /** Plaintext bytes handled. */
  plain: number;
  /** Bytes on the wire and on the server. */
  stored: number;
  compressed: boolean;
  /** down: the plaintext. */
  data?: Uint8Array;
}

export class TransferError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'TransferError';
  }
}

const importedKeys = new Map<number, { raw: Uint8Array; key: Promise<CryptoKey> }>();

function keyFor(task: ChunkTask): Promise<CryptoKey> {
  let entry = importedKeys.get(task.job);
  if (!entry) {
    entry = { raw: task.keyRaw, key: importChunkKey(task.keyRaw) };
    importedKeys.set(task.job, entry);
    if (importedKeys.size > 32) importedKeys.delete(importedKeys.keys().next().value!);
  }
  return entry.key;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('cancelled', 'AbortError'));
    });
  });

/** Retry on network failures and server errors; give up at once on a refusal. */
async function request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const waits = [300, 1000, 3000];
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal });
      if (res.ok) return res;
      if (res.status < 500 && res.status !== 429) {
        const gone = res.status === 404 || res.status === 401;
        throw new TransferError(gone ? 'This file is no longer available.' : `The server refused part of the file (${res.status}).`, res.status);
      }
      if (attempt >= waits.length) throw new TransferError(`The server failed (${res.status}).`, res.status);
    } catch (e) {
      if (e instanceof TransferError || (e as Error).name === 'AbortError') throw e;
      if (attempt >= waits.length) throw new TransferError('The connection dropped and retrying did not help.', 0);
    }
    await sleep(waits[attempt], signal);
  }
}

function headers(task: ChunkTask): Record<string, string> {
  const h: Record<string, string> = {};
  if (task.token) h.authorization = `Bearer ${task.token}`;
  if (task.cap) h['x-astronote-cap'] = task.cap;
  return h;
}

export async function runChunk(task: ChunkTask, signal?: AbortSignal): Promise<ChunkResult> {
  const key = await keyFor(task);
  if (task.op === 'up') {
    const plain = new Uint8Array(await task.blob!.arrayBuffer());
    const packed = await pack(plain);
    const body = await encryptChunk(key, task.index, task.last, packed.compressed ? FLAG_ZSTD : FLAG_STORED, packed.data);
    await request(task.url, { method: 'PUT', headers: headers(task), body: body as BodyInit }, signal);
    return { plain: plain.length, stored: body.length, compressed: packed.compressed };
  }
  const res = await request(task.url, { headers: headers(task) }, signal);
  const sealed = new Uint8Array(await res.arrayBuffer());
  const opened = await decryptChunk(key, task.index, task.last, sealed);
  const expected = task.expected!;
  let data: Uint8Array;
  if (opened.flag === FLAG_ZSTD) data = await unpack(opened.data, expected);
  else if (opened.flag === FLAG_STORED) data = opened.data;
  else throw new TransferError('This file uses a format this version cannot read.', 0);
  if (data.length !== expected) throw new TransferError('Part of the file has the wrong size.', 0);
  return { plain: data.length, stored: sealed.length, compressed: opened.flag === FLAG_ZSTD, data };
}

export function forgetJob(job: number): void {
  importedKeys.delete(job);
}
