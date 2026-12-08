/**
 * Canonical audit log schema.
 *
 * Both data layers conform: WebDataLayer emits entries shaped to this schema
 * directly; the Tauri-side Rust code in `src-tauri/src/audit/schema.rs`
 * derives serde-compatible structs whose JSON output matches it.
 *
 * Field naming intentionally tracks the design spec's wire-format example
 * (Section 9). The NDJSON line written to disk and shipped to a SIEM matches
 * this shape exactly.
 */

/**
 * Verb-noun action identifiers. Stable wire values — renaming any of these is
 * a breaking change reviewed at the audit-pipeline boundary.
 *
 * Categories mirror the design spec's "What gets logged" table.
 */
export type AuditAction =
  // Auth
  | "login"
  | "logout"
  | "login_failed"
  | "sso_complete"
  | "token_refreshed"
  | "token_revoked"
  // Membership
  | "invite_member"
  | "kick_member"
  | "ban_member"
  | "unban_member"
  | "join_room"
  | "leave_room"
  // Messages
  | "redact_event"
  | "history_purged"
  // Permissions
  | "power_level_changed"
  | "default_role_changed"
  | "invite_policy_changed"
  | "room_setting_changed"
  // Rooms / Spaces
  | "room_created"
  | "room_destroyed"
  | "encryption_enabled"
  | "history_visibility_changed"
  | "space_room_added"
  | "space_room_removed"
  // Crypto
  | "device_added"
  | "device_removed"
  | "key_backup_created"
  | "key_backup_restored"
  // Server admin (Synapse Admin API, M8)
  | "user_created"
  | "user_deactivated"
  | "user_password_reset"
  | "user_admin_changed"
  | "user_profile_cleared"
  // Push
  | "push_token_registered"
  | "push_token_invalidated";

/**
 * Whether the audited operation succeeded, was blocked by policy, or failed at
 * the system level.
 */
export type AuditResult = "success" | "denied" | "failed";

/**
 * The user and device that performed the audited operation. Audit is
 * actor-centric: each entry is from the actor's point of view.
 */
export interface AuditActor {
  userId: string;
  deviceId: string;
}

/**
 * Optional target of the audited operation. Populated fields depend on the
 * action; e.g., `kick_member` populates `userId` and `roomId`, while
 * `device_added` populates `deviceId`.
 */
export interface AuditTarget {
  userId?: string;
  roomId?: string;
  spaceId?: string;
  eventId?: string;
  deviceId?: string;
}

/**
 * A single audit log entry. Serialized one-per-line to NDJSON for both local
 * persistence and remote SIEM ingestion.
 */
export interface AuditEntryDTO {
  /** ISO 8601 timestamp with millisecond precision. */
  ts: string;
  /** Schema version; bumped on any breaking shape change. */
  version: 1;
  /** Correlates with the data layer's structured log entries. */
  requestId: string;
  actor: AuditActor;
  action: AuditAction;
  target?: AuditTarget;
  /** Structured detail for this action (reason strings, before/after values, etc.). */
  context?: Record<string, unknown>;
  result: AuditResult;
  /** Identifies the user's current session. */
  sessionId: string;
  /**
   * SHA-256 of the previous line's serialized bytes, hex-encoded with a
   * `sha256:` prefix. The genesis entry uses `sha256:0`. Chain-of-custody:
   * truncating or editing the log breaks the chain.
   */
  prevHash: string;
}

/**
 * Authentication configuration for the optional remote SIEM sink.
 */
export type AuditRemoteAuth =
  | { type: "mtls"; cert: string; key: string }
  | { type: "bearer"; token: string };

/**
 * Per-deployment audit configuration. Loaded from runtime config (compiled-in
 * defaults → bundled `app-config.toml` → `.well-known/matrix/client`).
 */
/**
 * @public Intentionally unconsumed today: the deployment-config shape for the
 * M7 audit sinks (on-disk on Tauri, remote SIEM). The client→server emit is
 * "ready when the endpoint exists" (docs/audit-trail-architecture.md); this
 * type is that endpoint's contract, kept so the sink build starts from an
 * agreed shape rather than re-deriving one.
 */
export interface AuditConfig {
  enabled: boolean;
  /**
   * Optional explicit filesystem path on Tauri. Omitted or `"auto"` defers to
   * the app data directory. On the web data layer, ignored (entries are
   * stored in a dedicated IndexedDB object store).
   */
  localSinkPath?: string;
  localSinkMaxBytes?: number;
  remoteSinkUrl?: string;
  remoteSinkAuth?: AuditRemoteAuth;
  /**
   * Actions that require a non-empty `context.reason` field. The data layer
   * refuses to emit an entry for one of these actions without a reason and
   * returns `AppError { code: "InvalidInput" }` to the caller.
   */
  requiredReasons: readonly AuditAction[];
}
