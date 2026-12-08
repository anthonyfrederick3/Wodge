import { Fragment } from "react";
import { splitHighlights } from "../../lib/search-highlight";

/**
 * Render `text` with `terms` wrapped in `<mark>`. The highlight is structural
 * (real DOM nodes built from split plain-text segments), never injected HTML —
 * so it stays XSS-safe even though search snippets are arbitrary message bodies.
 * `className` lands on the wrapping span so callers keep control of layout (e.g.
 * `line-clamp-2`).
 *
 * Takes already-parsed `terms` (via `searchTerms`) rather than the raw query so
 * a result list can parse the query once and reuse it across every row, instead
 * of re-parsing per snippet on each keystroke.
 */
export function HighlightedText({
  text,
  terms,
  className,
}: {
  text: string;
  terms: string[];
  className?: string;
}) {
  const segments = splitHighlights(text, terms);
  return (
    <span className={className}>
      {segments.map((seg, i) =>
        seg.match ? (
          <mark key={`${String(i)}:${seg.value}`} className="rounded-sm bg-primary/25 text-fg">
            {seg.value}
          </mark>
        ) : (
          <Fragment key={`${String(i)}:${seg.value}`}>{seg.value}</Fragment>
        ),
      )}
    </span>
  );
}
