// The UI reaches the backend only through the client contract.

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const app = resolve(__dirname, '../src/app');
/** Deployment settings are read before there is a client. */
const ALLOWED = /\/lib\/config$/;

it('nothing in src/app imports src/lib or talks to the network', () => {
  const found: string[] = [];
  for (const name of readdirSync(app, { recursive: true }) as string[]) {
    if (!name.endsWith('.ts')) continue;
    const source = readFileSync(join(app, name), 'utf8');
    for (const [, path] of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      if (/\/lib\//.test(path) && !ALLOWED.test(path)) found.push(`${name} imports ${path}`);
      if (/\/client\/web$/.test(path) && name !== 'main.ts') found.push(`${name} imports ${path}`);
    }
    if (/\bfetch\(|new WebSocket\(/.test(source)) found.push(`${name} opens a connection`);
  }
  expect(found).toEqual([]);
});
