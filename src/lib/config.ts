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
    /** When `false`, the discovered SSO sign-in button(s) are not rendered. */
    allowSso: boolean;
    allowSignUp?: boolean;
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
   * The pinned public ORIGIN the git-forge (Forgejo) is served from, e.g.
   * `https://forge.agency.gov`, or `null` when no forge tier is deployed. It MUST
   * be a DIFFERENT origin from the app — isolation: a Forgejo XSS must not run in
   * the app's origin (where the E2EE keys and Matrix session live). That invariant
   * is enforced at use by {@link resolveForgeOrigin}, not just at parse. `null`
   * shows the "not connected" placeholder in the Activity hub.
   */
  forgeOrigin: string | null;
  /**
   * The pinned public ORIGIN the collaborative Workspace (CryptPad) is served
   * from, e.g. `https://workspace.agency.gov`, or `null` when no workspace tier is
   * deployed. RESERVED for the CryptPad tier (sub-project B); parsed and
   * isolation-guarded here so the add-on registry treats Workspace as a first-class
   * tier. Like the forge it MUST be a DIFFERENT origin from the app — a Workspace
   * XSS must not run where the E2EE keys and Matrix session live. That invariant is
   * enforced at use by {@link resolveWorkspaceOrigin}. Sub-project A renders no
   * Workspace hub surface for it; the tile + embed ship with sub-project B.
   */
  workspaceOrigin: string | null;
  workspaceServiceUserId: string | null;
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
    appName: "AstroNote",
  },
  features: {
    allowPasswordLogin: true,
    allowSso: false,
    allowSignUp: true,
  },
  boards: DEFAULT_BOARD_CAPABILITY_CONFIG,
  boardServiceUserId: null,
  designServiceUserId: null,
  forgeOrigin: null,
  workspaceOrigin: null,
  workspaceServiceUserId: null,
};

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}
function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** True if any legacy (pre-`addons`) add-on key is present at the config root. */
function hasAnyLegacyAddonKey(r: Record<string, unknown>): boolean {
  return (
    r.boardServiceUserId !== undefined ||
    r.designServiceUserId !== undefined ||
    r.forgeOrigin !== undefined ||
    r.boards !== undefined
  );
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

/**
 * A forge origin must be a bare `http(s)` ORIGIN — no path, query, fragment, or
 * embedded credentials — and `https` except on loopback (mirrors
 * {@link isValidHomeserverUrl}). Bareness is checked against the RAW string
 * because URL parsing silently normalises `/%2e`, a bare `?`/`#`, or an explicit
 * default port into a clean origin, so inspecting only the parsed URL would
 * accept non-bare input. Fail closed.
 */
export function isValidForgeOrigin(origin: string): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.username !== "" || u.password !== "") return false;
  if (origin.replace(/\/$/, "").toLowerCase() !== u.origin.toLowerCase()) return false;
  if (u.protocol === "https:") return true;
  // http is allowed only on LOOPBACK dev hosts. `localtest.me` (and its
  // subdomains) is a well-known domain that always resolves to 127.0.0.1, so it
  // is loopback too — the origin-isolation dev topology serves the forge from
  // http://forge.localtest.me:8790 (a same-site sibling of app.localtest.me).
  const loopback =
    u.hostname === "localhost" ||
    u.hostname.endsWith(".localhost") ||
    u.hostname === "localtest.me" ||
    u.hostname.endsWith(".localtest.me") ||
    u.hostname === "127.0.0.1" ||
    u.hostname === "[::1]";
  return u.protocol === "http:" && loopback;
}

/**
 * Parse a bare `http(s)` origin (forge, workspace, or any future embedded tier)
 * with {@link isValidForgeOrigin}'s grammar — identical for every isolated tier —
 * dropping absent/malformed/non-bare values to null.
 */
function parseBareOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const origin = raw.trim();
  return origin !== "" && isValidForgeOrigin(origin) ? new URL(origin).origin : null;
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
  // The grouped `addons` block is the canonical, self-documenting way to name every
  // tier. When present it is the SOLE authority for all four tiers — an absent
  // sub-block is OFF, and the legacy flat keys are ignored entirely (a one-line
  // deprecation note fires if a deployment supplies both). When absent, the legacy
  // flat keys parse exactly as before, so every already-deployed config.json still
  // boots. Either way the internal RuntimeConfig shape stays flat.
  // Presence is detected by the KEY, independent of shape: a deployment that wrote
  // an `addons` key (even malformed — `null`, a string) meant to use the grouped
  // block, so it is the sole authority and a malformed value reads as an EMPTY
  // block (every tier off), never a silent fall-through to the legacy flat keys.
  const usingAddons = r.addons !== undefined;
  const addons = asRecord(r.addons) ?? {};
  if (usingAddons && hasAnyLegacyAddonKey(r)) {
    console.warn(
      "config.json: legacy add-on keys (boardServiceUserId / designServiceUserId / " +
        "forgeOrigin / boards) are ignored because an 'addons' block is present.",
    );
  }
  const boardsSrc = usingAddons ? asRecord(addons.boards) : undefined;
  const designSrc = usingAddons ? asRecord(addons.design) : undefined;
  const forgeSrc = usingAddons ? asRecord(addons.forge) : undefined;
  const workspaceSrc = usingAddons ? asRecord(addons.workspace) : undefined;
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
      allowSignUp: strict ? features?.allowSignUp === true : features?.allowSignUp !== false,
    },
    // Pass the RAW `addons.boards` (not the asRecord form) so a present-but-shapeless
    // policy — `addons.boards: null` or a string — still THROWS in strict mode exactly
    // like a legacy top-level `boards` block, rather than being read as absent. An
    // absent sub-block (undefined) yields the documented default policy; the sibling
    // `serviceUserId` is read separately below.
    boards: parseBoards(usingAddons ? addons.boards : r.boards, strict),
    // A malformed value is dropped rather than failing boot: the cost of a
    // missing id is a room whose deletion sweep waits for a manual invite,
    // which the reprovision action recovers — not a deployment that cannot
    // start. Dropped means DROPPED: an empty or shapeless string kept here
    // would drive membership and invite calls against an id no homeserver
    // accepts, so enabling would silently never provision and the recovery
    // action could never succeed.
    boardServiceUserId: parseBoardServiceUserId(
      usingAddons ? boardsSrc?.serviceUserId : r.boardServiceUserId,
    ),
    // Same grammar and same drop-on-malformed rule as the board service id, and
    // a separate principal (see the field docs). Dropped means the design tier
    // is treated as absent — no invite fires and it lists in no Services panel.
    designServiceUserId: parseBoardServiceUserId(
      usingAddons ? designSrc?.serviceUserId : r.designServiceUserId,
    ),
    // A pinned bare origin, or null (feature off) for absent/malformed — the
    // use-time guard in resolveForgeOrigin adds the app-origin isolation check.
    forgeOrigin: parseBareOrigin(usingAddons ? forgeSrc?.origin : r.forgeOrigin),
    // Reserved Workspace (CryptPad) origin — same grammar + isolation as the forge;
    // null (off) for absent/malformed. resolveWorkspaceOrigin adds the app-origin check.
    workspaceOrigin: parseBareOrigin(usingAddons ? workspaceSrc?.origin : r.workspaceOrigin),
    workspaceServiceUserId: parseBoardServiceUserId(workspaceSrc?.serviceUserId),
  };
}

/**
 * The forge origin to ACTUALLY use, or `null` if the forge is unavailable. Beyond
 * config validity it enforces the isolation invariant AT USE: the forge origin
 * must differ from the app's own origin — if they match, embedding Forgejo would
 * run its (untrusted) code in the app origin, so we treat it as unconfigured.
 * Callers MUST route BOTH the session mint (which carries the Matrix token) AND
 * the iframe URL through this, never `config.forgeOrigin` directly.
 */
export function resolveForgeOrigin(config: RuntimeConfig): string | null {
  const origin = config.forgeOrigin;
  if (origin === null) return null;
  // Fail closed at the USE boundary, not only at parse: a RuntimeConfig can be
  // constructed without parseRuntimeConfig (tests, future loaders), so RE-VALIDATE
  // the origin here — before it reaches the bearer-bearing mint or the iframe —
  // rather than trusting it was parsed.
  if (!isValidForgeOrigin(origin)) return null;
  // Canonicalize before comparing to (and returning) the origin: a valid but
  // non-canonical value like `https://<app-origin>/` (a bare trailing slash passes
  // isValidForgeOrigin) is not string-equal to `window.location.origin`, so a raw
  // compare would hand an app-equal origin to the iframe/mint and defeat isolation.
  const canonical = new URL(origin).origin;
  if (typeof window !== "undefined" && canonical === window.location.origin) return null;
  return canonical;
}

/**
 * The Workspace (CryptPad) origin to ACTUALLY use, or `null` if unavailable — the
 * exact twin of {@link resolveForgeOrigin}. Beyond config validity it enforces the
 * isolation invariant AT USE: the workspace origin must differ from the app's own
 * origin, or embedding it would run its (untrusted) code in the app origin. The
 * grammar check reuses `isValidForgeOrigin` (bare `http(s)` origin — identical for
 * every isolated tier). Sub-project B's Workspace embed + session mint MUST route
 * through this, never `config.workspaceOrigin` directly.
 */
export function resolveWorkspaceOrigin(config: RuntimeConfig): string | null {
  const origin = config.workspaceOrigin;
  if (origin === null) return null;
  if (!isValidForgeOrigin(origin)) return null;
  // Canonicalize before the app-origin check and the return (see resolveForgeOrigin).
  const canonical = new URL(origin).origin;
  if (typeof window !== "undefined" && canonical === window.location.origin) return null;
  return canonical;
}

// `serviceAccountIds` moved to `./addons` so the add-on registry owns every tier's
// derivation in one place; import it from there.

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
