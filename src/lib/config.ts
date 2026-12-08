/**
 * Runtime configuration consumed by the UI.
 *
 * The full design (compiled-in defaults → bundled `app-config.toml` on mobile
 * MDM → `.well-known/matrix/client` overrides → user input on the server
 * picker) lives in Section 14 of the design spec. This module implements the
 * first layer (compiled defaults) and the public shape; the discovery and
 * MDM-payload layers land in later milestones (M6 / M7) and resolve their
 * overrides into the same shape.
 *
 * Wherever the active data layer + UI need a configuration value, they read
 * it through `useRuntimeConfig` — never by importing a singleton. That keeps
 * tests in control and lets per-deployment overrides flow through a single
 * boundary.
 */
import {
  DEFAULT_BOARD_CAPABILITY_CONFIG,
  type BoardCapabilityConfig,
} from "@chat/contracts/boards/capability";

/**
 * Homeserver configuration. Discriminated by `pinned`: when `true`,
 * `defaultUrl` is required (you cannot pin nothing). This makes the
 * pinned-but-empty bug the reviewer caught a compile-time error rather than
 * a runtime hazard.
 */
export type HomeserverConfig =
  | { pinned: false; defaultUrl?: string }
  | { pinned: true; defaultUrl: string };

export interface RuntimeConfig {
  homeserver: HomeserverConfig;
  branding: {
    /** Used in document title and the top-level heading. */
    appName: string;
  };
  features: {
    /**
     * When `false`, the password sign-in form is not rendered. The UI shows
     * SSO instead (if `allowSso === true`) or a "no sign-in methods
     * available" notice (if both are off).
     */
    allowPasswordLogin: boolean;
    /** Future: when OIDC/SSO lands, hide its button if disabled. */
    allowSso: boolean;
  };
  /**
   * Who may edit and who may manage boards, in power levels.
   *
   * `chat-acl-bridge` applies the same thresholds for agent/MCP access and is
   * configured separately — the two must agree, or the UI offers a user
   * something the bridge then refuses. See `acl-bridge/README.md`.
   */
  boards: BoardCapabilityConfig;
  /**
   * The board sync service account's user id, e.g. `@jam-sync:agency.gov`.
   *
   * `null` means no relay is deployed: enabling boards invites nobody and no
   * reprovision affordance appears. When set it must match the credential the
   * relay itself holds — the jam-sync README records the deployment order.
   */
  boardServiceUserId: string | null;
  /**
   * The DESIGN service account's user id, e.g. `@design-sync:agency.gov`.
   *
   * A SEPARATE principal from {@link boardServiceUserId} on purpose: the two
   * services (jam relay, design gateway) are independently revocable, and audit
   * logs must name which one read a room's state. `null` means no design tier is
   * deployed — no design board invites it, and it appears in no Services list.
   * When set it must match the account the design gateway authenticates as.
   */
  designServiceUserId: string | null;
  /**
   * Whether the git-forge (Forgejo) tier is deployed. When `true`, the Activity
   * hub shows the embedded forge (`/forge`); when `false`, a "not connected"
   * placeholder. A plain feature flag — not security-significant — so it defaults
   * off and is only on when the deployment explicitly sets it.
   */
  forgeEnabled: boolean;
}

/**
 * Commercial-friendly defaults. Used when no MDM payload or `.well-known`
 * overrides have been resolved. Deployments that ship the managed build
 * receive a different effective config via the loader's later layers.
 */
