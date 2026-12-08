import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";

/**
 * Apply every migration exactly once, in name order.
 *
 * Names are the ordering, which is why they are numbered. Each file runs in its
 * own transaction with an advisory lock held, so two instances deploying at once
 * — the recreate-rollout overlap this service explicitly supports — do not race
 * each other into half-applied schema.
 */
const MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`;

export const migrate = async (pool: Pool, directory: string): Promise<string[]> => {
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    // One lock for the whole run: interleaving two instances' migrations is the
    // failure being prevented, not slow deploys.
    await client.query("SELECT pg_advisory_lock(727272)");
    await client.query(MIGRATIONS_TABLE);
    const files = readdirSync(directory)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    for (const name of files) {
      const seen = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
      if ((seen.rowCount ?? 0) > 0) continue;
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(join(directory, name), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        applied.push(name);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(727272)");
    client.release();
  }
  return applied;
};

// Run directly: `npm run migrate` with DATABASE_URL set.
if (process.argv[1]?.endsWith("migrate.js")) {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }
  const pool = new Pool({ connectionString: url });
  migrate(pool, new URL("../migrations", import.meta.url).pathname)
    .then((applied) => {
      console.log(applied.length > 0 ? `Applied: ${applied.join(", ")}` : "Nothing to apply");
      return pool.end();
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });
}
