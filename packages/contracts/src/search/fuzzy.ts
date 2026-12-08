/**
 * Typo-tolerant text matching over a message body — the capability neither the
 * homeserver `/search` (whole-word, exact) nor the exact substring scan can
 * provide. Used as a *fallback* when an exact text search finds nothing, so a
 * misspelled query ("buget") still surfaces "budget". Pure + corpus-agnostic:
 * the data layers feed it loaded-message bodies. Phrases stay strict — fuzzing a
 * quoted phrase is rarely what the user meant.
 */
import type { SearchQueryAST } from "./query-parser";

/**
 * Max single-word edit distance tolerated, by term length. Short terms stay
 * strict (0) so "cat" doesn't fuzzily match "car"/"cut"; longer terms allow one
 * or two typos.
 */
function editBudget(len: number): number {
  if (len <= 3) return 0;
  if (len <= 6) return 1;
  return 2;
}

/**
 * Levenshtein distance between `a` and `b`, computed only up to `max`: returns
 * `max + 1` as soon as no cell in a row can still reach `max` (so a far-off word
 * bails cheaply instead of filling the whole DP table). With
 * `noUncheckedIndexedAccess` off, the row arrays index as plain numbers.
 */
export function boundedEditDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  // Typed arrays for the inner loop's sake; `noUncheckedIndexedAccess` still
  // widens their reads to `number | undefined`, so each access carries a
  // fallback. The fallbacks are chosen to be CORRECT for the impossible case
  // rather than convenient: `Infinity` can never win a `Math.min`, and the
  // final read degrades to "beyond the threshold". A `?? 0` would instead
  // report a spuriously small edit distance if the bounds ever broke.
  let prev = new Int32Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  const curr = new Int32Array(b.length + 1);

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const d = Math.min(
        (prev[j] ?? Infinity) + 1,
        (curr[j - 1] ?? Infinity) + 1,
        (prev[j - 1] ?? Infinity) + cost,
      );
      curr[j] = d;
      if (d < rowMin) rowMin = d;
    }
    if (rowMin > max) return max + 1;
    prev = Int32Array.from(curr);
  }
  return prev[b.length] ?? max + 1;
}

/**
 * Whether `term` matches anywhere in `haystack`: an exact substring (covers
 * exact / prefix / infix) or a whole word within the term's edit budget.
 */
function termMatches(haystack: string, words: string[], term: string): boolean {
  const t = term.toLowerCase();
  if (t === "") return true;
  if (haystack.includes(t)) return true;
  const budget = editBudget(t.length);
  if (budget === 0) return false;
  return words.some((w) => boundedEditDistance(w, t, budget) <= budget);
}

/**
 * Whether `body` fuzzily satisfies the query's free text: every text term
 * matches (exact-substring or within an edit budget) and every quoted phrase
 * matches exactly. AND across terms, mirroring {@link matchesText} — fuzziness
 * only loosens individual terms, never the conjunction.
 */
export function fuzzyMatchesText(body: string, ast: SearchQueryAST): boolean {
  const haystack = body.toLowerCase();
  const words = haystack.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return (
    ast.text.every((t) => termMatches(haystack, words, t)) &&
    ast.phrases.every((p) => haystack.includes(p.toLowerCase()))
  );
}
