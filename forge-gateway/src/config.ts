import { readFileSync } from "node:fs";
import {
  optional,
  optionalBool,
  optionalInt,
  required,
  requiredKey,
  requiredOrigin,
} from "chat-gateway-kit";

/**
 * Configuration for the forge gateway, read from the environment. A1b adds the
 * mediation config: the homeserver (for verifying Matrix tokens via acl-bridge),
 * the ticket signing key + TTL, the reverse-proxy identity header, the cookie
 * settings, and optional Forgejo admin provisioning. The generic env readers
 * (required/optional/optionalInt/optionalBool/requiredKey/requiredOrigin) are
 * `chat-gateway-kit`, shared with design-gateway; only the FORGE_* wiring is here.
 */
export interface ForgeGatewayConfig {
  readonly port: number;
  /** The private Forgejo origin the gateway forwards authorised calls to. */
  readonly upstreamOrigin: string;
  /** The Matrix homeserver whose tokens the gateway verifies. */
  readonly homeserver: string;
  /**
   * OPTIONAL forge ACCESS GATE (audit S-01). A Matrix room or space id. When SET,
   * the session mint admits a user ONLY IF their Matrix identity is a member of
   * this room/space (checked with the user's own token — see membership.ts). When
   * UNSET, the forge keeps today's GLOBAL behaviour: any authenticated Matrix user
   * is admitted. Authentication alone is not authorisation; this pins the "who".
   */
  readonly accessRoom?: string | undefined;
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
  /**
   * The exact browser origin of the app (pinned) — the ONLY origin allowed to
   * mint a session (CORS) and to frame the forge (CSP frame-ancestors). PINNED
   * config; never derived from Origin/Referer/a postMessage.
   */
  readonly appOrigin: string;
  /**
   * The exact public origin the forge is served from (pinned) — must DIFFER from
   * appOrigin so a Forgejo XSS is contained by the same-origin policy (no reach
   * into the app origin's keys/session/DOM).
   */
  readonly forgeOrigin: string;
  /**
   * Dev HTTPS: paths to a locally-trusted cert + key (mkcert). Absent → http.
   * The forge runs on a same-site SIBLING host, which is only a secure context
   * (crypto / E2EE) over https — so dev needs TLS, not just for prod parity.
   */
  readonly tlsCertFile?: string | undefined;
  readonly tlsKeyFile?: string | undefined;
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
  // OPTIONAL access gate: absent or empty → no gate (global view preserved).
  const accessRoomRaw = env["FORGE_ACCESS_ROOM"];
  const accessRoom =
    accessRoomRaw === undefined || accessRoomRaw === "" ? undefined : accessRoomRaw;
  const ticketKey = requiredKey(env, "FORGE_TICKET_KEY");
  const adminTokenRaw = env["FORGE_ADMIN_TOKEN"];
  const adminToken =
    adminTokenRaw === undefined || adminTokenRaw === "" ? undefined : adminTokenRaw;

  const requireHttps = env["NODE_ENV"] === "production";
  const appOrigin = requiredOrigin(env, "FORGE_APP_ORIGIN", requireHttps);
  const forgeOrigin = requiredOrigin(env, "FORGE_ORIGIN", requireHttps);
  if (appOrigin === forgeOrigin) {
    throw new Error("FORGE_ORIGIN must differ from FORGE_APP_ORIGIN (origin isolation)");
  }

  return {
    port,
    tlsCertFile: env["FORGE_TLS_CERT_FILE"] || undefined,
    tlsKeyFile: env["FORGE_TLS_KEY_FILE"] || undefined,
    upstreamOrigin,
    homeserver,
    ...(accessRoom === undefined ? {} : { accessRoom }),
    ticketKey,
    ticketTtlMs: optionalInt(env, "FORGE_TICKET_TTL_MS", 300_000),
    webauthHeader: optional(env, "FORGE_WEBAUTH_HEADER", "X-WEBAUTH-USER"),
    ...(adminToken === undefined ? {} : { adminToken }),
    usernamePrefix: optional(env, "FORGE_USERNAME_PREFIX", "mx-"),
    cookieName: optional(env, "FORGE_COOKIE_NAME", "forge_ticket"),
    cookieSecure: optionalBool(env, "FORGE_COOKIE_SECURE", env["NODE_ENV"] === "production"),
    appOrigin,
    forgeOrigin,
  };
};

/** Load `.env.dev` (dev only) then parse `process.env`. */
export const loadConfig = (): ForgeGatewayConfig => {
  loadDotEnvDev();
  return parseConfig(process.env);
};
