#!/usr/bin/env node
// Per-file coverage floor (audit-3 A9).
//
// vitest's aggregate thresholds (80% lines/branches/functions/statements in vite.config.ts)
// are averages, so a single near-0%-covered live file hides behind a high overall number
// (verified: a 45% glob floor did NOT fail a 38%-covered file, and `perFile: true` would
// instead demand the full 80% of EVERY file). This complements the aggregate gate with a low
// per-file floor whose only job is to stop a live runtime file from shipping ~untested.
//
// Reads coverage/coverage-final.json (the `json` reporter must be enabled in vite.config.ts).
// Files with no statements (types-only) are skipped; the coverage `exclude` list already keeps
// genuinely runtime-free files (dtos, ambient .d.ts, admin-helpers) out of the report.

import { readFileSync } from "node:fs";

const FLOOR = 40; // percent of statements; catches ~0% files without demanding the 80% aggregate
const REPORT = "coverage/coverage-final.json";

let coverage;
try {
  coverage = JSON.parse(readFileSync(REPORT, "utf8"));
} catch {
  console.error(`[coverage-floor] ${REPORT} not found — run \`npm run test:coverage\` first.`);
  process.exit(1);
}

const offenders = [];
for (const [file, data] of Object.entries(coverage)) {
  const statements = data.s ?? {};
  const total = Object.keys(statements).length;
  if (total === 0) continue; // nothing executable to cover
  const covered = Object.values(statements).filter((hits) => hits > 0).length;
  const pct = (covered / total) * 100;
  if (pct < FLOOR) {
    offenders.push({ file: file.replace(`${process.cwd()}/`, ""), pct, total });
  }
}

if (offenders.length > 0) {
  offenders.sort((a, b) => a.pct - b.pct);
  console.error(`[coverage-floor] ${offenders.length} file(s) below the ${FLOOR}% per-file floor:`);
  for (const o of offenders) {
    console.error(
      `  ${o.pct.toFixed(1).padStart(6)}%  (${String(o.total).padStart(4)} stmts)  ${o.file}`,
    );
  }
  console.error(
    `\nThe aggregate 80% gate can mask a near-0% live file behind the average.\n` +
      `Add tests, or — if the file is genuinely runtime-free — exclude it in vite.config.ts (coverage.exclude).`,
  );
  process.exit(1);
}

console.log(`[coverage-floor] OK — every covered file is >= ${FLOOR}% statements.`);
