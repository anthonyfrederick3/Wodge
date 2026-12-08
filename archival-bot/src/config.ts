import path from "node:path";

/**
 * How the bot authenticates. A long-lived access token is preferred for a
 * service account (no password on disk, revocable server-side); username +
 * password is offered as an "easy command" convenience that logs in once to
 * obtain a token.
 */
export type BotAuth =
  | { kind: "token"; accessToken: string }
  | { kind: "password"; username: string; password: string };

export interface ArchivalBotConfig {
  /** Homeserver base URL, e.g. https://chat.agency.gov. */
  homeserverUrl: string;
  auth: BotAuth;
  /** Directory for the bot's sync state + persistent crypto store. */
  storageDir: string;
  /** Append-only, hash-chained NDJSON archive file. */
  archivePath: string;
  /** Auto-accept invites (a room-creator adds the bot). Default true. */
  autoJoin: boolean;
  /**
   * If non-null, the bot only joins + archives these room ids — the AO's
   * in-scope list. Null means "every room it's invited to" (the common case: a
   * server-wide compliance member auto-invited by policy).
   */
  roomAllowlist: string[] | null;
}

/** Config error with actionable guidance (surfaced to the operator, not the log). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key]?.trim();
  if (v === undefined || v === "") {
    throw new ConfigError(`Missing required env ${key}.`);
  }
  return v;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  throw new ConfigError(`Expected a boolean (true/false) but got "${raw}".`);
}

/** A comma/whitespace-separated list; empty → null (meaning "no allowlist"). */
function parseList(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  return items.length === 0 ? null : items;
}

/**
 * Validate a homeserver URL: a well-formed http(s) origin. Non-loopback hosts
 * MUST be https (an http homeserver over the network is a downgrade/MITM risk) —
 * mirrors the client's own rule so the bot can't be pointed somewhere unsafe.
 */
export function validateHomeserverUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`ARCHIVAL_BOT_HOMESERVER is not a valid URL: "${raw}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`ARCHIVAL_BOT_HOMESERVER must be http(s), got "${url.protocol}".`);
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1" ||
    url.hostname.endsWith(".localhost");
  if (url.protocol === "http:" && !loopback) {
    throw new ConfigError(
      `ARCHIVAL_BOT_HOMESERVER must use https for a non-loopback host ("${url.hostname}").`,
    );
  }
  // Normalize: no trailing slash (matrix-bot-sdk is picky about double slashes).
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * Build the bot config from environment variables. Pure (takes the env in) so it
 * is unit-testable without a process/server.
 */
export function parseConfig(env: NodeJS.ProcessEnv): ArchivalBotConfig {
  const homeserverUrl = validateHomeserverUrl(required(env, "ARCHIVAL_BOT_HOMESERVER"));

  const token = env.ARCHIVAL_BOT_ACCESS_TOKEN?.trim();
  const username = env.ARCHIVAL_BOT_USERNAME?.trim();
  const password = env.ARCHIVAL_BOT_PASSWORD;
  let auth: BotAuth;
  if (token !== undefined && token !== "") {
    auth = { kind: "token", accessToken: token };
  } else if (
    username !== undefined &&
    username !== "" &&
    password !== undefined &&
    password !== ""
  ) {
    auth = { kind: "password", username, password };
  } else {
    throw new ConfigError(
      "Set ARCHIVAL_BOT_ACCESS_TOKEN, or ARCHIVAL_BOT_USERNAME + ARCHIVAL_BOT_PASSWORD.",
    );
  }

  const storageDir = env.ARCHIVAL_BOT_STORAGE?.trim() ?? "./data";
  const archivePath = env.ARCHIVAL_BOT_ARCHIVE?.trim() ?? path.join(storageDir, "archive.ndjson");
  const autoJoin = parseBool(env.ARCHIVAL_BOT_AUTO_JOIN, true);
  const roomAllowlist = parseList(env.ARCHIVAL_BOT_ROOMS);

  return { homeserverUrl, auth, storageDir, archivePath, autoJoin, roomAllowlist };
}