export const DEFAULT_CONFIG: RuntimeConfig = {
  homeserver: {
    // Pre-fill the local Synapse from scripts/matrix-dev.sh so the
    // out-of-the-box dev experience is one-step. Not pinned, so the
    // input remains editable for users who want to hit a different
    // homeserver. Managed builds override this via app-config.toml
    // (mobile) or .well-known (web) at deployment time.
    pinned: false,
    defaultUrl: "http://localhost:8008",
  },
  branding: {
    appName: "Chat",
  },
  features: {
    allowPasswordLogin: true,
    allowSso: false,
  },
  boards: DEFAULT_BOARD_CAPABILITY_CONFIG,
  boardServiceUserId: null,
  designServiceUserId: null,
  forgeEnabled: false,
};

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}
function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/**
 * A homeserver URL must be a well-formed `http(s)` origin, and non-loopback hosts
 * MUST be `https` — an `http://` homeserver over the network is a downgrade/MITM
 * risk, and this also rejects `javascript:`/`data:`/garbage. The client points its
 * API calls AND its SSO `window.open` at this URL, so a bad value is a phishing
 * sink; validating here (before the planned lower-trust `.well-known`/MDM discovery
 * layers chain in) keeps an untrusted source from redirecting the client.
 */
export function isValidHomeserverUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  const loopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  return parsed.protocol === "http:" && loopback;
}

/** Parse the `homeserver` block, honoring the pinned/defaultUrl invariant. */
function parseHomeserver(raw: unknown, strict: boolean): HomeserverConfig | undefined {
  const h = asRecord(raw);
  if (!h) return undefined;
  const candidate = asNonEmptyString(h.defaultUrl);
  const url = candidate !== undefined && isValidHomeserverUrl(candidate) ? candidate : undefined;

  if (strict) {
    // Production: require an EXPLICIT boolean `pinned` AND a valid `defaultUrl`.
    // Returning undefined here makes parseRuntimeConfig throw (fail closed) — so a
    // typo'd `pinned` can't silently downgrade a locked deployment to an editable
    // picker, and prod can't boot with an empty/editable server.
    if (typeof h.pinned !== "boolean" || url === undefined) return undefined;
    return h.pinned ? { pinned: true, defaultUrl: url } : { pinned: false, defaultUrl: url };
  }

  if (h.pinned === true) {
    // Pinned with no URL is the exact nonsense the type forbids — ignore it and
    // let the default stand rather than pin to nothing.
    return url !== undefined ? { pinned: true, defaultUrl: url } : undefined;
  }
  return url !== undefined ? { pinned: false, defaultUrl: url } : { pinned: false };
}

/**
 * Merge a deployment-provided config object (parsed from `/config.json`) over the
 * compiled defaults.
 *
 * LENIENT mode (dev): every field is optional; anything absent/malformed falls back
 * to its default. STRICT mode (production — passed by `loadRuntimeConfig`): the
 * SECURITY-SIGNIFICANT fields — the `homeserver` and the `features` auth flags —
 * must be PRESENT and VALID, and a bad one THROWS rather than silently reverting to
 * the dev defaults (editable localhost / password-on). This completes the
 * fail-closed guarantee: a malformed pinned URL or auth flag must not quietly
 * become an insecure default (review P2). `branding` is not security-significant, so
 * it stays lenient. Exported for direct unit testing.
 */
export function parseRuntimeConfig(raw: unknown, strict = false): RuntimeConfig {
  const r = asRecord(raw);
  if (!r) {
    if (strict) throw new Error("config.json is not a JSON object");
    return DEFAULT_CONFIG;
  }
  const homeserver = parseHomeserver(r.homeserver, strict);
  if (strict && homeserver === undefined) {
    throw new Error(
      "config.json 'homeserver' must set an explicit boolean 'pinned' and a valid 'defaultUrl' " +
        "(https, or http on loopback)",
    );
  }
  const branding = asRecord(r.branding);
  const features = asRecord(r.features);
  return {
    homeserver: homeserver ?? DEFAULT_CONFIG.homeserver,
    branding: {
      appName: asNonEmptyString(branding?.appName) ?? DEFAULT_CONFIG.branding.appName,
    },
    features: {
      allowPasswordLogin: requireBool(
        features?.allowPasswordLogin,
        strict,
        "features.allowPasswordLogin",
        DEFAULT_CONFIG.features.allowPasswordLogin,
      ),
      allowSso: requireBool(
        features?.allowSso,
        strict,
        "features.allowSso",
        DEFAULT_CONFIG.features.allowSso,
      ),
    },
    boards: parseBoards(r.boards, strict),
    // A malformed value is dropped rather than failing boot: the cost of a
    // missing id is a room whose deletion sweep waits for a manual invite,
    // which the reprovision action recovers — not a deployment that cannot
    // start. Dropped means DROPPED: an empty or shapeless string kept here
    // would drive membership and invite calls against an id no homeserver
    // accepts, so enabling would silently never provision and the recovery
    // action could never succeed.
    boardServiceUserId: parseBoardServiceUserId(r.boardServiceUserId),
    // Same grammar and same drop-on-malformed rule as the board service id, and
    // a separate principal (see the field docs). Dropped means the design tier
    // is treated as absent — no invite fires and it lists in no Services panel.
    designServiceUserId: parseBoardServiceUserId(r.designServiceUserId),
    // A plain feature flag: on only when explicitly `true`, off for anything else.
    forgeEnabled: r.forgeEnabled === true,
  };
}

