import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Queryable } from "./store.js";

/**
 * Migrations run BEFORE the listener (jam-sync's rule): adding a service and a
 * database creates no tables, and the first query against an empty schema would
 * otherwise surface as a failed write on a live request rather than a refused
 * start an operator sees immediately.
 */
export async function migrate(db: Queryable): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/ and src/ are both one level below the package root.
  const dir = join(here, "..", "migrations");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    await db.query(readFileSync(join(dir, file), "utf8"));
  }
}
