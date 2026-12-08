import { readFileSync } from "node:fs";

/**
 * Configuration for the forge gateway, read from the environment. A1b adds the
 * mediation config: the homeserver (for verifying Matrix tokens via acl-bridge),
 * the ticket signing key + TTL, the reverse-proxy identity header, the cookie
 * settings, and optional Forgejo admin provisioning.
 */
export interface ForgeGatewayConfig {
  readonly port: number;
  /** The private Forgejo origin the gateway forwards authorised calls to. */
  readonly upstreamOrigin: string;
  /** The Matrix homeserver whose tokens the gateway verifies. */
  readonly homeserver: string;
  /** HMAC key for forge tickets (base64, ≥32 bytes). */
  readonly ticketKey: Buffer;
  readonly ticketTtlMs: number;
  /** The reverse-proxy header Forgejo trusts for the authenticated user. */
  readonly webauthHeader: string;
  /** A Forgejo site-admin token; absent → provisioning is derive-only (auto-registration). */
  readonly adminToken?: string | undefined;
  readonly usernamePrefix: string;
  readonly cookieName: string;
  readonly cookieSecure: boolean;
}

/**
 * Dev convenience only: load `.env.dev` into `process.env` for any key not
 * already set, mirroring jam-sync. Loaded ONLY when `NODE_ENV==="development"`
 * (opt-in — NOT "anything but production"): otherwise a production gateway that
 * forgot to set NODE_ENV would silently pick up the committed dev ticket key and
 * accept forged tickets. `npm run dev` sets NODE_ENV=development.
 */
export const loadDotEnvDev = (): void => {
  if (process.env.NODE_ENV !== "development") return;
  try {
    const raw = readFileSync(new URL("../.env.dev", import.meta.url), "utf8");
    for (const line of raw.split("\n")) {
      if (line.trimStart().startsWith("#")) continue;
      const at = line.indexOf("=");
      if (at <= 0) continue;
      const key = line.slice(0, at).trim();
      if (process.env[key] === undefined) process.env[key] = line.slice(at + 1).trim();
    }
  } catch {
    // No .env.dev present — production reads a real environment.
  }
};

const required = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new Error(`missing required environment variable ${name}`);
  }
  return value;
};

const optional = (env: NodeJS.ProcessEnv, name: string, fallback: string): string => {
  const value = env[name];
  return value === undefined || value === "" ? fallback : value;
};

const optionalInt = (env: NodeJS.ProcessEnv, name: string, fallback: number): number => {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a non-negative integer`);
  return Number.parseInt(value, 10);
};

const optionalBool = (env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean => {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1";
};

const requiredKey = (env: NodeJS.ProcessEnv, name: string): Buffer => {
  const key = Buffer.from(required(env, name), "base64");
  if (key.length < 32) throw new Error(`${name} must decode to at least 32 bytes of base64`);
  return key;
};

/** Parse a config from an explicit environment — injectable, so it is testable. */
export const parseConfig = (env: NodeJS.ProcessEnv): ForgeGatewayConfig => {
  const port = optionalInt(env, "PORT", 8790);
  if (port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535");

  const upstreamOrigin = required(env, "FORGE_UPSTREAM_ORIGIN");
  let url: URL;
  try {
    url = new URL(upstreamOrigin);
  } catch {
    throw new Error("FORGE_UPSTREAM_ORIGIN must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("FORGE_UPSTREAM_ORIGIN must be an http(s) URL");
  }

  const homeserver = required(env, "HOMESERVER_URL");
  const ticketKey = requiredKey(env, "FORGE_TICKET_KEY");
  const adminTokenRaw = env["FORGE_ADMIN_TOKEN"];
  const adminToken =
    adminTokenRaw === undefined || adminTokenRaw === "" ? undefined : adminTokenRaw;

  return {
    port,
    upstreamOrigin,
    homeserver,
    ticketKey,
    ticketTtlMs: optionalInt(env, "FORGE_TICKET_TTL_MS", 300_000),
    webauthHeader: optional(env, "FORGE_WEBAUTH_HEADER", "X-WEBAUTH-USER"),
    ...(adminToken === undefined ? {} : { adminToken }),
    usernamePrefix: optional(env, "FORGE_USERNAME_PREFIX", "mx-"),
    cookieName: optional(env, "FORGE_COOKIE_NAME", "forge_ticket"),
    cookieSecure: optionalBool(env, "FORGE_COOKIE_SECURE", env["NODE_ENV"] === "production"),
  };
};

/** Load `.env.dev` (dev only) then parse `process.env`. */
export const loadConfig = (): ForgeGatewayConfig => {
  loadDotEnvDev();
  return parseConfig(process.env);
};
