// Encrypted files: a personal drive, and transfers to other people.
//
// Upload and download run chunk by chunk through a small pool of workers.
// Memory use is bounded by the pool size, not by the file size.

import { ApiError, api, getBase, getToken } from './api';
import { type Bytes } from './bytes';
import {
  type Manifest,
  CHUNK_SIZE,
  chunkCount,
  encodeShare,
  fileKeys,
  newFileKey,
  openManifest,
  sealManifest,
  unwrapFileKey,
  wrapFileKey,
} from './crypto/filecrypt';
import { type ChunkResult, type ChunkTask, TransferError, forgetJob, runChunk } from './filepipe';
import type { Unlocked } from './session';

// ------------------------------------------------------------------ pool

interface Pending {
  task: ChunkTask;
  resolve: (r: ChunkResult) => void;
  reject: (e: Error) => void;
}

const cancelled = () => new DOMException('cancelled', 'AbortError');

/**
 * Runs chunk tasks, a few at a time. In the browser each slot is a worker;
 * without workers the same code runs on the calling thread.
 */
class Pool {
  readonly size: number;
  private workers: Worker[] = [];
  private free: Worker[] = [];
  private queue: Pending[] = [];
  private active = new Map<number, Pending & { worker: Worker | null; abort?: AbortController }>();
  private seq = 0;
  private inline = typeof Worker === 'undefined';

  constructor() {
    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    this.size = Math.max(2, Math.min(4, cores - 1));
  }

  /** Start the workers and load the compressor before the first file arrives. */
  warm(): void {
    if (this.inline || this.workers.length) return;
    this.spawn().postMessage({ t: 'warm' });
  }

  private spawn(): Worker {
    const worker = new Worker(new URL('./files.worker.ts', import.meta.url), { type: 'module', name: 'astronote-files' });
    worker.onmessage = (e) => this.finish(worker, e.data);
    this.workers.push(worker);
    this.free.push(worker);
    return worker;
  }

  run(task: ChunkTask): Promise<ChunkResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    while (this.queue.length && this.active.size < this.size) {
      const next = this.queue.shift()!;
      const id = ++this.seq;
      if (this.inline) {
        const abort = new AbortController();
        this.active.set(id, { ...next, worker: null, abort });
        runChunk(next.task, abort.signal)
          .then(next.resolve, next.reject)
          .finally(() => {
            this.active.delete(id);
            this.pump();
          });
        continue;
      }
      const worker = this.free.pop() ?? this.spawn();
      this.free = this.free.filter((w) => w !== worker);
      this.active.set(id, { ...next, worker });
      worker.postMessage({ t: 'run', id, task: next.task });
    }
  }

  private finish(worker: Worker, msg: any): void {
    const entry = this.active.get(msg.id);
    if (!entry) return;
    this.active.delete(msg.id);
    this.free.push(worker);
    if (msg.ok) {
      const result: ChunkResult = msg.result;
      if (msg.buffer) result.data = new Uint8Array(msg.buffer, msg.offset, msg.length);
      entry.resolve(result);
    } else if (msg.name === 'AbortError') {
      entry.reject(cancelled());
    } else {
      entry.reject(new TransferError(msg.message, msg.status));
    }
    this.pump();
  }

  /** Drop queued chunks of a transfer and stop the ones in flight. */
  cancel(job: number): void {
    const [mine, rest] = [this.queue.filter((p) => p.task.job === job), this.queue.filter((p) => p.task.job !== job)];
    this.queue = rest;
    for (const p of mine) p.reject(cancelled());
    for (const entry of this.active.values()) if (entry.task.job === job) entry.abort?.abort();
    for (const w of this.workers) w.postMessage({ t: 'cancel', job });
    forgetJob(job);
  }
}

const pool = new Pool();
export const warmFiles = (): void => pool.warm();

// ------------------------------------------------------------- transfers

