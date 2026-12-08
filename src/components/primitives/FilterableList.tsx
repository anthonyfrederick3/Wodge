import { useState, type ReactNode } from "react";
import { AsyncStates } from "./AsyncStates";
import { Input } from "./Input";

/**
 * The shared scaffold for the manage console's list views (server users, server
 * rooms, cross-room members): a search box, the async loading/error/empty
 * ladder, and a `<ul>` of bordered-card rows. Each view supplies its items, a
 * per-item `matches` predicate, a key, and a row renderer — the outer chrome
 * (filter state, empty-vs-no-match copy, card wrapper) lives here so the three
 * views can't drift apart (RC1).
 *
 * `header` renders above the filter (e.g. a description + create form). The row
 * `<li>` wrapper is provided; `renderRow` fills its contents.
 */
export function FilterableList<T>({
  items,
  isLoading,
  isError,
  errorMessage,
  matches,
  getKey,
  renderRow,
  filterLabel,
  filterPlaceholder,
  loadingLabel,
  errorLabel,
  emptyLabel,
  noMatchLabel,
  header,
  intro,
  listGapClassName = "gap-2",
}: {
  items: T[];
  isLoading: boolean;
  isError: boolean;
  errorMessage?: string | undefined;
  /** True when `item` matches the lowercased, trimmed search `needle`. */
  matches: (item: T, needle: string) => boolean;
  getKey: (item: T) => string;
  renderRow: (item: T) => ReactNode;
  filterLabel: string;
  filterPlaceholder: string;
  loadingLabel: string;
  errorLabel: string;
  /** Shown when there are no items at all. */
  emptyLabel: string;
  /** Shown when a filter matches nothing. */
  noMatchLabel: string;
  /** Optional block above the filter (description, create form). */
  header?: ReactNode;
  /** Optional short intro line above everything. */
  intro?: ReactNode;
  /** Row spacing on the `<ul>` (members use gap-3). */
  listGapClassName?: string;
}) {
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const shown = needle === "" ? items : items.filter((item) => matches(item, needle));

  return (
    <div className="flex flex-col gap-3">
      {intro}
      {header}
      <Input
        type="search"
        value={filter}
        onChange={(e) => {
          setFilter(e.target.value);
        }}
        placeholder={filterPlaceholder}
        aria-label={filterLabel}
        className="text-sm"
      />
      <AsyncStates
        isLoading={isLoading}
        isError={isError}
        errorMessage={errorMessage}
        isEmpty={shown.length === 0}
        loadingLabel={loadingLabel}
        errorLabel={errorLabel}
        emptyLabel={needle === "" ? emptyLabel : noMatchLabel}
      >
        <ul className={`flex flex-col ${listGapClassName}`}>
          {shown.map((item) => (
            <li key={getKey(item)} className="rounded-md border border-border px-3 py-2">
              {renderRow(item)}
            </li>
          ))}
        </ul>
      </AsyncStates>
    </div>
  );
}
