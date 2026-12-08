/**
 * Shared, pure helpers that consume a {@link SearchQueryAST} to match events —
 * so both data layers apply the query language (design spec §12) identically.
 *
 * This module handles the event-level filters resolvable from a single event:
 * free text / phrases, `from:`, `before:`/`after:`, `type:`, and `has:`. The
 * `in:` (room) and `in-space:` (space) filters need id/alias/graph resolution
 * that only a data layer has, so they're applied by callers, not here.
 *
 * Within one operator, repeats that can't co-occur on a single event are OR
 * (`from:a from:b`, `type:image type:file`); `has:` repeats are AND (a message
 * can be both a file and contain a link). Across different operators: AND.
 */
import type { SearchQueryAST } from "./query-parser";

/**
 * Whether a room satisfies an `in:` / `in-space:` value — an exact,
 * case-insensitive match on its id, name, or canonical alias. Exact (not
 * substring) so `in:ops` doesn't silently scope to an "ops-planning" room.
 * Shared by both layers' scope resolution; the layers supply the room refs from
 * their own room/space data.
 */
export function roomMatchesRef(
  ref: { id: string; name: string; alias?: string },
  value: string,
): boolean {
  const v = value.toLowerCase();
  return (
    ref.id.toLowerCase() === v || ref.name.toLowerCase() === v || ref.alias?.toLowerCase() === v
  );
}

/** A message event reduced to the fields the filters inspect. */
export interface SearchCandidate {
  senderId: string;
  ts: number;
  /** Plain-text body — for free-text and `has:link` matching. */
  body: string;
  /** Matrix msgtype, e.g. `m.text` / `m.image` / `m.file`. */
  msgType: string;
}

const URL_RE = /\bhttps?:\/\/\S+/i;

/** True when the query carries nothing to search on (no text and no filters). */
export function isEmptyQuery(ast: SearchQueryAST): boolean {
  return (
    ast.text.length === 0 &&
    ast.phrases.length === 0 &&
    ast.senders.length === 0 &&
    ast.rooms.length === 0 &&
    ast.spaces.length === 0 &&
    ast.types.length === 0 &&
    ast.has.length === 0 &&
    ast.before === undefined &&
    ast.after === undefined
  );
}

/**
 * The free-text needle — the query's words and quoted phrases joined. This is
 * what a local scan matches and what the homeserver `/search` `search_term`
 * should carry (operators stripped, so they don't pollute the match).
 */
export function searchNeedle(ast: SearchQueryAST): string {
  return [...ast.text, ...ast.phrases].join(" ").trim();
}

/**
 * Whether `body` contains every free-text term and quoted phrase (AND,
 * case-insensitive). A query with no free text matches any body — its filters
 * still apply. Used by local scans; the homeserver does its own text match.
 */
export function matchesText(body: string, ast: SearchQueryAST): boolean {
  const haystack = body.toLowerCase();
  return (
    ast.text.every((t) => haystack.includes(t.toLowerCase())) &&
    ast.phrases.every((p) => haystack.includes(p.toLowerCase()))
  );
}

/**
 * Whether `c` satisfies the event-level filters: `from:`, `before:`/`after:`,
 * `type:`, `has:`. (`in:`/`in-space:` are the caller's job — see the module doc.)
 */
export function matchesFilters(c: SearchCandidate, ast: SearchQueryAST): boolean {
  if (ast.senders.length > 0 && !ast.senders.some((s) => matchesSender(c.senderId, s))) {
    return false;
  }
  if (ast.after !== undefined && c.ts < ast.after) return false;
  if (ast.before !== undefined && c.ts >= ast.before) return false;
  if (ast.types.length > 0 && !ast.types.some((t) => c.msgType === normalizeType(t))) {
    return false;
  }
  if (ast.has.length > 0 && !ast.has.every((h) => matchesHas(c, h))) return false;
  return true;
}

/** Match a `from:` value against a sender id: full id, or localpart for a bare value. */
function matchesSender(senderId: string, filter: string): boolean {
  const id = senderId.toLowerCase();
  const f = filter.toLowerCase();
  if (id === f) return true;
  // A bare `from:alice` (no domain) matches the sender's localpart.
  if (!f.includes(":")) {
    const local = localpart(id);
    return local === f.replace(/^@/, "");
  }
  return false;
}

/** The localpart of a `@user:domain` id (sans leading `@`), or the whole string. */
function localpart(id: string): string {
  const withoutAt = id.startsWith("@") ? id.slice(1) : id;
  // `split` always yields at least one element, so the fallback is unreachable;
  // it exists because the type cannot express that.
  return withoutAt.split(":")[0] ?? withoutAt;
}

/** Map a short `type:` value (image/file/…) to its msgtype; passthrough if already `m.*`. */
function normalizeType(t: string): string {
  return t.startsWith("m.") ? t : `m.${t}`;
}

function matchesHas(c: SearchCandidate, has: string): boolean {
  switch (has) {
    case "link":
      return URL_RE.test(c.body);
    case "file":
      return c.msgType === "m.file";
    case "image":
      return c.msgType === "m.image";
    case "video":
      return c.msgType === "m.video";
    case "audio":
      return c.msgType === "m.audio";
    default:
      return false;
  }
}
