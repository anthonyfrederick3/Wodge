import type { Logger } from "matrix-js-sdk/lib/logger";

/**
 * A `matrix-js-sdk` `Logger` that drops trace/debug/info and forwards
 * warn/error to the console. The default SDK logger is noisy at info
 * level (push-rule diff messages, "Adding default global override push
 * rule …", "Room … does not have an m.room.create event", etc.) — useful
 * for SDK debugging, but they pollute our own structured log output.
 *
 * The structured logger in `src/lib/log.ts` is the canonical observability
 * surface for *our* code; this only silences the *SDK's* chatter.
 *
 * Wired in `WebDataLayer.loginPassword` via `createClient({ logger })`.
 *
 * SECURITY / IL-4 trust boundary: warn/error args are forwarded to `console`
 * only — an ephemeral, in-memory sink — and are NOT run through the app
 * scrubber (`defaultScrub`). That's acceptable today: matrix-js-sdk keeps access
 * tokens in HTTP headers, not log arguments, and over-scrubbing the SDK's
 * console output (API paths, errcodes) would hurt debuggability for no real
 * gain. If a persistent (at-rest) log sink is ever added — e.g. the IndexedDB
 * NDJSON sink noted in `src/lib/log.ts` — this raw passthrough MUST first be
 * routed through `defaultScrub`, or SDK output would land at rest unredacted.
 */
/**
 * Benign SDK startup chatter logged at `warn`: on first sync the SDK merges
 * missing default push rules and logs "Adding default global/local
 * override/underride push rule …" for each. Not actionable, so drop them while
 * still forwarding genuine warnings.
 */
function isBenignSdkWarning(args: unknown[]): boolean {
  const first = args[0];
  return typeof first === "string" && /Adding default .*push rule/.test(first);
}

export function createQuietSdkLogger(): Logger {
  const self: Logger = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (...args: unknown[]) => {
      if (isBenignSdkWarning(args)) return;
      console.warn("[matrix-js-sdk]", ...args);
    },
    error: (...args: unknown[]) => {
      console.error("[matrix-js-sdk]", ...args);
    },
    // The SDK creates child loggers per subsystem (sync, crypto, …) and
    // expects them to honor the parent's verbosity. Returning `self` keeps
    // every child at the same quiet level without per-namespace state.
    getChild: () => self,
  };
  return self;
}