/**
 * The configured service-account MXIDs — every non-null service principal.
 *
 * These are Matrix accounts that are members of rooms so a *service* (the jam
 * relay, the design gateway) can read state on the deployment's behalf, not
 * people. The UI uses this to keep them out of member lists, counts, presence,
 * mentions and rosters, and to gather them under a Services section instead. A
 * Set so callers can test membership without re-deriving it per render.
 */
export function serviceAccountIds(config: RuntimeConfig): ReadonlySet<string> {
  const ids = new Set<string>();
  if (config.boardServiceUserId !== null) ids.add(config.boardServiceUserId);
  if (config.designServiceUserId !== null) ids.add(config.designServiceUserId);
  return ids;
}

/**
 * Board thresholds.
 *
 * ABSENT is fine, even in strict mode, and yields the collaborative defaults —
 * that is what every deployment ran with before the block existed, and a room
 * still has to opt into boards before any of it applies. Requiring it would
 * fail the boot of deployments that don't use boards at all.
 *
 * PRESENT is all-or-nothing under strict: an operator who writes a `boards`
 * block has a policy in mind, and a mistyped key would quietly leave editing
 * open at PL 0 — the exact silent downgrade the strict path exists to prevent.
 */
/**
 * A Matrix user id or nothing.
 *
 * The SERVER name is held to a real grammar — hostname, IPv4, or bracketed
 * IPv6, optional port — because that is where every observed garbage shape
 * lived (`@jam::`, `@jam:server/path`). The LOCALPART is deliberately loose:
 * anything without whitespace or delimiters. Matrix accepts historical ids the
 * new-account recommendation does not — uppercase, percent-encoded, unicode —
 * and a strict creation-set here silently drops a service account that
 * actually exists, which is a correctly configured deployment whose sweeps
 * never conclude and nobody knows why.
 */
function parseBoardServiceUserId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const id = raw.trim();
  const server = String.raw`(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?`;
  // NUL excluded alongside whitespace and delimiters — and ONLY NUL: the
  // historical grammar forbids exactly that one control character, and a wider
  // C0 exclusion re-drops accounts Matrix accepts, the over-strictness this
  // parser keeps being caught at.
  if (!new RegExp(`^@[^\\s:@\\u0000]+:${server}$`).test(id)) return null;
  return id;
}

function parseBoards(raw: unknown, strict: boolean): BoardCapabilityConfig {
  // ABSENT, not falsy. `"boards": null` is a statement an operator wrote, and
  // so is a string or an array — treating any of them as "no block given" is
  // how a production deployment that meant to restrict editing boots with it
  // open at PL 0. Only a genuinely missing key takes the default.
  if (raw === undefined) return DEFAULT_BOARD_CAPABILITY_CONFIG;
  const boards = asRecord(raw);
  // `asRecord` admits arrays — `typeof [] === "object"` — and an array's
  // numeric keys would then fail one field at a time with a message about
  // `editPowerLevel` rather than about the block's shape.
  if (boards === undefined || Array.isArray(raw)) {
    if (strict) throw new Error("config.json 'boards' must be an object when present");
    return DEFAULT_BOARD_CAPABILITY_CONFIG;
  }
  return {
    editPowerLevel: requirePowerLevel(
      boards.editPowerLevel,
      strict,
      "boards.editPowerLevel",
      DEFAULT_BOARD_CAPABILITY_CONFIG.editPowerLevel,
    ),
    managerPowerLevel: requirePowerLevel(
      boards.managerPowerLevel,
      strict,
      "boards.managerPowerLevel",
      DEFAULT_BOARD_CAPABILITY_CONFIG.managerPowerLevel,
    ),
  };
}