export interface Transfer {
  id: number;
  kind: 'upload' | 'download';
  name: string;
  size: number;
  /** Plaintext bytes finished. */
  done: number;
  /** Bytes sent or received after compression and encryption. */
  wire: number;
  state: 'active' | 'done' | 'failed' | 'cancelled';
  error?: string;
  started: number;
  finished?: number;
  cancel(): void;
}

export const transfers: Transfer[] = [];
const transferListeners = new Set<() => void>();
let jobSeq = 0;

export function watchTransfers(fn: () => void): () => void {
  transferListeners.add(fn);
  return () => transferListeners.delete(fn);
}

function touch(): void {
  for (const fn of transferListeners) fn();
}

export function clearFinishedTransfers(): void {
  for (let i = transfers.length - 1; i >= 0; i--) if (transfers[i].state !== 'active') transfers.splice(i, 1);
  touch();
}

function track(kind: Transfer['kind'], name: string, size: number): Transfer {
  const id = ++jobSeq;
  const t: Transfer = {
    id,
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
      pool.cancel(id);
      touch();
    },
  };
  transfers.unshift(t);
  touch();
  return t;
}

function settle(t: Transfer, error?: unknown): void {
  t.finished = performance.now();
  if (t.state === 'cancelled') {
    // Keep it as cancelled.
  } else if (error) {
    t.state = 'failed';
    t.error = error instanceof Error ? error.message : String(error);
  } else {
    t.state = 'done';
    t.done = t.size;
  }
  forgetJob(t.id);
  touch();
}

// ------------------------------------------------------------------ files

export interface FileEntry {
  id: string;
  name: string;
  size: number;
  type: string;
  modified: number;
  created: number;
  /** Bytes on the server. */
  stored: number;
  chunks: number;
  chunkSize: number;
  scope: 'drive' | 'transfer';
  /** Anyone with the link can download. */
  link: boolean;
  /** 0, or when the server deletes it. */
  expires: number;
  key: Bytes;
}

/** What is needed to fetch a file: where it is and the key that opens it. */
export interface FileRef {
  id: string;
  key: Bytes;
  /** True for the owner, who is authorised by the session alone. */
  own: boolean;
}

interface Remote {
  id: string;
  state: string;
  scope: 'drive' | 'transfer';
  chunks: number;
  stored: number;
  created: number;
  expires: number;
  link: boolean;
  meta: string;
  wrapped_key: string;
}

function entryFrom(r: Remote, key: Bytes): FileEntry {
  const m = openManifest(fileKeys(key).metaKey, r.meta);
  return {
    id: r.id,
    name: m.name,
    size: m.size,
    type: m.type,
    modified: m.modified,
    created: r.created,
    stored: r.stored,
    chunks: m.chunks,
    chunkSize: m.chunkSize,
    scope: r.scope,
    link: r.link,
    expires: r.expires,
    key,
  };
}

const chunkUrl = (id: string, n: number) => `${getBase()}/v1/files/${id}/chunks/${n}`;

/** Where downloaded chunks go. They may arrive in any order. */
export interface Sink {
  write(index: number, offset: number, data: Uint8Array): Promise<void> | void;
}

/** Collects chunks into a Blob, which the browser may keep on disk. */
export class BlobSink implements Sink {
  private parts: Blob[] = [];
  write(index: number, _offset: number, data: Uint8Array): void {
    this.parts[index] = new Blob([data as BlobPart]);
  }
  blob(type: string): Blob {
    return new Blob(this.parts, { type });
  }
}

async function runAll(t: Transfer, count: number, make: (i: number) => ChunkTask, each: (i: number, r: ChunkResult) => Promise<void> | void) {
  let failure: unknown = null;
  const jobs: Promise<void>[] = [];
  for (let i = 0; i < count; i++) {
    jobs.push(
      pool
        .run(make(i))
        .then(async (r) => {
          await each(i, r);
          t.done += r.plain;
          t.wire += r.stored;
          touch();
        })
        .catch((e) => {
          // The first failure stops the rest of this transfer at once.
          if (failure === null) {
            failure = e ?? new Error('transfer failed');
            pool.cancel(t.id);
          }
        }),
    );
  }
  await Promise.all(jobs);
  if (failure !== null) throw failure;
}

