/**
 * In-memory index of decrypted message bodies for ENCRYPTED rooms (E2EE, M5
 * slice 7). The homeserver's `/search` only sees ciphertext there, so
 * full-history content search runs client-side over this index instead.
 *
 * Deliberately memory-only (never written to disk): the IL-4 posture's crypto
 * carve-out covers key material, not message content — a persisted (even
 * encrypted) message index is a data-at-rest decision that stays deferred, like
 * outbound-queue persistence. The index is rebuilt per session by re-fetching +
 * decrypting history on demand (see the crawler in WebDataLayer); the cost is
 * bandwidth per session, bounded by the crawl budget and the entry cap here.
 *
 * Session-scoped: the owner MUST `clear()` it on logout/teardown so nothing
 * leaks into the next sign-in (the same cross-account rule as the query cache).
 */

import { RoomEvent, type MatrixClient, type MatrixEvent } from "matrix-js-sdk";

export interface IndexedMessage {
  eventId: string;
  roomId: string;
  senderId: string;
  ts: number;
  body: string;
  msgType: string;
}

/** Per-room backward-crawl progress (`/messages` pagination). */
export interface CrawlState {
  /** The next backward pagination token, or null when crawling hasn't started. */
  token: string | null;
  /** True when history start was reached — or the entry cap makes older history unindexable. */
  done: boolean;
}

/**
 * Global entry cap. At ~150 bytes per typical entry this bounds the index to a
 * few MB; when full, NEWEST messages win (a backward crawl that hits the cap
 * stops, and fresher messages evict the oldest held).
 */
const DEFAULT_MAX_ENTRIES = 20_000;

export class EncryptedSearchIndex {
  /** eventId → entry. One flat map: dedupe + redaction removal are O(1). */
  private entries = new Map<string, IndexedMessage>();
  private crawl = new Map<string, CrawlState>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  /**
   * Add entries (already-decrypted message bodies). Duplicates (by event id)
   * are ignored — first write wins, so the loaded-timeline seed (aggregated,
   * freshest content) isn't clobbered by a later crawl of the same event.
   * Over the cap, newest-wins: an incoming entry newer than the oldest held
   * evicts it; older incoming entries are rejected (the crawl is done then).
   * Returns how many entries were actually added.
   */
  add(messages: IndexedMessage[]): number {
    let added = 0;
    // Lazily-built eviction order (oldest first) — only when the cap bites.
    let evictable: IndexedMessage[] | null = null;
    for (const message of messages) {
      if (this.entries.has(message.eventId)) continue;
      if (this.entries.size >= this.maxEntries) {
        evictable ??= [...this.entries.values()].sort((a, b) => a.ts - b.ts);
        const oldest = evictable[0];
        // Presence rather than length: same guard, and it narrows the type.
        if (!oldest) continue; // pathological cap of 0
        if (message.ts <= oldest.ts) continue;
        this.entries.delete(oldest.eventId);
        evictable.shift();
        // Keep the eviction order correct for subsequent admissions this batch.
        insertByTs(evictable, message);
      }
      this.entries.set(message.eventId, message);
      added += 1;
    }
    return added;
  }

  /** Entries for the given rooms (null = all), newest first. */
  entriesFor(roomIds: ReadonlySet<string> | null): IndexedMessage[] {
    const hits: IndexedMessage[] = [];
    for (const entry of this.entries.values()) {
      if (roomIds === null || roomIds.has(entry.roomId)) hits.push(entry);
    }
    hits.sort((a, b) => b.ts - a.ts);
    return hits;
  }

  /** Drop one entry — a redacted message must stop surfacing in results. */
  remove(eventId: string): void {
    this.entries.delete(eventId);
  }

  /** Session teardown: drop all content AND crawl progress. */
  clear(): void {
    this.entries.clear();
    this.crawl.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  isFull(): boolean {
    return this.entries.size >= this.maxEntries;
  }

  crawlState(roomId: string): CrawlState {
    return this.crawl.get(roomId) ?? { token: null, done: false };
  }

  setCrawlState(roomId: string, state: CrawlState): void {
    this.crawl.set(roomId, state);
  }
}

/** Insert into a ts-ascending array, keeping it sorted (small arrays, rare path). */
function insertByTs(sorted: IndexedMessage[], message: IndexedMessage): void {
  const at = sorted.findIndex((e) => e.ts > message.ts);
  if (at === -1) sorted.push(message);
  else sorted.splice(at, 0, message);
}

/**
 * Keep the index honest against redactions: when any room reports one, drop the
 * redacted event's entry — indexed content must not outlive its redaction.
 * Returns a detach function; the owner wires it for the session's lifetime and
 * detaches on teardown (alongside `clear()`).
 */
export function wireSearchIndexMaintenance(
  client: MatrixClient,
  index: EncryptedSearchIndex,
): () => void {
  const onRedaction = (redaction: MatrixEvent): void => {
    const redactedId = (redaction.event as { redacts?: string }).redacts;
    if (redactedId !== undefined) index.remove(redactedId);
  };
  client.on(RoomEvent.Redaction, onRedaction);
  return () => {
    client.off(RoomEvent.Redaction, onRedaction);
  };
}
