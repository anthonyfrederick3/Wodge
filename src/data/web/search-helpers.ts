import {
  EventTimeline,
  EventType,
  SearchOrderBy,
  type ISearchRequestBody,
  type ISearchResult,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from "matrix-js-sdk";
import type { Page } from "@chat/contracts/dtos/page";
import type { SearchHitDTO, SearchQueryDTO } from "@chat/contracts/dtos/search";
import { fuzzyMatchesText } from "@chat/contracts/search/fuzzy";
import {
  matchesFilters,
  matchesText,
  roomMatchesRef,
  searchNeedle,
} from "@chat/contracts/search/matcher";
import type { SearchQueryAST } from "@chat/contracts/search/query-parser";
import { localpartOf } from "../../lib/matrix-ids";
import { paginate } from "../pagination";
import { isSpace, spaceChildRefs } from "./adapters/spaces";
import { type IndexedMessage } from "./encrypted-search-index";
import { matrixErrcode, matrixHttpStatus } from "./matrix-error";
import { isJoinedRoom } from "./room-membership";

// Search helpers extracted from WebDataLayer (god-file split): scope resolution,
// the /search request body, the loaded-timeline fallback scan, encrypted-room
// detection + indexing, and hit/cursor mapping. Pure functions — no `this`.

/** msgtypes that carry an attachment (used to flag `hasAttachment` on a hit). */
export const ATTACHMENT_MSGTYPES = new Set(["m.image", "m.file", "m.video", "m.audio"]);

/** Build the `/search` request body for a query (room scope filters by room). */
/**
 * Resolve a query's `in:` (rooms) and `in-space:` (spaces) filters to the set of
 * room ids they allow, or `null` when neither is present. Within an operator
 * values are OR'd; across operators they're AND'd — so `in:HR in-space:Eng`
 * matches HR only if HR is a child room of Eng. `in:` matches a joined room by
 * id / name / canonical-alias; `in-space:` matches a joined space the same way
 * and contributes its direct child rooms. Mirrors InMemory.resolveSearchScope.
 */
/**
 * Narrow the search allow-set for a space-kind scope: the space's DIRECT child
 * rooms (identical semantics to the `in-space:` operator), intersected with any
 * operator-derived set. An unknown space — or one with no chat children —
 * yields an empty set (no results), never a silent widen-to-global. Non-space
 * scopes pass through unchanged.
 */
export function applySpaceScope(
  client: MatrixClient,
  scope: SearchQueryDTO["scope"],
  allowed: Set<string> | null,
): Set<string> | null {
  if (scope.kind !== "space") return allowed;
  const children = new Set<string>();
  const space = client.getRoom(scope.id);
  if (space !== null && isSpace(space)) {
    for (const child of spaceChildRefs(space, client)) {
      if (child.kind === "room") children.add(child.id);
    }
  }
  if (allowed === null) return children;
  return new Set([...children].filter((id) => allowed.has(id)));
}

export function resolveSearchScope(client: MatrixClient, ast: SearchQueryAST): Set<string> | null {
  if (ast.rooms.length === 0 && ast.spaces.length === 0) return null;

  // `in:` → joined rooms matching any value (OR within the operator).
  let byRoom: Set<string> | null = null;
  if (ast.rooms.length > 0) {
    byRoom = new Set<string>();
    for (const room of client.getRooms()) {
      const alias = room.getCanonicalAlias();
      const ref = { id: room.roomId, name: room.name, ...(alias ? { alias } : {}) };
      if (ast.rooms.some((value) => roomMatchesRef(ref, value))) byRoom.add(room.roomId);
    }
  }

  // `in-space:` → the matching spaces' direct child rooms (OR within the operator).
  let bySpace: Set<string> | null = null;
  if (ast.spaces.length > 0) {
    bySpace = new Set<string>();
    for (const room of client.getRooms()) {
      if (!isSpace(room)) continue;
      const ref = { id: room.roomId, name: room.name };
      if (ast.spaces.some((value) => roomMatchesRef(ref, value))) {
        for (const child of spaceChildRefs(room, client)) {
          if (child.kind === "room") bySpace.add(child.id);
        }
      }
    }
  }

  // AND across operators: a room must satisfy every present operator.
  if (byRoom !== null && bySpace !== null) {
    const inSpace = bySpace;
    return new Set([...byRoom].filter((id) => inSpace.has(id)));
  }
  return byRoom ?? bySpace ?? new Set<string>();
}

export function buildSearchBody(
  query: SearchQueryDTO,
  ast: SearchQueryAST,
  limit: number,
  allowed: Set<string> | null,
): ISearchRequestBody {
  const roomId = query.scope.kind === "room" ? query.scope.id : undefined;
  // Scope the server search to the rooms `in:`/`in-space:` allow. A room scope
  // wins (it's already verified to be inside `allowed`); otherwise pass the whole
  // allowed set so the server only searches those rooms (efficient + correct),
  // not every room with a post-filter.
  const rooms = roomId !== undefined ? [roomId] : allowed !== null ? [...allowed] : undefined;
  // Pass `from:` to the server only when every value is a fully-qualified user id
  // (`@user:domain`) — a bare `from:alice` isn't a valid `senders` entry and is
  // left to the post-filter (which matches localparts).
  //
  // `has:` is NOT passed natively: Matrix `contains_url` means the event has a
  // `content.url` (an attachment/media), whereas our `has:link` means a URL in
  // the message *body* — mapping it server-side would wrongly drop plain-text
  // link messages. All `has:` variants are applied in the post-filter.
  const allQualified =
    ast.senders.length > 0 && ast.senders.every((s) => s.startsWith("@") && s.includes(":"));
  return {
    search_categories: {
      room_events: {
        // The free text only — operators are stripped so they don't pollute the
        // match (the structured filters are applied via filter/post-filter).
        search_term: searchNeedle(ast),
        keys: ["content.body"],
        order_by: SearchOrderBy.Recent,
        // include_profile populates context.profile_info so we can show sender
        // names for rooms whose members aren't locally loaded.
        event_context: { before_limit: 0, after_limit: 0, include_profile: true },
        // `limit` honours the data-layer page size; `rooms` scopes to the room
        // scope and/or the in:/in-space allow-set.
        filter: {
          limit,
          ...(rooms !== undefined ? { rooms } : {}),
          ...(allQualified ? { senders: ast.senders } : {}),
        },
      },
    },
  };
}

/**
 * Whether a /search rejection means the homeserver doesn't support the endpoint
 * (so falling back to a local scan is appropriate) rather than a real failure.
 * Unrecognised endpoints answer `M_UNRECOGNIZED` (404/405); network/5xx/auth do
 * not, and must surface.
 */
export function isSearchUnsupportedError(err: unknown): boolean {
  const errcode = matrixErrcode(err);
  if (errcode === "M_UNRECOGNIZED") return true;
  // A bare 404/405 (no Matrix errcode) is an unrecognised endpoint → unsupported.
  // A 404 that DOES carry an errcode (e.g. M_NOT_FOUND) is a real failure and
  // must surface, not be masked as partial local results.
  if (errcode !== undefined) return false;
  const status = matrixHttpStatus(err);
  return status === 404 || status === 405;
}

/** Map one homeserver search result to a `SearchHitDTO`. */
export function searchResultToHit(result: ISearchResult, client: MatrixClient): SearchHitDTO {
  const ev = result.result;
  const content = ev.content as { body?: unknown; msgtype?: unknown };
  const body = typeof content.body === "string" ? content.body : "";
  const msgType = typeof content.msgtype === "string" ? content.msgtype : ev.type;
  const profile = result.context.profile_info[ev.sender] as { displayname?: string } | undefined;
  const room = client.getRoom(ev.room_id);
  // Fall back to the room member's name only when the server didn't include a
  // profile displayname (the common case is `include_profile`, so this rarely runs).
  const senderDisplayName =
    profile?.displayname ?? room?.getMember(ev.sender)?.name ?? localpartOf(ev.sender);
  return {
    eventId: ev.event_id,
    roomId: ev.room_id,
    roomName: room?.name ?? ev.room_id,
    senderId: ev.sender,
    senderDisplayName,
    ts: ev.origin_server_ts,
    snippet: body,
    msgType,
    hasAttachment: ATTACHMENT_MSGTYPES.has(msgType),
    // The server can't search encrypted bodies; an encrypted hit with no body is
    // surfaced so the UI can show a placeholder rather than dropping it.
    encryptedNoKeys: ev.type === "m.room.encrypted" && body === "",
  };
}

/**
 * Fallback search over the locally-loaded timeline window (used when the
 * homeserver's /search is unavailable). Returns all matches, newest first.
 */
export function searchLoadedTimelines(
  ast: SearchQueryAST,
  scope: SearchQueryDTO["scope"],
  client: MatrixClient,
  allowed: Set<string> | null,
  fuzzy = false,
): SearchHitDTO[] {
  const roomScope = scope.kind === "room" ? scope.id : null;
  const rooms = (
    roomScope !== null
      ? [client.getRoom(roomScope)].filter((r): r is Room => r !== null)
      : client.getRooms().filter((r) => isJoinedRoom(r, client) && !isSpace(r))
  ).filter((r) => allowed === null || allowed.has(r.roomId));
  // Exact substring by default; typo-tolerant when this is the fuzzy fallback.
  const textMatches = fuzzy ? fuzzyMatchesText : matchesText;
  const hits: SearchHitDTO[] = [];
  for (const room of rooms) {
    for (const event of room.getLiveTimeline().getEvents()) {
      if (event.getType() !== "m.room.message" || event.isRedacted()) continue;
      const content = event.getContent<{ msgtype?: string; body?: string }>();
      const body = typeof content.body === "string" ? content.body : "";
      const senderId = event.getSender() ?? "";
      const msgType = content.msgtype ?? "m.text";
      if (
        !textMatches(body, ast) ||
        !matchesFilters({ senderId, ts: event.getTs(), body, msgType }, ast)
      ) {
        continue;
      }
      hits.push({
        eventId: event.getId() ?? "",
        roomId: room.roomId,
        roomName: room.name || room.roomId,
        senderId,
        senderDisplayName: room.getMember(senderId)?.name ?? localpartOf(senderId),
        ts: event.getTs(),
        snippet: body,
        msgType: content.msgtype ?? "m.room.message",
        // Compute from the msgtype like the index + server paths do — the loaded
        // scan previously hardcoded false, so an attachment hit from loaded
        // history lost its flag (RD5).
        hasAttachment: ATTACHMENT_MSGTYPES.has(content.msgtype ?? ""),
        encryptedNoKeys: false,
        ...(fuzzy ? { fuzzy: true } : {}),
      });
    }
  }
  hits.sort((a, b) => b.ts - a.ts); // most recent first
  return hits;
}

/**
 * Encrypted-room crawl bounds (E2EE, M5 slice 7). One `/messages` page per
 * request; the per-search budget keeps the first search in a deep room
 * responsive (~10 requests) — the crawl resumes on later searches via the
 * per-room token the index remembers.
 */
export const CRAWL_PAGE_SIZE = 100;
export const CRAWL_EVENT_BUDGET_PER_SEARCH = 1_000;

/** Mutable per-search fetch allowance, shared by a call's exact + fuzzy passes. */
export interface CrawlBudget {
  remaining: number;
}

/** Whether the room currently has `m.room.encryption` (structural guard for fakes). */
export function roomHasEncryption(room: Room): boolean {
  const has = (room as { hasEncryptionStateEvent?: () => boolean }).hasEncryptionStateEvent;
  return typeof has === "function" && has.call(room);
}

/**
 * The origin_server_ts of the room's `m.room.encryption` state event — when
 * encryption was enabled — or null if it can't be read. Used to tell
 * legitimately-historical cleartext (pre-encryption) from a suspicious cleartext
 * message injected after (see attachShields' cleartext case).
 */
export function encryptionEnabledTs(room: Room): number | null {
  try {
    const state = room.getLiveTimeline().getState(EventTimeline.FORWARDS);
    // getStateEvents(type, "") returns a single MatrixEvent | null; type it
    // loosely (fakes provide only getTs) and read the timestamp defensively.
    const ev = state?.getStateEvents(EventType.RoomEncryption, "") as
      | { getTs?: () => number }
      | null
      | undefined;
    const ts = ev?.getTs?.();
    return typeof ts === "number" ? ts : null;
  } catch {
    return null;
  }
}

/**
 * The rooms whose content search must come from the client-side index: joined,
 * non-space, `m.room.encryption` present, within the query's scope/allow-set.
 * Structural guard on `hasEncryptionStateEvent` — fakes without it (and rooms
 * without the state) are served by the server + loaded scan as before.
 */
export function encryptedRoomsInScope(
  client: MatrixClient,
  scope: SearchQueryDTO["scope"],
  allowed: Set<string> | null,
): Room[] {
  const roomScope = scope.kind === "room" ? scope.id : null;
  // Structural guards: minimal test fakes may implement only the surface their
  // case drives — a client without room accessors has no encrypted rooms.
  const getRoom = (client as { getRoom?: MatrixClient["getRoom"] }).getRoom;
  const getRooms = (client as { getRooms?: MatrixClient["getRooms"] }).getRooms;
  const rooms =
    roomScope !== null
      ? typeof getRoom === "function"
        ? [client.getRoom(roomScope)].filter((r): r is Room => r !== null)
        : []
      : typeof getRooms === "function"
        ? client.getRooms().filter((r) => isJoinedRoom(r, client) && !isSpace(r))
        : [];
  return rooms
    .filter((r) => allowed === null || allowed.has(r.roomId))
    .filter((r) => {
      const has = (r as { hasEncryptionStateEvent?: () => boolean }).hasEncryptionStateEvent;
      return typeof has === "function" && has.call(r);
    });
}

/** Index entries for a room's already-decrypted loaded timeline window. */
export function indexableFromLoadedTimeline(room: Room): IndexedMessage[] {
  const entries: IndexedMessage[] = [];
  for (const event of room.getLiveTimeline().getEvents()) {
    const entry = indexableFromMatrixEvent(event, room.roomId);
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * The indexable shape of one (decrypted) event, or null when it isn't content
 * search should surface: not a message, redacted, empty body, or no id.
 */
export function indexableFromMatrixEvent(
  event: MatrixEvent,
  roomId: string,
): IndexedMessage | null {
  if (event.getType() !== "m.room.message" || event.isRedacted()) return null;
  const content = event.getContent<{ msgtype?: string; body?: string }>();
  const body = typeof content.body === "string" ? content.body : "";
  const eventId = event.getId();
  if (body === "" || eventId === undefined) return null;
  return {
    eventId,
    roomId,
    senderId: event.getSender() ?? "",
    ts: event.getTs(),
    body,
    msgType: content.msgtype ?? "m.text",
  };
}

/** Map an index entry to the wire hit shape, resolving room/sender names live. */
export function indexEntryToHit(
  entry: IndexedMessage,
  client: MatrixClient,
  fuzzy: boolean,
): SearchHitDTO {
  const room = client.getRoom(entry.roomId);
  return {
    eventId: entry.eventId,
    roomId: entry.roomId,
    roomName: room?.name ?? entry.roomId,
    senderId: entry.senderId,
    senderDisplayName: room?.getMember(entry.senderId)?.name ?? localpartOf(entry.senderId),
    ts: entry.ts,
    snippet: entry.body,
    msgType: entry.msgType,
    hasAttachment: ATTACHMENT_MSGTYPES.has(entry.msgType),
    encryptedNoKeys: false,
    ...(fuzzy ? { fuzzy: true } : {}),
  };
}

/**
 * Paginate local-scan hits with a namespaced offset cursor. `prefix` keeps paging
 * on one backend: `l:` for the exact loaded scan, `f:` for the fuzzy fallback,
 * `e:` for encrypted-index hits chained after the server's pages.
 */
export function localSearchPage(
  hits: SearchHitDTO[],
  rawOffset: string | null,
  limit: number,
  prefix = "l:",
): Page<SearchHitDTO> {
  const page = paginate(hits, rawOffset, limit);
  return page.nextCursor !== undefined
    ? { items: page.items, nextCursor: `${prefix}${page.nextCursor}` }
    : { items: page.items };
}