/**
 * A Matrix power level: any safe integer. Deliberately not clamped to 0–100 —
 * the spec permits negative and arbitrarily large levels, and a config parser
 * is the wrong place to invent a narrower rule than the protocol's.
 */
function requirePowerLevel(v: unknown, strict: boolean, field: string, fallback: number): number {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (strict) throw new Error(`config.json '${field}' must be present and an integer`);
  return fallback;
}

/**
 * A feature flag: the boolean when present. In STRICT mode a missing/non-boolean
 * flag THROWS — production must state its auth policy explicitly, so a malformed
 * flag can't silently fall back to the (password-on) default. Lenient mode defaults.
 */
function requireBool(v: unknown, strict: boolean, field: string, fallback: boolean): boolean {
  if (typeof v === "boolean") return v;
  if (strict) throw new Error(`config.json '${field}' must be present and a boolean`);
  return fallback;
}

/**
 * Resolve the runtime config for this deployment.
 *
 * Build-once, deploy-anywhere: the same static build reads a deployment-provided
 * `/config.json` (homeserver URL, branding, feature flags) served alongside it,
 * so an operator points the client at their homeserver by dropping one file — no
 * source edit, no rebuild. See `deploy/config.example.json` + `deploy/README.md`.
 *
 * In DEV there is no deploy-time `/config.json`, so a fetch failure falls back to
 * the compiled-in {@link DEFAULT_CONFIG}. In PROD a missing/malformed/hung config
 * is a DEPLOYMENT error and this FAILS CLOSED (throws) — see {@link configFallback}.
 * Bounded by a timeout so a hung `/config.json` can't block boot forever.
 *
 * Later discovery layers (`.well-known/matrix/client`, MDM payload) resolve into
 * the same shape and can be chained here.
 */
export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  let res: Response;
  try {
    res = await fetch("/config.json", {
      cache: "no-store",
      signal: AbortSignal.timeout(CONFIG_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    return configFallback(import.meta.env.PROD, describe(err));
  }
  if (!res.ok) return configFallback(import.meta.env.PROD, `HTTP ${String(res.status)}`);
  try {
    // Strict in prod: a malformed security-significant field throws → fail closed
    // (caught below → configFallback re-throws in prod). Dev parses leniently.
    return parseRuntimeConfig((await res.json()) as unknown, import.meta.env.PROD);
  } catch (err) {
    // Non-JSON (a missing file that fell through to the SPA index.html) OR a strict
    // validation failure.
    return configFallback(import.meta.env.PROD, describe(err));
  }
}

/** Give up on a hung `/config.json` so it can't block the whole app boot. */
const CONFIG_FETCH_TIMEOUT_MS = 5000;

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolve the config when `/config.json` couldn't be loaded/parsed. DEV falls back
 * to compiled defaults (there's no config.json to serve locally); PROD throws —
 * failing closed rather than silently reverting a pinned / SSO-only deployment to
 * the editable-localhost, password-on dev defaults (a client-side auth-policy
 * regression). Exported so both branches are unit-testable without env stubbing.
 */
export function configFallback(isProd: boolean, cause: string): RuntimeConfig {
  if (isProd) {
    throw new Error(
      `Runtime config (/config.json) could not be loaded: ${cause}. A production ` +
        `deployment must serve a valid config.json (see deploy/README.md).`,
    );
  }
  return DEFAULT_CONFIG;
}
