// Checks the built site in dist/ (issue #53). Run after `npm run build`.
//
//   * No inline scripts: the server's Content-Security-Policy blocks them, so
//     one would break a page silently. (theme.js is loaded by src, not inline.)
//   * No source maps or sourceMappingURL comments shipped to browsers.
//   * No development-only code: the Vite client, test runners, Node built-ins.
//   * Size budgets for JavaScript, compressed with brotli as served. They catch
//     a large accidental import; raise them deliberately when a screen grows.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';

const dist = new URL('../dist/', import.meta.url).pathname;
const KB = 1024;
const BUDGET_PER_FILE = 160 * KB;
const BUDGET_TOTAL = 900 * KB;
const FORBIDDEN = [
  ['/@vite/client', 'the Vite dev client'],
  ['vitest', 'the test runner'],
  ['from"node:', 'a Node built-in import'],
  ["from'node:", 'a Node built-in import'],
];

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else files.push(path);
  }
})(dist);

const problems = [];
const sizes = [];

for (const path of files) {
  const rel = relative(dist, path);
  if (/\.(br|gz)$/.test(rel)) continue;
  if (rel.endsWith('.map')) problems.push(`${rel}: source map in the build`);

  if (rel.endsWith('.html')) {
    const html = readFileSync(path, 'utf8');
    for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
      if (!/\bsrc=/i.test(tag) && !/type=["']?application\/(ld\+)?json/i.test(tag)) {
        problems.push(`${rel}: inline <script> (blocked by the Content-Security-Policy)`);
      }
    }
    if (/\son[a-z]+\s*=\s*["']/i.test(html.replace(/<script[\s\S]*?<\/script>/gi, ''))) {
      problems.push(`${rel}: inline event handler attribute (blocked by the Content-Security-Policy)`);
    }
  }

  if (/\.(m?js)$/.test(rel)) {
    const code = readFileSync(path);
    const text = code.toString('utf8');
    if (/\/[/*][#@] sourceMappingURL=/.test(text)) problems.push(`${rel}: sourceMappingURL comment`);
    for (const [needle, what] of FORBIDDEN) if (text.includes(needle)) problems.push(`${rel}: contains ${what} (${needle})`);
    const br = brotliCompressSync(code, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    sizes.push([rel, br]);
    if (br > BUDGET_PER_FILE) problems.push(`${rel}: ${(br / KB).toFixed(1)} KB brotli, over the ${BUDGET_PER_FILE / KB} KB per-file budget`);
  }
}

const total = sizes.reduce((sum, [, n]) => sum + n, 0);
if (total > BUDGET_TOTAL) problems.push(`all JavaScript: ${(total / KB).toFixed(1)} KB brotli, over the ${BUDGET_TOTAL / KB} KB budget`);

sizes.sort((a, b) => b[1] - a[1]);
console.log(`JavaScript (brotli): ${(total / KB).toFixed(1)} KB in ${sizes.length} files. Largest:`);
for (const [rel, n] of sizes.slice(0, 8)) console.log(`  ${(n / KB).toFixed(1).padStart(7)} KB  ${rel}`);

if (problems.length) {
  console.error(`\nBundle check failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('\nBundle check passed.');
