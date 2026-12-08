/**
 * Allowlist of field names that pass through the default scrubber with their
 * values intact. Every other field name in a log payload has its value
 * replaced with `"[redacted]"`.
 *
 * Adding a name here is a tracked, reviewable change: the value with that
 * field name will be written to all configured sinks (console, local file,
 * remote SIEM). Never add anything that could carry user content, secrets,
 * personally identifying values, or anything else covered by the design
 * spec's "logs never contain secrets" rule (Section 13).
 *
 * Categories:
 *
 *   Structural          – fields the logger itself populates
 *   Identifiers         – opaque ids that don't identify users by name
 *   Categorical         – enums, status codes, event names
 *   Metrics             – numbers used for observability
 *   Booleans            – flags
 *   Source markers      – where in the codebase the entry came from
 */
export const DEFAULT_SAFE_FIELDS: ReadonlySet<string> = new Set([
  // Structural — filled in by the logger itself
  "level",
  "ts",
  "message",

  // Identifiers — opaque server-generated ids; do not identify users by name
  "roomId",
  "eventId",
  "spaceId",
  "deviceId",
  "txnId",
  "requestId",
  "sessionId",
  "incidentId",

  // Categorical — enums, codes, event names
  "event",
  "state",
  "kind",
  "type",
  "code",
  "action",
  "result",
  "platform",
  "scope",
  "sort",

  // Metrics — numbers, sizes, latencies
  "ms",
  "bytes",
  "count",
  "size",
  "duration",
  "attempt",
  "limit",

  // Booleans
  "ok",
  "recoverable",
  "pinned",
  "encrypted",
  "enabled",

  // Source markers
  "module",
  "source",
  "target",
]);
