import { Pool } from "pg";
import { boardPowerLevelsFrom } from "./board-power-levels.js";
import { migrate } from "./migrate.js";
import { start } from "./server.js";

/**
 * The process entry: configuration from the environment, migrations BEFORE the
 * listener, then the server.
 *
 * Migrations first is Task 18's rule, not a nicety: adding a service and a
 * database creates no tables, and the first store call against an empty schema
 * is where that shows up — as a failed write on a live socket rather than a
 * refused start an operator sees immediately. A migration failure exits.
 */

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    console.error(`${name} is required`);
    process.exit(1);
  }
  return value;
};

/**
 * Dev convenience only: `.env.dev` (written by `scripts/matrix-dev.sh
 * jam-sync-setup`) is read when present and NEVER overrides real environment.
 * Production passes real env; the file is gitignored because it holds a token.
 */
const loadDevEnv = async (): Promise<void> => {
  try {
    const { readFileSync } = await import("node:fs");
    const raw = readFileSync(new URL("../.env.dev", import.meta.url), "utf8");
    for (const line of raw.split("\n")) {
      const at = line.indexOf("=");
      if (at <= 0 || line.startsWith("#")) continue;
      const key = line.slice(0, at).trim();
      if (process.env[key] === undefined) process.env[key] = line.slice(at + 1).trim();
    }
  } catch {
    // No file: production, or dev before setup — required() says what is missing.
  }
};

const main = async (): Promise<void> => {
  await loadDevEnv();
  const databaseUrl = required("DATABASE_URL");
  const homeserverUrl = required("JAM_SYNC_HOMESERVER_URL");
  const serviceToken = required("JAM_SYNC_SERVICE_TOKEN");
  const port = Number(process.env.PORT ?? "8787");
  const capabilities = boardPowerLevelsFrom(process.env);

  const migrations = new Pool({ connectionString: databaseUrl });
  const applied = await migrate(migrations, new URL("../migrations", import.meta.url).pathname);
  await migrations.end();
  console.info(
    applied.length > 0 ? `Migrations applied: ${applied.join(", ")}` : "Schema up to date",
  );

  const server = await start({
    port,
    homeserverUrl,
    serviceToken,
    databaseUrl,
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(process.env.JAM_SYNC_TICKET_TTL_MS === undefined
      ? {}
      : { ticketTtlMs: Number(process.env.JAM_SYNC_TICKET_TTL_MS) }),
    ...(process.env.JAM_SYNC_ACL_TTL_MS === undefined
      ? {}
      : { aclTtlMs: Number(process.env.JAM_SYNC_ACL_TTL_MS) }),
  });
  console.info(`jam-sync listening on :${String(port)}`);

  // A recreate rollout SIGTERMs the old instance; closing the listener lets
  // in-flight writes finish and clients reconnect to the replacement.
  process.on("SIGTERM", () => {
    void server.close().then(() => process.exit(0));
  });
};

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
