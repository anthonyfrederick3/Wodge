// A file worker: compresses, encrypts and transfers chunks off the main
// thread, so the page stays at 60 frames per second during a large upload.

import { loadZstd } from './compress';
import { type ChunkTask, forgetJob, runChunk } from './filepipe';

type Incoming =
  | { t: 'run'; id: number; task: ChunkTask }
  | { t: 'cancel'; job: number }
  | { t: 'warm' };

const running = new Map<number, { job: number; abort: AbortController }>();

self.onmessage = async (e: MessageEvent<Incoming>) => {
  const msg = e.data;
  if (msg.t === 'warm') {
    void loadZstd();
    return;
  }
  if (msg.t === 'cancel') {
    for (const r of running.values()) if (r.job === msg.job) r.abort.abort();
    forgetJob(msg.job);
    return;
  }
  const abort = new AbortController();
  running.set(msg.id, { job: msg.task.job, abort });
  try {
    const result = await runChunk(msg.task, abort.signal);
    const data = result.data;
    if (data) {
      // Hand the plaintext to the page without copying it.
      const buffer = data.buffer as ArrayBuffer;
      (self as unknown as Worker).postMessage(
        { id: msg.id, ok: true, result: { ...result, data: undefined }, buffer, offset: data.byteOffset, length: data.byteLength },
        [buffer],
      );
    } else {
      self.postMessage({ id: msg.id, ok: true, result });
    }
  } catch (err) {
    const e = err as Error & { status?: number };
    self.postMessage({ id: msg.id, ok: false, name: e.name, message: e.message, status: e.status ?? 0 });
  } finally {
    running.delete(msg.id);
  }
};
