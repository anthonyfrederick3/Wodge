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
import {
  APP_ENTRY,
  LAZY_ONLY,
  STARTUP_BUDGET,
  eagerFiles,
  offenders,
  presence,
} from "./startup-bundle.mjs";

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

const weigh = (files, label) => {
  console.log(`${label} fetches ${String(files.length)} file(s):`);
  let jsGzip = 0;
  let cssGzip = 0;
  for (const file of files) {
    const content = read(file);
    const gzip = content === undefined ? 0 : gzipSync(content).length;
    if (file.endsWith(".js")) jsGzip += gzip;
    if (file.endsWith(".css")) cssGzip += gzip;
    console.log(`  ${file}  (${String(gzip)} B gzip)`);
  }
  return { jsGzip, cssGzip };
};

// The budget is what a visitor pays to OPEN THE APP, so it walks the app entry
// alone. The build emits other entry documents — workspace-host.html is fetched
// into an iframe only once someone opens a workspace doc — and charging their
// bytes here failed the budget on bytes nobody downloads.
const eager = eagerFiles(manifest, APP_ENTRY);
if (eager.length === 0) {
  console.error(`No ${APP_ENTRY} in the build manifest — the app entry is what the budget covers.`);
  process.exit(1);
}
const { jsGzip, cssGzip } = weigh(eager, "Startup");

// Every other document, weighed but NOT budgeted, so a second entry cannot grow
// unnoticed just because it is off the app's critical path.
const appEager = new Set(eager);
for (const key of Object.keys(manifest)) {
  if (key === APP_ENTRY || manifest[key]?.isEntry !== true) continue;
  const own = eagerFiles(manifest, key).filter((file) => !appEager.has(file));
  console.log("");
  weigh(own, `${key} (separate document, not in the app's startup)`);
}
console.log("");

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
