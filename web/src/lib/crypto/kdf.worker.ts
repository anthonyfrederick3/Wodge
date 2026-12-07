// Argon2id runs here so the page keeps painting while a passphrase is stretched.

import { argon2id } from 'hash-wasm';

interface Request {
  id: number;
  warm?: boolean;
  passphrase?: string;
  params?: { m: number; t: number; p: number; salt: string };
}

function unb64(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

self.onmessage = async (e: MessageEvent<Request>) => {
  const { id, warm, passphrase, params } = e.data;
  try {
    if (warm) {
      // Compile the WebAssembly module with a tiny run, ahead of the real one.
      await argon2id({
        password: 'warm',
        salt: new Uint8Array(16),
        memorySize: 64,
        iterations: 1,
        parallelism: 1,
        hashLength: 32,
        outputType: 'binary',
      });
      return;
    }
    const key = await argon2id({
      password: passphrase!.normalize('NFKC'),
      salt: unb64(params!.salt),
      memorySize: params!.m,
      iterations: params!.t,
      parallelism: params!.p,
      hashLength: 32,
      outputType: 'binary',
    });
    self.postMessage({ id, key });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
