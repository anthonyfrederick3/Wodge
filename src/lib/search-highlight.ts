/**
 * Client-side search-term highlighting. Kept separate from the React component
 * so the parsing/segmentation is pure and unit-testable, and so highlighting is
 * structural (real DOM nodes) rather than injected HTML — no `<mark>` strings,
 * no `dangerouslySetInnerHTML`, nothing to sanitize.
 */

import { highlightTerms, parseSearchQuery } from "@chat/contracts/search/query-parser";

/** One run of snippet text, flagged whether it matched a search term. */
export interface HighlightSegment {
  value: string;
  match: boolean;
}

/** Escape a string for literal use inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The free-text terms to highlight, extracted from a raw search query. Quoted
 * phrases are kept whole; `key:value` operator tokens (`from:`, `in:`, `has:`,
 * `before:`, …) are dropped since they filter rather than appear in the body.
 * Unknown `word:value` tokens are kept, matching the shared parser/matcher.
 * De-duplicated case-insensitively.
 */
export function searchTerms(raw: string): string[] {
  return highlightTerms(parseSearchQuery(raw));
}

/**
 * Split `text` into matched / unmatched segments for the given `terms`
 * (case-insensitive). Longer terms are tried first so an overlapping shorter
 * term can't pre-empt a longer match. Returns a single unmatched segment when
 * there's nothing to highlight.
 */
export function splitHighlights(text: string, terms: string[]): HighlightSegment[] {
  if (terms.length === 0 || text === "") return [{ value: text, match: false }];
  const alternation = terms
    .map(escapeRegExp)
    .sort((a, b) => b.length - a.length)
    .join("|");
  const re = new RegExp(`(${alternation})`, "gi");

  const segments: HighlightSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    // matchAll always populates `index`.
    const idx = m.index;
    if (idx > last) segments.push({ value: text.slice(last, idx), match: false });
    segments.push({ value: m[0], match: true });
    last = idx + m[0].length;
  }
  if (last < text.length) segments.push({ value: text.slice(last), match: false });
  return segments;
}