/** Fetch and decrypt a file's manifest. Works for the owner and for capability holders. */
export async function fetchManifest(ref: FileRef, token: string | null = getToken()): Promise<Manifest & { stored: number; expires: number }> {
  const keys = fileKeys(ref.key);
  const r = await api<Remote>('GET', `/files/${ref.id}`, undefined, {
    token,
    headers: ref.own ? {} : { 'x-astronote-cap': keys.cap },
  });
  if (r.state !== 'ready') throw new ApiError(404, 'not_found', 'This file is not complete.');
  return { ...openManifest(keys.metaKey, r.meta), stored: r.stored, expires: r.expires };
}

/** Download and decrypt into `sink`. Resolves when every chunk has been written. */
export async function downloadTo(
  ref: FileRef,
  manifest: Manifest,
  sink: Sink,
  token: string | null = getToken(),
): Promise<Transfer> {
  const keys = fileKeys(ref.key);
  const t = track('download', manifest.name, manifest.size);
  try {
    await runAll(
      t,
      manifest.chunks,
      (i) => ({
        op: 'down',
        job: t.id,
        url: chunkUrl(ref.id, i),
        token,
        cap: ref.own ? null : keys.cap,
        keyRaw: keys.chunkKeyRaw,
        index: i,
        last: i === manifest.chunks - 1,
        expected: i === manifest.chunks - 1 ? manifest.size - manifest.chunkSize * (manifest.chunks - 1) : manifest.chunkSize,
      }),
      (i, r) => sink.write(i, i * manifest.chunkSize, r.data!),
    );
    settle(t);
  } catch (e) {
    settle(t, e);
    throw e;
  }
  return t;
}

export async function downloadBlob(ref: FileRef, manifest: Manifest, token: string | null = getToken()): Promise<Blob> {
  const sink = new BlobSink();
  await downloadTo(ref, manifest, sink, token);
  return sink.blob(manifest.type || 'application/octet-stream');
}

/** Hand a finished download to the browser's download manager. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Files above this size are written straight to disk where the browser allows it. */
const STREAM_ABOVE = 256 * 1024 * 1024;

/**
 * Download a file and save it. Must be called from a click, because large
 * files ask where to save before the first byte arrives.
 */
export async function saveFile(ref: FileRef, manifest: Manifest, token: string | null = getToken()): Promise<void> {
  const picker = (globalThis as any).showSaveFilePicker as undefined | ((o: unknown) => Promise<any>);
  if (picker && manifest.size >= STREAM_ABOVE) {
    let handle: any;
    try {
      handle = await picker({ suggestedName: manifest.name });
    } catch {
      return; // The person closed the dialog.
    }
    const writable = await handle.createWritable();
    try {
      await downloadTo(ref, manifest, { write: (_i, offset, data) => writable.write({ type: 'write', position: offset, data }) }, token);
      await writable.close();
    } catch (e) {
      await writable.abort().catch(() => {});
      throw e;
    }
    return;
  }
  saveBlob(await downloadBlob(ref, manifest, token), manifest.name);
}

export interface UploadOptions {
  /** `transfer` files expire; `drive` files stay until deleted. */
  scope?: 'drive' | 'transfer';
  /** Allow download with the link alone, without an account. */
  link?: boolean;
}

export class Files {
  entries: FileEntry[] = [];
  loaded = false;
  synced = false;
  private listeners = new Set<() => void>();
  private refreshing: Promise<void> | null = null;

  constructor(private u: Unlocked) {}

