import { readFile } from "node:fs/promises";
import { verifyChain } from "./archive.js";

/**
 * Operator tool: verify an archive file's tamper-evident hash chain.
 *   npm run verify-archive -- <path/to/archive.ndjson>
 * Exit 0 = intact, 1 = tampered/broken, 2 = usage/read error.
 */
const file = process.argv[2];
if (file === undefined) {
  console.error("usage: npm run verify-archive -- <archive.ndjson>");
  process.exit(2);
}

let contents: string;
try {
  contents = await readFile(file, "utf8");
} catch (e) {
  console.error(`could not read ${file}:`, e instanceof Error ? e.message : e);
  process.exit(2);
}

const lines = contents.split("\n");
const count = lines.filter((l) => l.trim() !== "").length;
const result = verifyChain(lines);
if (result.ok) {
  console.log(`OK — ${String(count)} record(s), hash chain intact.`);
  process.exit(0);
}
console.error(
  `TAMPERED — chain breaks at record #${String(result.brokenAt)} (${result.reason ?? "unknown"}).`,
);
process.exit(1);
