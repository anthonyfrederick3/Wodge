// Compress the built site once, at build time. The server then sends the
// .br or .gz file as is, instead of compressing on every request.

import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const TEXT = /\.(html|js|mjs|css|svg|json|txt|xml|map|webmanifest)$/;

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

let files = 0;
let raw = 0;
let packed = 0;
for await (const path of walk(dist)) {
  if (!TEXT.test(path)) continue;
  const data = await readFile(path);
  if (data.length < 512) continue;
  const [br, zipped] = await Promise.all([
    brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }),
    gz(data, { level: 9 }),
  ]);
  await Promise.all([writeFile(`${path}.br`, br), writeFile(`${path}.gz`, zipped)]);
  files += 1;
  raw += (await stat(path)).size;
  packed += br.length;
}
console.log(`precompressed ${files} files: ${(raw / 1024).toFixed(0)} KB -> ${(packed / 1024).toFixed(0)} KB (brotli)`);
