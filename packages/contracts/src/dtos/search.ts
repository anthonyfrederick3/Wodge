/**
 * What the search query targets.
 */
export type SearchScope =
  | { kind: "global" }
  | { kind: "space"; id: string }
  | { kind: "room"; id: string };

/**
 * Ordering of search hits within a page.
 */
export type SortOrder = "relevance" | "recent" | "oldest";

/**
 * Argument to `search`. The raw query string is parsed by the shared
 * `parseSearchQuery` (`@chat/contracts/search/query-parser`) into a
 * `SearchQueryAST`, so both data layers interpret the query language (design
 * spec §12) identically. The parser is implemented; wiring it into each layer's
 * search — so `from:`/`in:`/`before:`… actually filter rather than being treated
 * as free text — is in progress (see the roadmap).
 */
export interface SearchQueryDTO {
  raw: string;
  scope: SearchScope;
  sort: SortOrder;
}

/**
 * A single search result row, denormalized for direct rendering.
 *
 * `encryptedNoKeys` is `true` for E2EE-room hits where the data layer could
 * index metadata but not body. The UI substitutes a placeholder snippet and
 * still allows navigating to the event in context.
 */
export interface SearchHitDTO {
  eventId: string;
  roomId: string;
  roomName: string;
  senderId: string;
  senderDisplayName: string;
  ts: number;
  /**
   * Plain message text (arbitrary user content) — NOT HTML and NOT marked-up.
   * Producers set the plain body; the UI highlights matched terms structurally
   * (`HighlightedText` builds real `<mark>` elements around ranges), so it renders
   * as text — never injected HTML, nothing to sanitize. Keep it a plain string:
   * don't put markup here, or a renderer would have to sanitize it.
   */
  snippet: string;
  msgType: string;
  hasAttachment: boolean;
  encryptedNoKeys: boolean;
  /**
   * `true` for a typo-tolerant ("fuzzy") hit returned because the exact text
   * search found nothing — so the UI can label results as "similar" rather than
   * exact. Absent/`false` for exact hits.
   */
  fuzzy?: boolean;
}
