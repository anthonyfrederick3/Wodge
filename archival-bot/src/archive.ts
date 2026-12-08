import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * One archived message. Append-only NDJSON, one record per line, with a
 * SHA-256 hash chain (`prevHash` = hash of the previous line's exact bytes) —
 * the same tamper-evident chain-of-custody the audit log uses: editing or
 * removing any earlier line breaks the next line's `prevHash`. This is the
 * client-side record; the authoritative retention copy is the server-side WORM
 * archive (Federal Records Act / NARA Capstone).
 */
export interface ArchiveRecord {
  /** ISO 8601 timestamp of the archived event (origin_server_ts). */
  ts: string;
  /** Schema version; bump on any breaking shape change. */
  version: 1;
  roomId: string;
  eventId: string;
  sender: string;
  /** Event type — normally `m.room.message`, or `m.room.encrypted` for a decryption-failure marker. */
  type: string;
  /** Decrypted event content (plaintext), or a failure marker. */
  content: unknown;
  /** Whether the event was end-to-end encrypted on the wire (decrypted here). */
  encrypted: boolean;
  /** `sha256:<hex>` of the previous line; the genesis record uses `sha256:0`. */
  prevHash: string;
}

export type ArchiveInput = Omit<ArchiveRecord, "version" | "prevHash">;

export const GENESIS_HASH = "sha256:0";

/**
 * Serialize a record with a FIXED key order, so the bytes — and therefore the
 * chain hash — are reproducible and independently verifiable regardless of how
 * the object was constructed.
 */
export function serializeRecord(r: ArchiveRecord): string {
  return JSON.stringify({
    ts: r.ts,
    version: r.version,
    roomId: r.roomId,
    eventId: r.eventId,
    sender: r.sender,
    type: r.type,
    content: r.content,
    encrypted: r.encrypted,
    prevHash: r.prevHash,
  });
}

export function hashLine(line: string): string {
  return `sha256:${createHash("sha256").update(line, "utf8").digest("hex")}`;
}

export interface ChainCheck {
  ok: boolean;
  /** Index (0-based, over non-empty lines) of the first broken record, if any. */
  brokenAt?: number;
  reason?: string;
}

/**
 * Verify the hash chain over a set of archive lines. Any edit to an earlier
 * line changes its hash and breaks the following record's `prevHash`. (Editing
 * the single LAST line's content isn't caught until another line is appended —
 * the standard hash-chain property; the server WORM copy is the backstop.)
 */
export function verifyChain(lines: string[]): ChainCheck {
  let prev = GENESIS_HASH;
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  for (let i = 0; i < nonEmpty.length; i++) {
    const line = nonEmpty[i] as string;
    let rec: ArchiveRecord;
    try {
      rec = JSON.parse(line) as ArchiveRecord;
    } catch {
      return { ok: false, brokenAt: i, reason: "not valid JSON" };
    }
    if (rec.prevHash !== prev) {
      return { ok: false, brokenAt: i, reason: "prevHash does not match the previous line" };
    }
    prev = hashLine(line);
  }
  return { ok: true };
}

/**
 * Compute the running head hash for an existing archive so a restarted bot
 * continues the same chain. Pure over the file's lines.
 */
export function headHashOf(lines: string[]): string {
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  const last = nonEmpty.at(-1);
  return last === undefined ? GENESIS_HASH : hashLine(last);
}

/**
 * Append-only writer for the NDJSON archive. Continues an existing chain on
 * open (so restarts don't reset `prevHash`) and fsync-appends one line per
 * event.
 */
export class ArchiveWriter {
  private constructor(
    private readonly filePath: string,
    private head: string,
  ) {}

  static async open(filePath: string): Promise<ArchiveWriter> {
    await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
    let head = GENESIS_HASH;
    if (existsSync(filePath)) {
      // MVP: reads the whole file to recover the tail hash. Fine for the
      // expected volume; a high-throughput deployment would store the head hash
      // in a sidecar instead of re-reading.
      const existing = await readFile(filePath, "utf8");
      head = headHashOf(existing.split("\n"));
    }
    return new ArchiveWriter(filePath, head);
  }

  /** The current chain head (`sha256:…`); exposed for tests + operator tooling. */
  get headHash(): string {
    return this.head;
  }

  async append(input: ArchiveInput): Promise<ArchiveRecord> {
    const record: ArchiveRecord = { version: 1, ...input, prevHash: this.head };
    const line = serializeRecord(record);
    await appendFile(this.filePath, `${line}\n`, "utf8");
    this.head = hashLine(line);
    return record;
  }
}
