/**
 * Shared search query-language parser (design spec §12). Pure TypeScript with no
 * platform deps, so both data layers consume the same AST: the Web layer maps it
 * onto the homeserver `/search` filter (and its loaded-timeline fallback), and
 * the Tauri/Tantivy side onto its index query.
 *
 * Grammar (filters combine with AND; an operator may repeat):
 *
 *   free text            → text
 *   "exact phrase"       → phrases
 *   from:@alice:hs       → senders
 *   in:#ops-planning     → rooms
 *   in-space:"Air Mob"   → spaces      (quoted value may contain spaces)
 *   before:2026-06-01    → before      (epoch ms, UTC midnight; strict upper bound)
 *   after:2026-05-15     → after       (epoch ms, UTC midnight; inclusive lower bound)
 *   type:image           → types
 *   has:link  has:file   → has
 *
 * The parser is purely lexical: it extracts operator values and free text. How a
 * value matches (sender id vs display name, alias vs room id, etc.) is the
 * consumer's concern. Unknown `word:value` tokens are treated as free text (so a
 * pasted URL isn't mistaken for an operator), and a malformed `before:`/`after:`
 * date is dropped rather than throwing.
 */

/** Parsed form of a raw query string. Every list is present (possibly empty). */
export interface SearchQueryAST {
  /** Free-text words (unquoted), as typed. */
  text: string[];
  /** Quoted exact phrases, without the surrounding quotes. */
  phrases: string[];
  /** `from:` sender filters, as typed. */
  senders: string[];
  /** `in:` room filters (alias or id), as typed. */
  rooms: string[];
  /** `in-space:` space filters, as typed. */
  spaces: string[];
  /** `type:` attachment/message-type filters, lowercased. */
  types: string[];
  /** `has:` attribute filters (link/file/image/…), lowercased. */
  has: string[];
  /** `before:` bound — epoch ms at UTC midnight; events strictly before it. */
  before?: number;
  /** `after:` bound — epoch ms at UTC midnight; events at or after it. */
  after?: number;
}

const OPERATORS = new Set(["from", "in", "in-space", "before", "after", "type", "has"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Parse `raw` into the shared {@link SearchQueryAST}. Never throws. */
export function parseSearchQuery(raw: string): SearchQueryAST {
  const ast: SearchQueryAST = {
    text: [],
    phrases: [],
    senders: [],
    rooms: [],
    spaces: [],
    types: [],
    has: [],
  };
  for (const token of tokenize(raw)) parseToken(token, ast);
  return ast;
}

/**
 * Free-text terms that should be highlighted for a parsed query. This mirrors
 * the parser's interpretation of text: known filter operators are excluded,
 * quoted phrases are kept whole, and unknown `word:value` tokens stay included
 * because the matcher treats them as plain text.
 */
export function highlightTerms(ast: SearchQueryAST): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of [...ast.phrases, ...ast.text]) {
    const trimmed = term.trim();
    if (trimmed === "") continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Split `raw` into logical tokens. A double-quoted run is kept whole (its spaces
 * included), so `"exact phrase"` and `in-space:"Air Mobility"` are each one
 * token; otherwise tokens break on whitespace.
 */
function tokenize(raw: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw.charAt(i))) i++;
    if (i >= raw.length) break;
    let token = "";
    // `charAt` throughout rather than `raw[i]`: it returns `string` for any
    // index, so the in-bounds loop condition does not have to be re-proved to
    // the type system at every read.
    while (i < raw.length && !/\s/.test(raw.charAt(i))) {
      if (raw.charAt(i) === '"') {
        token += raw.charAt(i);
        i++;
        while (i < raw.length && raw.charAt(i) !== '"') {
          token += raw.charAt(i);
          i++;
        }
        if (i < raw.length) {
          token += raw.charAt(i); // closing quote
          i++;
        }
      } else {
        token += raw.charAt(i);
        i++;
      }
    }
    tokens.push(token);
  }
  return tokens;
}

function parseToken(token: string, ast: SearchQueryAST): void {
  // A fully-quoted token is an exact phrase. Detected structurally (not via a
  // capture group) to sidestep unsound regex-group typing.
  if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) {
    const phrase = token.slice(1, -1).trim();
    if (phrase !== "") ast.phrases.push(phrase);
    return;
  }
  const colon = token.indexOf(":");
  if (colon > 0) {
    const op = token.slice(0, colon).toLowerCase();
    if (OPERATORS.has(op)) {
      let value = token.slice(colon + 1);
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      value = value.trim();
      if (value !== "") applyOperator(op, value, ast);
      return;
    }
  }
  const text = token.trim();
  if (text !== "") ast.text.push(text);
}

function applyOperator(op: string, value: string, ast: SearchQueryAST): void {
  switch (op) {
    case "from":
      ast.senders.push(value);
      return;
    case "in":
      ast.rooms.push(value);
      return;
    case "in-space":
      ast.spaces.push(value);
      return;
    case "type":
      ast.types.push(value.toLowerCase());
      return;
    case "has":
      ast.has.push(value.toLowerCase());
      return;
    case "before": {
      const ts = parseDate(value);
      if (ts !== undefined) ast.before = ts;
      return;
    }
    case "after": {
      const ts = parseDate(value);
      if (ts !== undefined) ast.after = ts;
      return;
    }
  }
}

/** `YYYY-MM-DD` → epoch ms at UTC midnight, or undefined if malformed. */
function parseDate(value: string): number | undefined {
  if (!DATE_RE.test(value)) return undefined;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(ms)) return undefined;
  // Date.parse normalizes overflow dates (e.g. 2026-02-31 → 2026-03-03) instead
  // of rejecting them, so verify the components round-trip — a calendar-invalid
  // but well-shaped date must be dropped, not silently shifted.
  const [year, month, day] = value.split("-").map(Number);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
    return undefined;
  }
  return ms;
}
