import { useMemo, type ReactNode } from "react";
import type { SearchHitDTO } from "@chat/contracts/dtos/search";
import type { useSearch } from "../../hooks/search/useSearch";
import { searchTerms } from "../../lib/search-highlight";
import { AsyncStates } from "../primitives/AsyncStates";
import { HighlightedText } from "../primitives/HighlightedText";

/**
 * The shared results body for the message-search surfaces (cross-room global
 * search, in-room search): the async loading/error/empty ladder, the
 * "Updating…" / "similar results" notices, and the clickable hit rows with a
 * highlighted snippet. The two surfaces differ only in chrome, per-hit META
 * (global bolds the room, in-room bolds the sender), and spacing — supplied via
 * `renderMeta` and the className props — so the skeleton lives here once (RC4).
 *
 * Takes the `useSearch` result directly and derives the shown query + highlight
 * terms + updating flag from it (that derivation was duplicated too).
 */
export function SearchResultsList({
  results,
  fallbackTerm,
  onSelect,
  renderMeta,
  listClassName = "",
  rowPaddingClassName = "px-2",
  noticeClassName = "px-1 pb-1",
  asyncClassName,
}: {
  results: ReturnType<typeof useSearch>;
  /**
   * The currently-typed term, used to label the empty state before the
   * debounced query's `effectiveQuery` has populated — otherwise the first
   * search flashes `No messages match “”` during the debounce window.
   */
  fallbackTerm: string;
  onSelect: (hit: SearchHitDTO) => void;
  renderMeta: (hit: SearchHitDTO) => ReactNode;
  /** Extra classes appended to the `<ul>` base. */
  listClassName?: string;
  /** Padding on each hit button. */
  rowPaddingClassName?: string;
  /** Padding on the Updating / similar-results notice lines. */
  noticeClassName?: string;
  /** Passed through to AsyncStates for its message padding. */
  asyncClassName?: string;
}) {
  const hits = results.data?.items ?? [];
  // Derive terms + labels from the query the SHOWN hits belong to (not the raw
  // input): under keepPreviousData old hits linger while a new query settles, so
  // labeling by the typed text would mislabel them. Falls back before any data.
  const shownRaw = results.effectiveQuery?.raw ?? fallbackTerm;
  // Parse the highlight terms once per query, not once per result row.
  const terms = useMemo(() => searchTerms(shownRaw), [shownRaw]);
  const updating = results.isPlaceholderData;

  return (
    <AsyncStates
      isLoading={results.isLoading}
      isError={results.isError}
      errorMessage={results.error?.message}
      isEmpty={hits.length === 0}
      loadingLabel="Searching…"
      errorLabel="Couldn't search messages"
      emptyLabel={`No messages match “${shownRaw}”.`}
      {...(asyncClassName !== undefined ? { className: asyncClassName } : {})}
    >
      {updating && <p className={`${noticeClassName} text-xs text-fg-muted`}>Updating…</p>}
      {hits.some((h) => h.fuzzy === true) && (
        <p className={`${noticeClassName} text-xs text-fg-muted`}>
          No exact matches — showing similar results.
        </p>
      )}
      <ul className={`flex flex-col divide-y divide-border ${listClassName}`}>
        {hits.map((hit) => (
          <li key={hit.eventId}>
            <button
              type="button"
              onClick={() => {
                onSelect(hit);
              }}
              className={`flex w-full flex-col gap-0.5 ${rowPaddingClassName} py-2 text-left hover:bg-surface-muted focus:bg-surface-muted focus:outline-none`}
            >
              {renderMeta(hit)}
              {/* Snippet split into plain-text segments with matches in <mark> —
                  structural, never injected HTML (XSS-safe). */}
              <HighlightedText
                text={hit.snippet}
                terms={terms}
                className="line-clamp-2 text-sm text-fg"
              />
            </button>
          </li>
        ))}
      </ul>
    </AsyncStates>
  );
}
