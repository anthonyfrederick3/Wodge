import { Direction, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import type { Page } from "@chat/contracts/dtos/page";
import type { SearchHitDTO, SearchQueryDTO } from "@chat/contracts/dtos/search";
import { fuzzyMatchesText } from "@chat/contracts/search/fuzzy";
import {
  isEmptyQuery,
  matchesFilters,
  matchesText,
  searchNeedle,
} from "@chat/contracts/search/matcher";
import { parseSearchQuery, type SearchQueryAST } from "@chat/contracts/search/query-parser";
import type { Logger } from "../../lib/log";
import {
  EncryptedSearchIndex,
  type IndexedMessage,
  wireSearchIndexMaintenance,
} from "./encrypted-search-index";
import {
  applySpaceScope,
  buildSearchBody,
  CRAWL_EVENT_BUDGET_PER_SEARCH,
  CRAWL_PAGE_SIZE,
  type CrawlBudget,
  encryptedRoomsInScope,
  indexableFromLoadedTimeline,
  indexableFromMatrixEvent,
  indexEntryToHit,
  isSearchUnsupportedError,
  localSearchPage,
  resolveSearchScope,
  searchLoadedTimelines,
  searchResultToHit,
} from "./search-helpers";
import { translateActionError } from "./sdk-errors";
import { requirePositiveLimit } from "./web-utils";

/**
 * The message-search subsystem, extracted from the WebDataLayer god file (A5). Owns the
 * encrypted-room index + the local-search snapshot cache and orchestrates the (pure)
 * search-helpers. It reads the CURRENT client via `currentClient()` rather than a captured
 * copy, so the session-guard invariant (S4 — a retired session's in-flight crawl must NOT
 * repopulate the index/cache that logout cleared) holds exactly as before: every guard
 * compares the crawl's `client` against the layer's live client.
 */
export class WebSearchService {
  private readonly searchIndex = new EncryptedSearchIndex();
  private localSearchCache: { key: string; hits: SearchHitDTO[] } | null = null;
  private detachMaintenance: (() => void) | null = null;
  private readonly currentClient: () => MatrixClient | null;
  private readonly logger: Logger | undefined;

  constructor(currentClient: () => MatrixClient | null, logger: Logger | undefined) {
    this.currentClient = currentClient;
    this.logger = logger;
  }

  /** Wire index maintenance (keeps the index honest against redactions) for a fresh client. */
  attach(client: MatrixClient): void {
    this.detachMaintenance = wireSearchIndexMaintenance(client, this.searchIndex);
  }

  /** Tear down on logout: stop maintenance + drop all session-scoped decrypted content. */
  detach(): void {
    if (this.detachMaintenance) {
      this.detachMaintenance();
      this.detachMaintenance = null;
    }
    this.searchIndex.clear();
    this.localSearchCache = null;
  }

  async search(
    client: MatrixClient,
    query: SearchQueryDTO,
    cursor: string | null,
    limit: number,
  ): Promise<Page<SearchHitDTO>> {
    requirePositiveLimit(limit);
    const ast = parseSearchQuery(query.raw);
    if (isEmptyQuery(ast)) return { items: [] };
    // Resolve `in:`/`in-space:` to the room ids they allow (null = neither
    // present), then narrow further for a space-kind scope (the space's direct
    // children — the `in-space:` operator's semantics). An empty set means the
    // scope/filters named nothing we know about → no results (never a silent
    // match-all). Parity with InMemory.
    const allowed = applySpaceScope(client, query.scope, resolveSearchScope(client, ast));
    if (allowed !== null && allowed.size === 0) return { items: [] };
    // A room-scoped search that names a room outside the in:/in-space set can't
    // match anything — short-circuit before touching the server.
    const roomScope = query.scope.kind === "room" ? query.scope.id : null;
    if (roomScope !== null && allowed !== null && !allowed.has(roomScope)) return { items: [] };

    // The homeserver `/search` requires a non-empty `search_term`, so a
    // filter-only query (e.g. `from:@alice`, `after:2026-06-01`, `has:link`,
    // `in:HR`) can't use it — serve those from the local scan (loaded timelines
    // merged with the encrypted-room index), which applies the filters without a
    // text term. Cursors are namespaced so paging stays on one backend: "l:" is
    // an in-progress local scan, "f:" the fuzzy fallback, "s:" the server's
    // `next_batch`, and "e:" encrypted-index hits chained after the server.
    const needle = searchNeedle(ast);
    // One crawl budget for the WHOLE call — an exact pass + its fuzzy fallback
    // share it, so a single search never costs more than one budget of fetches.
    const crawlBudget = { remaining: CRAWL_EVENT_BUDGET_PER_SEARCH };
    // Everything that decides the snapshot goes in the key, STRUCTURALLY.
    //
    // The scope discriminator has to be there in full — collapsing two space
    // scopes, or a space and global, would let a cursor resume against a
    // snapshot stored for a different scope's first page. But joining with a
    // separator is not enough on its own: `raw` is whatever the user typed, and
    // a space id is an unconstrained string, so `("q|space:s", room "r")` and
    // `("q", space "s|room:r")` produce the same joined key. On a RESUME that
    // returns one query's hits under another's cursor, potentially from a scope
    // the user did not search.
    //
    // `sort` is in the key although the ordering below does not yet consult it,
    // so removing it breaks no test — verified by mutation. It stays because
    // the DTO says it selects an ordering: the day that is wired, the cache is
    // already correct rather than serving a snapshot ordered the other way.
    const cacheKey = (backend: "l" | "f" | "e"): string =>
      JSON.stringify([
        backend,
        query.raw,
        // The union FLATTENED, not the object. `JSON.stringify` follows
        // insertion order, so `{ kind, id }` and `{ id, kind }` — the same
        // scope, built at two call sites — would serialize differently. That is
        // a cache MISS, and a miss on a resume is not harmless: the snapshot
        // exists precisely so a cursor page is not recomputed against live
        // data, which duplicates or skips hits as messages arrive.
        query.scope.kind,
        query.scope.kind === "global" ? null : query.scope.id,
        query.sort,
      ]);
    if (needle === "" || cursor?.startsWith("l:") === true) {
      const offset = cursor?.startsWith("l:") === true ? cursor.slice(2) : null;
      return localSearchPage(
        await this.snapshotHits(cacheKey("l"), offset, () =>
          this.localHitsWithIndex(client, ast, query.scope, allowed, crawlBudget),
        ),
        offset,
        limit,
      );
    }
    // Continue paging a fuzzy fallback (started below when the server found no
    // exact hits) over the loaded messages + the encrypted-room index.
    if (cursor?.startsWith("f:") === true) {
      return localSearchPage(
        await this.snapshotHits(cacheKey("f"), cursor, () =>
          this.localHitsWithIndex(client, ast, query.scope, allowed, crawlBudget, true),
        ),
        cursor.slice(2),
        limit,
        "f:",
      );
    }
    // Continue paging encrypted-index hits chained after the server's last page.
    if (cursor?.startsWith("e:") === true) {
      return localSearchPage(
        await this.snapshotHits(cacheKey("e"), cursor, () =>
          this.encryptedIndexHits(client, ast, query.scope, allowed, crawlBudget),
        ),
        cursor.slice(2),
        limit,
        "e:",
      );
    }
    const nextBatch = cursor?.startsWith("s:") === true ? cursor.slice(2) : undefined;
    try {
      // Server-side full-history search — the homeserver indexes all messages, so
      // nothing is fetched or stored locally (IL-4-clean). Encrypted rooms are the
      // exception: the server only sees ciphertext there, so their content comes
      // from the client-side index, chained AFTER the server's pages (below).
      const page = await this.searchServer(client, query, ast, nextBatch, limit, allowed);
      if (page.nextCursor !== undefined) return page; // more server pages first
      // The server just exhausted → chain into encrypted-room index hits, filling
      // the remainder of this page and continuing via `e:` cursors (which slice
      // the snapshot stored here).
      const indexHits = await this.snapshotHits(cacheKey("e"), null, () =>
        this.encryptedIndexHits(client, ast, query.scope, allowed, crawlBudget),
      );
      if (indexHits.length > 0) {
        const taken = indexHits.slice(0, Math.max(0, limit - page.items.length));
        const items = [...page.items, ...taken];
        return taken.length < indexHits.length
          ? { items, nextCursor: `e:${String(taken.length)}` }
          : { items };
      }
      // Nothing anywhere on the first page → fall back to typo-tolerant matching
      // over the loaded messages + index (the server's index is exact/whole-word
      // and can't do fuzzy), so a misspelled term still surfaces results. Flagged
      // `fuzzy` for the UI; subsequent pages ride the `f:` cursor above.
      if (cursor === null && page.items.length === 0) {
        return localSearchPage(
          await this.snapshotHits(cacheKey("f"), null, () =>
            this.localHitsWithIndex(client, ast, query.scope, allowed, crawlBudget, true),
          ),
          null,
          limit,
          "f:",
        );
      }
      return page;
    } catch (err) {
      // Only degrade to the local scan when the homeserver doesn't support
      // /search (older/restricted servers), and only on the first page. Real
      // failures — network, 5xx, auth — must surface, not masquerade as
      // "no results".
      if (cursor === null && isSearchUnsupportedError(err)) {
        return localSearchPage(
          await this.snapshotHits(cacheKey("l"), null, () =>
            this.localHitsWithIndex(client, ast, query.scope, allowed, crawlBudget),
          ),
          null,
          limit,
        );
      }
      throw translateActionError(err, "search messages");
    }
  }

  /**
   * Serve local-search hits for one query snapshot (PERF-2): the FIRST page
   * (null cursor) always recomputes and stores; cursor pages reuse the stored
   * set when the key still matches — skipping the rescan/crawl AND keeping
   * offsets stable while live messages arrive. A cursor whose snapshot is gone
   * (evicted by another query, or a new session) recomputes honestly.
   */
  private async snapshotHits(
    key: string,
    cursor: string | null,
    compute: () => Promise<SearchHitDTO[]>,
  ): Promise<SearchHitDTO[]> {
    if (cursor !== null && this.localSearchCache?.key === key) {
      return this.localSearchCache.hits;
    }
    // `compute` crawls + decrypts, so a logout/re-login can land during it.
    // Capture the session and only write the snapshot if it's still ours — else
    // a retired session's decrypted hit bodies would repopulate the cache that
    // teardown just cleared (same rule as the crawl; S4).
    const client = this.currentClient();
    const hits = await compute();
    if (this.currentClient() === client) this.localSearchCache = { key, hits };
    return hits;
  }

  /**
   * The local search corpus: the loaded-timeline scan merged with the
   * encrypted-room index (deduped by event id — an encrypted room's loaded
   * events are in both), newest first. Backs the filter-only, fuzzy, and
   * server-unsupported paths so encrypted history participates in all of them.
   */
  private async localHitsWithIndex(
    client: MatrixClient,
    ast: SearchQueryAST,
    scope: SearchQueryDTO["scope"],
    allowed: Set<string> | null,
    crawlBudget: CrawlBudget,
    fuzzy = false,
  ): Promise<SearchHitDTO[]> {
    const loaded = searchLoadedTimelines(ast, scope, client, allowed, fuzzy);
    const indexHits = await this.encryptedIndexHits(
      client,
      ast,
      scope,
      allowed,
      crawlBudget,
      fuzzy,
    );
    const seen = new Set(loaded.map((h) => h.eventId));
    const merged = [...loaded, ...indexHits.filter((h) => !seen.has(h.eventId))];
    merged.sort((a, b) => b.ts - a.ts);
    return merged;
  }

  /**
   * Matching hits from the encrypted-room index for the rooms in scope, newest
   * first — crawling more history first (budgeted; see crawlEncryptedRooms).
   * Empty when the scope holds no encrypted rooms, so unencrypted-only setups
   * (and the structural test fakes without `hasEncryptionStateEvent`) never pay
   * for any of this.
   */
  private async encryptedIndexHits(
    client: MatrixClient,
    ast: SearchQueryAST,
    scope: SearchQueryDTO["scope"],
    allowed: Set<string> | null,
    crawlBudget: CrawlBudget,
    fuzzy = false,
  ): Promise<SearchHitDTO[]> {
    const rooms = encryptedRoomsInScope(client, scope, allowed);
    if (rooms.length === 0) return [];
    await this.crawlEncryptedRooms(client, rooms, crawlBudget);
    const textMatches = fuzzy ? fuzzyMatchesText : matchesText;
    return this.searchIndex
      .entriesFor(new Set(rooms.map((r) => r.roomId)))
      .filter(
        (e) =>
          textMatches(e.body, ast) &&
          matchesFilters({ senderId: e.senderId, ts: e.ts, body: e.body, msgType: e.msgType }, ast),
      )
      .map((e) => indexEntryToHit(e, client, fuzzy));
  }

  /**
   * Fill the encrypted-room index (E2EE, M5 slice 7): seed each room from its
   * already-decrypted loaded timeline (free), then page backward through
   * `/messages`, decrypting as we go, within a per-call event budget so the
   * first search stays responsive — progress is remembered per room and later
   * searches resume where this one stopped. Best-effort: a crawl failure leaves
   * the index partial (logged), it never fails the search. Session-guarded —
   * aborts if logout/re-login retires `client` mid-crawl.
   */
  private async crawlEncryptedRooms(
    client: MatrixClient,
    rooms: Room[],
    budget: CrawlBudget,
  ): Promise<void> {
    for (const room of rooms) {
      // Same session guard between rooms — the loaded-timeline seed below must
      // not write a retired session's content into the (cleared) index either.
      if (this.currentClient() !== client) return;
      this.searchIndex.add(indexableFromLoadedTimeline(room));
      let state = this.searchIndex.crawlState(room.roomId);
      // Structural guard: fakes (and non-REST layers) without the messages API
      // search what's loaded/indexed but can't crawl deeper.
      const createMessagesRequest = (
        client as { createMessagesRequest?: MatrixClient["createMessagesRequest"] }
      ).createMessagesRequest;
      if (typeof createMessagesRequest !== "function") continue;
      while (
        !state.done &&
        budget.remaining > 0 &&
        !this.searchIndex.isFull() &&
        this.currentClient() === client
      ) {
        let chunk: Awaited<ReturnType<MatrixClient["createMessagesRequest"]>>["chunk"];
        let nextToken: string | null;
        try {
          const resp = await client.createMessagesRequest(
            room.roomId,
            state.token,
            CRAWL_PAGE_SIZE,
            Direction.Backward,
          );
          chunk = resp.chunk;
          nextToken = resp.end ?? null;
        } catch (err) {
          this.logger?.warn(
            { event: "e2ee.search_crawl_failed", module: "data/web/WebDataLayer", error: err },
            "Encrypted-room history crawl failed; search over a partial index",
          );
          break;
        }
        // Logout/re-login may have completed while the request was outstanding:
        // detachActiveClient CLEARED the index for the next session, so this
        // response must be dropped — indexing it would resurrect the old
        // session's decrypted content. (The while-condition check above only
        // guards the iteration START, not the awaits inside it.)
        if (this.currentClient() !== client) return;
        budget.remaining -= Math.max(chunk.length, 1);
        const entries: IndexedMessage[] = [];
        for (const raw of chunk) {
          // /messages returns wire-format events; decryption needs a MatrixEvent
          // (with its room id — some servers omit it on the chunk).
          const event = new MatrixEvent({ ...raw, room_id: room.roomId });
          if (event.getType() === "m.room.encrypted") {
            const decrypt = (
              client as { decryptEventIfNeeded?: MatrixClient["decryptEventIfNeeded"] }
            ).decryptEventIfNeeded;
            if (typeof decrypt !== "function") continue;
            try {
              await client.decryptEventIfNeeded(event);
            } catch {
              continue; // no keys for this event — same gap the 🔒 placeholder shows
            }
          }
          const entry = indexableFromMatrixEvent(event, room.roomId);
          if (entry) entries.push(entry);
        }
        // Same guard after the per-event decrypt awaits, before any mutation.
        if (this.currentClient() !== client) return;
        this.searchIndex.add(entries);
        // An absent end-token or an empty page means history start was reached.
        state = { token: nextToken, done: nextToken === null || chunk.length === 0 };
        this.searchIndex.setCrawlState(room.roomId, state);
      }
      // The cap makes older history unindexable — stop burning budget on it.
      if (this.searchIndex.isFull() && !state.done) {
        this.searchIndex.setCrawlState(room.roomId, { ...state, done: true });
      }
      if (budget.remaining <= 0) return;
    }
  }

  /**
   * One page of homeserver `/search` results, mapped to `SearchHitDTO`. The
   * server matches the free-text term and the natively-passed filters (room
   * scope, fully-qualified `from:`); the rest (`before:`/`after:`/`type:`/`has:`
   * and bare `from:`) are applied as a post-filter, so a page may return fewer
   * than `limit` hits — paging continues via `next_batch`. (`has:` is never sent
   * to the server — see `buildSearchBody`.)
   */
  private async searchServer(
    client: MatrixClient,
    query: SearchQueryDTO,
    ast: SearchQueryAST,
    nextBatch: string | undefined,
    limit: number,
    allowed: Set<string> | null,
  ): Promise<Page<SearchHitDTO>> {
    const resp = await client.search({
      body: buildSearchBody(query, ast, limit, allowed),
      ...(nextBatch !== undefined ? { next_batch: nextBatch } : {}),
    });
    const roomEvents = resp.search_categories.room_events;
    const items = (roomEvents.results ?? [])
      .map((r) => searchResultToHit(r, client))
      // The server is asked to scope to `allowed` via the `rooms` filter; the
      // room-id check here is belt-and-suspenders in case it returns a stray.
      .filter(
        (h) =>
          (allowed === null || allowed.has(h.roomId)) &&
          matchesFilters(
            { senderId: h.senderId, ts: h.ts, body: h.snippet, msgType: h.msgType },
            ast,
          ),
      );
    const token = roomEvents.next_batch;
    return token !== undefined ? { items, nextCursor: `s:${token}` } : { items };
  }
}
