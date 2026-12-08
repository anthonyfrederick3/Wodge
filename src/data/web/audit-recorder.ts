import type {
  AuditAction,
  AuditActor,
  AuditEntryDTO,
  AuditResult,
  AuditTarget,
} from "@chat/contracts/audit";
import type { Page } from "@chat/contracts/dtos/page";
import { paginate } from "../pagination";

/** SHA-256 of `text`, hex-encoded with the schema's `sha256:` prefix. */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `sha256:${hex}`;
}

/**
 * Verify the SHA-256 hash chain of a slice of audit entries: each entry's
 * `prevHash` must equal `sha256(JSON.stringify(previousEntry))` — the same bytes
 * {@link AuditRecorder.record} hashes. Editing or dropping an entry breaks a
 * link. Accepts entries **newest-first** (as `getAuditLog`/`list` return them).
 * Checks only adjacency, so it validates any contiguous window, not just one
 * containing the `sha256:0` genesis. Empty/single slices are trivially valid.
 */
export async function verifyAuditChain(newestFirst: AuditEntryDTO[]): Promise<boolean> {
  const chrono = [...newestFirst].reverse();
  for (let i = 1; i < chrono.length; i++) {
    const previous = chrono[i - 1];
    const entry = chrono[i];
    // Both are in bounds for this loop; a missing one would mean the array was
    // mutated underneath us, which must fail the chain rather than pass it.
    if (!previous || !entry) return false;
    const expected = await sha256Hex(JSON.stringify(previous));
    if (entry.prevHash !== expected) return false;
  }
  return true;
}

/** The variable part of an audit entry; the recorder fills the rest. */
export interface AuditRecord {
  action: AuditAction;
  result: AuditResult;
  target?: AuditTarget;
  context?: Record<string, unknown>;
}

/**
 * In-memory, append-only audit log for the web data layer.
 *
 * NON-AUTHORITATIVE by design. This is an in-session convenience/verification
 * view — NOT the system of record. Under IL-4/CUI with 7-year retention, the
 * authoritative audit trail is server-side (homeserver → SIEM/archive, WORM,
 * FIPS-encrypted, role-restricted per NIST 800-53 AU-9/AU-11); a browser can't
 * satisfy retention, and the audited client shouldn't be the sole logger of its
 * own behavior. See docs/audit-trail-architecture.md.
 *
 * IL-4: entries live in the JS heap only — never IndexedDB or disk — so they are
 * lost on reload. The `prevHash` field forms a SHA-256 hash-chain so
 * truncation/edits are detectable while the buffer lives (an integrity
 * primitive to carry into the server-side design). The buffer is bounded to the
 * newest `max` entries; eviction is acceptable for an in-memory session log.
 */
export class AuditRecorder {
  private entries: AuditEntryDTO[] = [];
  /** SHA-256 of the previous entry's serialized bytes; genesis is `sha256:0`. */
  private prevHash = "sha256:0";
  private readonly actor: AuditActor;
  private readonly sessionId: string;
  private readonly max: number;

  constructor(actor: AuditActor, sessionId: string, max = 1000) {
    this.actor = actor;
    this.sessionId = sessionId;
    this.max = max;
  }

  /** Append an audit entry and return it. */
  async record(rec: AuditRecord): Promise<AuditEntryDTO> {
    const entry: AuditEntryDTO = {
      ts: new Date().toISOString(),
      version: 1,
      requestId: crypto.randomUUID(),
      actor: this.actor,
      action: rec.action,
      ...(rec.target !== undefined ? { target: rec.target } : {}),
      ...(rec.context !== undefined ? { context: rec.context } : {}),
      result: rec.result,
      sessionId: this.sessionId,
      prevHash: this.prevHash,
    };
    // Hash before mutating state so a crypto failure records nothing (atomic).
    // The next entry chains off this one's serialized bytes.
    const nextHash = await sha256Hex(JSON.stringify(entry));
    this.entries.push(entry);
    this.prevHash = nextHash;
    if (this.entries.length > this.max) this.entries.shift();
    return entry;
  }

  /**
   * A newest-first page of entries, optionally filtered to a room (by
   * `target.roomId`). Newest-first is the natural order for an audit viewer.
   */
  list(roomId: string | null, cursor: string | null, limit: number): Page<AuditEntryDTO> {
    const scoped =
      roomId === null ? this.entries : this.entries.filter((e) => e.target?.roomId === roomId);
    return paginate([...scoped].reverse(), cursor, limit);
  }
}
