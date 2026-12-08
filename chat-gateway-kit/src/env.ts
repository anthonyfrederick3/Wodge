/**
 * Injectable environment-config helpers shared by the gateways.
 *
 * Every reader takes an explicit `env` rather than reaching for `process.env`, so
 * a config parser built on them is testable without mutating global state. These
 * are the hardened forms: `optionalInt` rejects anything that is not a
 * non-negative integer (a loose `parseInt` would silently accept `"9001abc"`),
 * `requiredKey` enforces the 32-byte floor a signing key must clear, and
 * `requiredOrigin` fails closed on anything that is not exactly a bare origin.
 */

export const required = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new Error(`missing required environment variable ${name}`);
  }
  return value;
};

export const optional = (env: NodeJS.ProcessEnv, name: string, fallback: string): string => {
  const value = env[name];
  return value === undefined || value === "" ? fallback : value;
};

export const optionalInt = (env: NodeJS.ProcessEnv, name: string, fallback: number): number => {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a non-negative integer`);
  return Number.parseInt(value, 10);
};

export const optionalBool = (env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean => {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1";
};

export const requiredKey = (env: NodeJS.ProcessEnv, name: string): Buffer => {
  const key = Buffer.from(required(env, name), "base64");
  if (key.length < 32) throw new Error(`${name} must decode to at least 32 bytes of base64`);
  return key;
};

/**
 * A PINNED browser origin (scheme://host[:port], nothing more). Rejects paths,
 * queries, fragments and embedded credentials so the value can be compared and
 * emitted verbatim; requires https in production.
 */
export const requiredOrigin = (
  env: NodeJS.ProcessEnv,
  name: string,
  requireHttps: boolean,
): string => {
  const raw = required(env, name);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid absolute URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${name} must be an http(s) origin`);
  }
  if (requireHttps && url.protocol !== "https:") {
    throw new Error(`${name} must be https in production`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`${name} must not contain credentials`);
  }
  // Compare the RAW value (minus one optional trailing slash) to the canonical
  // origin. URL parsing silently NORMALISES `/%2e`, a bare `?`/`#`, or an
  // explicit default port into a bare origin, so inspecting only the parsed URL
  // would ACCEPT non-bare input. Fail closed on anything that isn't exactly the
  // origin.
  if (raw.replace(/\/$/, "").toLowerCase() !== url.origin.toLowerCase()) {
    throw new Error(`${name} must be a bare origin (no path, query, fragment or default port)`);
  }
  return url.origin;
};
