import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { useSearch } from "../../hooks/search/useSearch";
import { SearchResultsList } from "./SearchResultsList";

/** A minimal `useSearch` return with the fields SearchResultsList reads. */
function fakeResults(
  overrides: Partial<ReturnType<typeof useSearch>>,
): ReturnType<typeof useSearch> {
  return {
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
    isPlaceholderData: false,
    effectiveQuery: null,
    ...overrides,
  } as unknown as ReturnType<typeof useSearch>;
}

describe("SearchResultsList", () => {
  it("labels the empty state with the typed term before effectiveQuery populates", () => {
    // The debounce window on a first search: a term is typed but the debounced
    // query (effectiveQuery) is still null. The empty label must use the typed
    // term, not render `No messages match “”`.
    render(
      <SearchResultsList
        results={fakeResults({ data: { items: [] }, effectiveQuery: null })}
        fallbackTerm="budget"
        onSelect={vi.fn()}
        renderMeta={() => null}
      />,
    );
    expect(screen.getByText(/No messages match “budget”\./)).toBeInTheDocument();
  });

  it("prefers effectiveQuery.raw over the fallback once results have settled", () => {
    render(
      <SearchResultsList
        results={fakeResults({
          data: { items: [] },
          effectiveQuery: { raw: "settled", scope: { kind: "global" }, sort: "recent" },
        })}
        fallbackTerm="typing"
        onSelect={vi.fn()}
        renderMeta={() => null}
      />,
    );
    expect(screen.getByText(/No messages match “settled”\./)).toBeInTheDocument();
  });
});
