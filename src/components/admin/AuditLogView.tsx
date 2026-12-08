import type { AuditAction, AuditEntryDTO, AuditResult } from "@chat/contracts/audit";
import { useAuditLog } from "../../hooks/audit/useAuditLog";
import { localpartOf } from "../../lib/matrix-ids";
import { formatRelative } from "../../lib/relative-time";
import { AsyncStates } from "../primitives/AsyncStates";

/** Human-readable labels for the actions we surface; unknowns fall back below. */
const ACTION_LABELS: Partial<Record<AuditAction, string>> = {
  kick_member: "Removed a member",
  ban_member: "Banned a member",
  unban_member: "Unbanned a member",
  power_level_changed: "Changed a member's role",
  invite_policy_changed: "Changed who can invite",
  redact_event: "Deleted a message",
  invite_member: "Invited a member",
  room_created: "Created the room",
  room_setting_changed: "Changed a room setting",
};

/** Title-case fallback for an action with no explicit label (e.g. `join_room`). */
function actionLabel(action: AuditAction): string {
  return ACTION_LABELS[action] ?? action.replace(/_/g, " ");
}

const RESULT_STYLE: Record<AuditResult, string> = {
  success: "text-fg-muted",
  denied: "text-danger",
  failed: "text-danger",
};

/** Who an entry targeted, when resolvable from its target fields. */
function targetLabel(entry: AuditEntryDTO): string | undefined {
  const t = entry.target;
  if (!t) return undefined;
  if (t.userId !== undefined) return localpartOf(t.userId);
  if (t.eventId !== undefined) return "a message";
  return undefined;
}

/**
 * Read-only audit log viewer. Scoped to `roomId` (or `null` for the whole
 * session). Each row shows the action, who performed it, the optional target +
 * reason, and the result. Newest first. `enabled` gates the underlying fetch so
 * callers can mount it lazily (e.g. only when an admin opens the section).
 *
 * NON-AUTHORITATIVE by design: this is an in-session convenience view over the
 * heap-only recorder — it resets on reload and shows only what THIS client did.
 * The authoritative, retained audit record lives server-side (homeserver →
 * SIEM/archive, 7-year WORM). See docs/audit-trail-architecture.md. The banner
 * below says so in-product so the list is never mistaken for the record.
 */
export function AuditLogView({
  roomId,
  enabled = true,
}: {
  roomId: string | null;
  enabled?: boolean;
}) {
  const audit = useAuditLog(roomId, enabled);
  const entries = audit.data ?? [];

  return (
    <div className="flex flex-col">
      <p className="border-b border-border px-3 py-2 text-xs text-fg-muted" role="note">
        In-session view only — resets on reload and shows just this device’s actions. The
        authoritative, retained audit record is kept server-side, not here.
      </p>
      <AuditEntries audit={audit} entries={entries} />
    </div>
  );
}

function AuditEntries({
  audit,
  entries,
}: {
  audit: ReturnType<typeof useAuditLog>;
  entries: AuditEntryDTO[];
}) {
  return (
    <AsyncStates
      isLoading={audit.isLoading}
      isError={audit.isError}
      errorMessage={audit.error?.message}
      isEmpty={entries.length === 0}
      loadingLabel="Loading audit log…"
      errorLabel="Couldn't load the audit log"
      emptyLabel="No audited actions yet."
      className="px-3 py-2 text-sm"
    >
      <ul className="flex flex-col divide-y divide-border">
        {entries.map((entry) => (
          <AuditRow key={`${entry.ts}:${entry.requestId}`} entry={entry} />
        ))}
      </ul>
    </AsyncStates>
  );
}

function AuditRow({ entry }: { entry: AuditEntryDTO }) {
  const target = targetLabel(entry);
  const reason = typeof entry.context?.reason === "string" ? entry.context.reason : undefined;
  return (
    <li className="flex flex-col gap-0.5 px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {actionLabel(entry.action)}
          {target !== undefined && <span className="font-normal text-fg-muted"> · {target}</span>}
        </span>
        {entry.result !== "success" && (
          <span className={`shrink-0 text-xs font-medium ${RESULT_STYLE[entry.result]}`}>
            {entry.result}
          </span>
        )}
        <time className="shrink-0 text-xs text-fg-muted" dateTime={entry.ts}>
          {formatRelative(Date.parse(entry.ts))}
        </time>
      </div>
      <span className="text-xs text-fg-muted">
        by {localpartOf(entry.actor.userId)}
        {reason !== undefined && ` · “${reason}”`}
      </span>
    </li>
  );
}
