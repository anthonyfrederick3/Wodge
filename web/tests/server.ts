// Start the real server binary for a test file. Build it first:
// `cargo build --release`.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(__dirname, '../..');
const binary = ['release', 'debug'].map((p) => join(root, 'target', p, 'astronote-server')).find(existsSync);

function freePort(): Promise<number> {
  return new Promise((done) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

export interface TestServer {
  base: string;
  dataDir: string;
  stop(): void;
}

/** In development mode the server sets itself up; otherwise it starts without a key. */
export async function startServer({ dev = true } = {}): Promise<TestServer> {
  if (!binary) throw new Error('server binary not found: run `cargo build --release` first');
  const dataDir = mkdtempSync(join(tmpdir(), 'astronote-e2e-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(binary, [], {
    env: { ...process.env, ASTRONOTE_ADDR: `127.0.0.1:${port}`, ASTRONOTE_DATA: dataDir, ASTRONOTE_DEV: dev ? '1' : '0', ASTRONOTE_WEB: join(dataDir, 'none') },
    stdio: 'ignore',
  });
  const stop = () => {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
  };
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${base}/v1/sys/health`)).ok) return { base, dataDir, stop };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  stop();
  throw new Error('server did not start');
}

export async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const unique = (name: string) => `${name}-${Math.random().toString(36).slice(2, 8)}`;