  watch(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private accept(remotes: Remote[]): void {
    const out: FileEntry[] = [];
    for (const r of remotes) {
      try {
        out.push(entryFrom(r, unwrapFileKey(this.u.keys.filesKey, r.wrapped_key)));
      } catch {
        // A record this account cannot open is not listed.
      }
    }
    this.entries = out.sort((a, b) => b.created - a.created);
  }

  /** Show the list this browser saw last time. No network. */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.accept((await this.u.store.get<Remote[]>('files-cache')) ?? []);
    this.loaded = true;
    this.emit();
  }

  refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        await this.load();
        const res = await api<{ files: Remote[] }>('GET', '/files');
        this.accept(res.files);
        this.synced = true;
        await this.u.store.put('files-cache', res.files);
        this.emit();
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  get(id: string): FileEntry | undefined {
    return this.entries.find((f) => f.id === id);
  }

  usage(): { count: number; size: number; stored: number } {
    let size = 0;
    let stored = 0;
    for (const f of this.entries) {
      size += f.size;
      stored += f.stored;
    }
    return { count: this.entries.length, size, stored };
  }

  /** Compress, encrypt and upload one file. */
  async upload(file: Blob & { name?: string; lastModified?: number }, opts: UploadOptions = {}): Promise<FileEntry> {
    const key = newFileKey();
    const keys = fileKeys(key);
    const manifest: Manifest = {
      v: 1,
      name: file.name || 'untitled',
      size: file.size,
      type: file.type || '',
      modified: file.lastModified ?? Date.now(),
      chunkSize: CHUNK_SIZE,
      chunks: chunkCount(file.size),
    };
    const t = track('upload', manifest.name, manifest.size);
    let id: string | null = null;
    try {
      const created = await api<{ id: string }>('POST', '/files', {
        meta: sealManifest(keys.metaKey, manifest),
        wrapped_key: wrapFileKey(this.u.keys.filesKey, key),
        cap_hash: keys.capHash,
        scope: opts.scope ?? 'drive',
        link: !!opts.link,
      });
      id = created.id;
      if ((t.state as Transfer['state']) === 'cancelled') throw cancelled();
      const token = getToken();
      await runAll(
        t,
        manifest.chunks,
        (i) => ({
          op: 'up',
          job: t.id,
          url: chunkUrl(created.id, i),
          token,
          cap: null,
          keyRaw: keys.chunkKeyRaw,
          index: i,
          last: i === manifest.chunks - 1,
          blob: file.slice(i * CHUNK_SIZE, Math.min(file.size, (i + 1) * CHUNK_SIZE)),
        }),
        () => {},
      );
      const done = await api<Remote>('POST', `/files/${created.id}/complete`, { chunks: manifest.chunks });
      const entry = entryFrom(done, key);
      this.entries = [entry, ...this.entries.filter((f) => f.id !== entry.id)];
      settle(t);
      this.emit();
      void this.refresh().catch(() => {});
      return entry;
    } catch (e) {
      settle(t, e);
      // Do not leave a half-uploaded file behind.
      if (id) void api('DELETE', `/files/${id}`).catch(() => {});
      throw e;
    }
  }

  async remove(id: string): Promise<void> {
    await api('DELETE', `/files/${id}`);
    this.entries = this.entries.filter((f) => f.id !== id);
    this.emit();
    void this.refresh().catch(() => {});
  }

  /** Switch link sharing on or off. Off stops existing links at once. */
  async setLink(id: string, enabled: boolean): Promise<void> {
    const r = await api<Remote>('POST', `/files/${id}/link`, { enabled });
    const entry = this.get(id);
    if (entry) entry.link = r.link;
    this.emit();
  }

  /** The link to give someone. The part after `#` holds the key and never reaches the server. */
  shareLink(entry: FileEntry, origin: string = location.origin): string {
    return `${origin}/get/#${encodeShare(entry.id, entry.key)}`;
  }

  ref(entry: FileEntry): FileRef {
    return { id: entry.id, key: entry.key, own: true };
  }
}
