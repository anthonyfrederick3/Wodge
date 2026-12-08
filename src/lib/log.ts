/**
 * Structured logger. Both data layers and the UI emit through this.
 *
 * Every entry passes through a **scrubber** before any sink writes it. The
 * scrubber's default policy is restrictive: only fields on an explicit safe
 * list pass through with their values; every other field has its value
 * replaced with `"[redacted]"`. This is the right default for security-
 * sensitive deployments — accidentally including a token in a log payload
 * shouldn't leak it even if the developer forgot to scrub manually.
 *
 * Sinks are pluggable. The default in dev is a console sink; later
 * milestones add a local persistent sink (rotating NDJSON in IndexedDB on
 * web, file on Tauri) and a remote SIEM sink for CTF-deployed builds.
 */

import { DEFAULT_SAFE_FIELDS } from "./log-safe-fields";

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * The structured payload a caller passes alongside a log message. Keys are
 * field names; values are anything serializable. Unknown keys are scrubbed.
 */
export type LogPayload = Record<string, unknown>;

/** What the sink ultimately writes. Always pre-scrubbed. */
export interface LogEntry {
  ts: string;
  level: LogLevel;
  message: string;
  payload: LogPayload;
}

/** A sink consumes scrubbed entries. */
export interface LogSink {
  write(entry: LogEntry): void;
}

/** Function that transforms a raw payload into a safe one. */
export type Scrubber = (payload: LogPayload) => LogPayload;

export interface LoggerConfig {
  sinks: LogSink[];
  scrubber?: Scrubber;
  /** Minimum level that gets written. Default `"debug"` (everything). */
  minLevel?: LogLevel;
  /**
   * Function returning the current timestamp. Override in tests for
   * deterministic output. Default: `() => new Date().toISOString()`.
   */
  now?: () => string;
}

export interface Logger {
  debug(payload: LogPayload, message: string): void;
  info(payload: LogPayload, message: string): void;
  warn(payload: LogPayload, message: string): void;
  error(payload: LogPayload, message: string): void;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/** Maximum depth defaultScrub recurses into nested objects/arrays. */
const MAX_SCRUB_DEPTH = 8;

/**
 * Default scrubber. Only fields explicitly listed in `DEFAULT_SAFE_FIELDS`
 * pass through with their original value; everything else has its value
 * replaced with `"[redacted]"`. The field key is preserved so debuggers can
 * see what was present, just not what it contained.
 *
 * **Recursive.** For an allowlisted field whose value is a plain object or
 * array, every nested key is checked against the same allowlist. This
 * prevents object-shaped allowlisted fields (e.g. an `AuditTarget` carried
 * under `target`) from smuggling unsafe data (e.g. `userId`) through. A
 * payload of `{ target: { roomId, userId } }` becomes
 * `{ target: { roomId, userId: "[redacted]" } }`.
 *
 * **Plain objects only.** Date, Error, Map, Set, and other exotic objects
 * pass through unchanged — JSON serialization in the sink layer handles
 * their representation. Recursing into them would either trim useful data
 * (Date stringifies via toJSON) or be misleading (Error's message isn't
 * own-enumerable).
 *
 * **Cycle-safe.** A `WeakSet` of currently-being-scrubbed objects is
 * threaded through the recursion. If a node is reached while it's still on
 * the ancestor path, the value becomes `"[redacted: cycle]"`. The set entry
 * is removed on the return path, so a DAG-shaped payload (the same object
 * appearing in two siblings — like a shared reference) is fully scrubbed
 * in both positions rather than flagged as a cycle on the second.
 *
 * **Depth-bounded** at `MAX_SCRUB_DEPTH` levels as a backstop for
 * pathological deeply-nested input. Past that, the value becomes
 * `"[redacted: depth]"`.
 *
 * This default is intentionally restrictive. Adding a field name to the
 * safe list is a tracked, reviewable change in `log-safe-fields.ts`.
 */
export function defaultScrub(payload: LogPayload): LogPayload {
  // A fresh WeakSet per call — module-scoped would conflate separate
  // scrub calls and silently mark unrelated payloads as cycles.
  return scrubObject(payload, 0, new WeakSet());
}

function scrubObject(
  obj: Record<string, unknown>,
  depth: number,
  seen: WeakSet<object>,
): Record<string, unknown> {
  if (depth >= MAX_SCRUB_DEPTH) {
    return { "[redacted: depth]": true };
  }
  if (seen.has(obj)) {
    return { "[redacted: cycle]": true };
  }
  seen.add(obj);
  try {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      const safeValue = DEFAULT_SAFE_FIELDS.has(key)
        ? scrubValue(value, depth + 1, seen)
        : "[redacted]";
      // defineProperty rather than `out[key] = …` so that a payload key of
      // "__proto__" cannot pollute the output's prototype. The direct
      // assignment would invoke the inherited __proto__ accessor's setter;
      // defineProperty installs a real own data property.
      Object.defineProperty(out, key, {
        value: safeValue,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    // Remove on the return path so DAG-shaped (shared but not cyclic)
    // references aren't mistakenly flagged as cycles in sibling branches.
    seen.delete(obj);
  }
}

function scrubValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (isPlainObject(value)) {
    return scrubObject(value, depth, seen);
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_SCRUB_DEPTH) {
      return "[redacted: depth]";
    }
    if (seen.has(value)) {
      return ["[redacted: cycle]"];
    }
    seen.add(value);
    try {
      // Increment depth on recursion so deeply nested array-of-array (under
      // an allowlisted key) is bounded by MAX_SCRUB_DEPTH the same way
      // deeply nested object-of-object is.
      return value.map((item) => scrubValue(item, depth + 1, seen));
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/**
 * Create a logger with the given sinks. There is no module-level singleton;
 * callers either inject a logger they constructed at boot (the app boot in
 * `src/main.tsx` will do this once observability is wired in a later
 * milestone) or accept a logger as a parameter. Tests construct their own
 * per-test logger paired with a `createCaptureSink()` for assertions.
 */
export function createLogger(config: LoggerConfig): Logger {
  const sinks = config.sinks;
  const scrubber = config.scrubber ?? defaultScrub;
  const minLevel = config.minLevel ?? "debug";
  const now = config.now ?? (() => new Date().toISOString());
  const minLevelOrder = LEVEL_ORDER[minLevel];

  function write(level: LogLevel, payload: LogPayload, message: string): void {
    if (LEVEL_ORDER[level] < minLevelOrder) return;
    const entry: LogEntry = {
      ts: now(),
      level,
      message,
      payload: scrubber(payload),
    };
    for (const sink of sinks) sink.write(entry);
  }

  return {
    debug: (payload, message) => {
      write("debug", payload, message);
    },
    info: (payload, message) => {
      write("info", payload, message);
    },
    warn: (payload, message) => {
      write("warn", payload, message);
    },
    error: (payload, message) => {
      write("error", payload, message);
    },
  };
}

/**
 * Console sink — writes one structured line per entry. Used in dev and as a
 * fallback in test runs where no other sink was configured.
 */
export function createConsoleSink(): LogSink {
  return {
    write(entry) {
      const method =
        entry.level === "error"
          ? console.error
          : entry.level === "warn"
            ? console.warn
            : entry.level === "info"
              ? console.info
              : console.debug;
      method(JSON.stringify(entry));
    },
  };
}

/**
 * Capture sink — collects entries in an array for assertion in tests.
 */
export function createCaptureSink(): LogSink & { entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  return {
    entries,
    write(entry) {
      entries.push(entry);
    },
  };
}
