import { createServer } from "node:http";
import { parseConfig } from "./config.js";
import { createLookup } from "./external-ids.js";
import { createCallerAuth } from "./auth.js";
import { createHandler } from "./server.js";

/**
 * Process entry: configuration from the environment, then the listener.
 *
 * Dev convenience only: `.env.dev` is read when present and NEVER overrides real
 * environment. Production passes real env; the file is gitignored because it
 * holds a Synapse admin token.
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
    // No file: production, or dev before setup — parseConfig says what is missing.
  }
};

/** Fixed-window per-MXID limiter. Bulk enumeration should be loud and slow. */
const createLimiter = (perMinute: number) => {
  const seen = new Map<string, { count: number; window: number }>();
  return (key: string): boolean => {
    const window = Math.floor(Date.now() / 60_000);
    const entry = seen.get(key);
    if (entry === undefined || entry.window !== window) {
      seen.set(key, { count: 1, window });
      if (seen.size > 10_000) for (const [k, v] of seen) if (v.window !== window) seen.delete(k);
      return true;
    }
    entry.count += 1;
    return entry.count <= perMinute;
  };
};

const main = async (): Promise<void> => {
  await loadDevEnv();
  let config;
  try {
    config = parseConfig(process.env);
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
  const handler = createHandler({
    lookup: createLookup({
      homeserver: config.homeserver,
      adminToken: config.adminToken,
      authProvider: config.authProvider,
      issuer: config.issuer,
    }),
    authorised: createCallerAuth(config.callerKey),
    limiter: createLimiter(60),
    // Structured, and subject-free by construction — `event` carries only the
    // MXID asked about and how it went (spec invariant 7.12).
    audit: (event) => {
      console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
    },
  });
  createServer((req, res) => {
    void handler(req, res);
  }).listen(config.port, () => {
    console.log(`identity-link listening on :${config.port} (provider ${config.authProvider})`);
  });
};

void main();
