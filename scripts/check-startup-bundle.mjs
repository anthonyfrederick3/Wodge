#!/usr/bin/env node
/**
 * Run the startup-bundle check against a real build.
 *
 * The logic lives in `startup-bundle.mjs` and is tested against manifests that were
 * never built, because a check that could only run after `npm run build` could not
 * be shown to fail when it should.
 *
 * Reports the mode it is in. A subject absent from the build entirely passes — that
 * is the strongest form of "not in startup" — but it is PRINTED, so a pass that
 * became vacuous because the wiring was removed is visible rather than silent.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { LAZY_ONLY, STARTUP_BUDGET, eagerFiles, offenders, presence } from "./startup-bundle.mjs";

const DIST = "dist";
const MANIFEST = join(DIST, ".vite", "manifest.json");

const read = (file) => {
  try {
    return readFileSync(join(DIST, file), "utf8");
  } catch {
    // A file named in the manifest but absent from disk. Not this check's business.
    return undefined;
  }
};

let manifest;
try {
  manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
} catch {
  console.error(`No build manifest at ${MANIFEST}. Run \`npm run build\` first.`);
  process.exit(1);
}

const eager = eagerFiles(manifest);
console.log(`Startup fetches ${String(eager.length)} file(s):`);
let jsGzip = 0;
let cssGzip = 0;
for (const file of eager) {
  const content = read(file);
  const gzip = content === undefined ? 0 : gzipSync(content).length;
  if (file.endsWith(".js")) jsGzip += gzip;
  if (file.endsWith(".css")) cssGzip += gzip;
  console.log(`  ${file}  (${String(gzip)} B gzip)`);
}

console.log(
  `Startup weight: JS ${String(jsGzip)} B gzip (budget ${String(STARTUP_BUDGET.jsGzipBytes)}), ` +
    `CSS ${String(cssGzip)} B gzip (budget ${String(STARTUP_BUDGET.cssGzipBytes)}).`,
);
let overBudget = false;
if (jsGzip > STARTUP_BUDGET.jsGzipBytes) {
  console.error(
    "Startup JS exceeds the byte budget — see STARTUP_BUDGET in scripts/startup-bundle.mjs.",
  );
  overBudget = true;
}
if (cssGzip > STARTUP_BUDGET.cssGzipBytes) {
  console.error(
    "Startup CSS exceeds the byte budget — see STARTUP_BUDGET in scripts/startup-bundle.mjs.",
  );
  overBudget = true;
}

for (const { name, inBuild } of presence(manifest, read, LAZY_ONLY)) {
  console.log(
    inBuild
      ? `${name}: in the build, and must stay out of startup.`
      : `${name}: not in the build at all — nothing imports it yet.`,
  );
}

const found = offenders(manifest, read, LAZY_ONLY);
if (found.length > 0) {
  console.error("\nThese belong in a chunk nobody fetches until they open a board:");
  for (const { file, name } of found) console.error(`  ${name} is in ${file}`);
  console.error(
    "\nA static import somewhere in the graph pulled it into startup. Load it with a" +
      " dynamic import instead — see packages/engine-jam/src/load-surface.ts.",
  );
  process.exit(1);
}
if (overBudget) process.exit(1);

console.log("\nNothing lazy-only is in the startup path, and startup is within budget.");
