import type { BoardCommentContentDTO, BoardEventContentDTO } from "../dtos/rooms";
import { DEFAULT_BOARD_CAPABILITY_CONFIG } from "./capability";

/**
 * Parses untrusted `us.teambespin.chat.board` content into a board entry, or
 * `null` if it is not one.
 *
 * **Every field is checked, and a fresh object is returned.** Two reasons, both
 * learned the hard way:
 *
 * - Once a room opts in, any ordinary member may write this state event. A
 *   partial check — "title and kind are strings" — lets `{ kind: "bogus",
 *   title: "x" }` through as a `BoardEventContentDTO`, so one client can poison
 *   every other member's catalogue with entries that type-check and then break
 *   whatever reads them.
 * - Returning the caller's own object aliases the adapter's live state, so
 *   mutating a listed board changes what the next read returns.
 *
 * Shared by the web and in-memory layers so both reject exactly the same
 * events; the Tauri layer enforces the same rules in Rust via serde.
 */

const KINDS = new Set(["jam", "design"]);
const LIFECYCLES = new Set(["active", "archived", "deleted"]);
/**
 * Purposes this release understands. NOT a closed set the way `KINDS` is: an
 * unknown purpose does not reject the record — it reads as an ordinary board
 * (defence in depth, per the room-activities design). Rejecting would make
 * every board a newer client purpose-tags vanish from older clients; admitting
 * the raw string would let it leak past every `purpose === undefined` filter.
 */
const PURPOSES = new Set(["retro"]);

const str = (value: unknown): value is string => typeof value === "string";
/**
 * Timestamps are **safe integers**, not merely finite numbers.
 *
 * This is the one domain both platforms can represent identically. The Rust DTO
 * deserializes them as `i64`, so a fractional `1.5` — which `Number.isFinite`
 * happily admits — makes the same Matrix event appear on web and vanish on
 * desktop. `Number.isSafeInteger` also excludes NaN, Infinity, and anything past
 * 2^53-1, which sits comfortably inside `i64`.
 */
const timestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

/**
 * An entry written by an older client may still carry a `thumbnailUri`. It is
 * IGNORED rather than rejected — refusing it would make those boards vanish —
 * and never written back, so the field disappears on the next rename.
 */
export const parseBoardEventContent = (value: unknown): BoardEventContentDTO | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;

  if (!str(raw.kind) || !KINDS.has(raw.kind)) return null;
  if (!str(raw.lifecycle) || !LIFECYCLES.has(raw.lifecycle)) return null;
  if (!str(raw.title)) return null;
  if (!str(raw.createdBy)) return null;
  if (!timestamp(raw.createdAt) || !timestamp(raw.updatedAt)) return null;

  // The tag survives only WHOLE: a known purpose paired with a non-empty
  // session id. Anything else — an unknown purpose, a purpose with no session,
  // a session with no purpose — reads as an ordinary board rather than
  // rejecting the record or letting half a tag through. Half a tag is worse
  // than none: `purpose` without its session cannot resolve the owning
  // session, and `sessionId` without `purpose` would dodge every
  // purpose-based exclusion while still claiming an owner.
  const tag =
    str(raw.purpose) && PURPOSES.has(raw.purpose) && str(raw.sessionId) && raw.sessionId !== ""
      ? { purpose: raw.purpose as "retro", sessionId: raw.sessionId }
      : undefined;

  const base = {
    kind: raw.kind as BoardEventContentDTO["kind"],
    title: raw.title,
    lifecycle: raw.lifecycle as BoardEventContentDTO["lifecycle"],
    createdBy: raw.createdBy,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
  return tag === undefined ? base : { ...base, ...tag };
};

/**
 * A board id becomes a Matrix state key. Blank ones are rejected at write time
 * in every adapter: Matrix accepts `""` as a state key, so a blank id is a
 * SUCCESSFUL write that then vanishes from listings — the worst of both.
 */
export const isValidBoardId = (boardId: string): boolean => boardId.trim() !== "";

/**
 * Both state event types a board occupies.
 *
 * Provisioning must cover BOTH: a room that lowered only the catalogue entry
 * lets a member create a board and then refuses their thumbnail with a 403.
 */
/**
 * The timeline event a board comment rides in.
 *
 * Deliberately NOT in `BOARD_EVENT_TYPES`: that list is what `enableBoards`
 * provisions power levels for, and comments must stay at `events_default`.
 * Adding it there would gate commenting behind the board write threshold, so a
 * read-mostly deployment would silently lose the ability to discuss a board.
 */
export const BOARD_COMMENT_EVENT_TYPE = "us.teambespin.chat.board_comment";

export const BOARD_EVENT_TYPES = [
  "us.teambespin.chat.board",
  "us.teambespin.chat.board.thumbnail",
] as const;

/** The retro ceremony's session record — room state, one slot per room. */
export const CEREMONY_STATE_EVENT_TYPE = "us.teambespin.chat.ceremony";
/** One voter's ballot — room state keyed by the voter's own MXID. */
export const CEREMONY_VOTE_EVENT_TYPE = "us.teambespin.chat.ceremony.vote";

/**
 * Power-level overrides a ceremony room MUST have, applied by the same
 * `enableBoards` opt-in that provisions the board event types — there is no
 * later act with the authority to do it, since a ceremony facilitator holds
 * board-manage rights, not the power to rewrite `m.room.power_levels`.
 *
 * Matrix defaults `state_default` to 50, so **an ordinary participant cannot
 * write a state event at all** without an explicit override. Votes are state
 * events keyed by voter, so without this entry a PL0 member passes
 * `castVote`'s local rules and is then rejected by the homeserver with an
 * opaque 403.
 *
 * The `state_key` auth rule protects *authorship*; it does nothing about the
 * *power level* required to send the event. Both are needed, and they pull in
 * opposite directions — which is why lowering this one makes validating the
 * state key on read essential (a PL0 writer can pick any state key that is
 * not an MXID).
 *
 * The session record sits at the deployment's MANAGER threshold, the same
 * level `canManage` is derived from — the room must refuse what the UI
 * refuses, or a member below the threshold runs a retro from another Matrix
 * client. Deliberately NOT the deployment's `editPowerLevel`: facilitation
 * acts on the session, not the document, and a read-mostly deployment
 * raising the edit bar must not accidentally move who may run a retro.
 */
export const ceremonyPowerLevelOverrides = (
  managerLevel: number,
): Readonly<Record<string, number>> => ({
  // Any participant writes their own ballot.
  [CEREMONY_VOTE_EVENT_TYPE]: 0,
  // Session control stays with the facilitator, matching `canManage`.
  [CEREMONY_STATE_EVENT_TYPE]: managerLevel,
});

/**
 * The overrides under the DEFAULT manager threshold — what a deployment with
 * no `BoardCapabilityConfig` provisions, and what test harnesses apply.
 * Deployments that configure `managerPowerLevel` provision through the
 * function above instead; the layers thread the configured level.
 */
export const CEREMONY_POWER_LEVEL_OVERRIDES: Readonly<Record<string, number>> =
  ceremonyPowerLevelOverrides(DEFAULT_BOARD_CAPABILITY_CONFIG.managerPowerLevel);

/**
 * Parses untrusted thumbnail content, or `null` if it is not a thumbnail.
 *
 * Shared so every adapter accepts exactly the same values. They had drifted:
 * one rejected only an empty uri while another trimmed, and one accepted any
 * number where another required a safe integer — so the same event rendered on
 * web and vanished on desktop.
 */
export const parseBoardThumbnailContent = (
  value: unknown,
): { uri: string; updatedAt: number } | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!str(raw.uri) || raw.uri.trim() === "") return null;
  if (!timestamp(raw.updatedAt)) return null;
  return { uri: raw.uri, updatedAt: raw.updatedAt };
};

/**
 * Whether a wire timestamp can be used as a comment's `createdAt`.
 *
 * `origin_server_ts` is a JSON number from another client's event, so it can be
 * a fraction, an infinity, `NaN`, or past `Number.MAX_SAFE_INTEGER` — and
 * board-kit's comment order is only total over finite safe integers. Outside
 * that domain, two comments can compare as neither before nor after each other,
 * which is what the paging boundary and every merge depend on.
 *
 * Negative is rejected too: a timestamp before the epoch is not a time any
 * homeserver stamped, and it would sort ahead of the room's whole history.
 */
export const isValidCommentTimestamp = (ts: unknown): ts is number =>
  typeof ts === "number" && Number.isSafeInteger(ts) && ts >= 0;

/**
 * Parses untrusted `us.teambespin.chat.board_comment` content, or `null`.
 *
 * Anyone in the room may send one — `events_default` is 0 — so this is the only
 * thing standing between another client's malformed event and the comment list.
 * A rejected event is DROPPED rather than surfaced: a comment nobody can read
 * is not worth rendering a placeholder for, and the alternative is letting
 * arbitrary shapes through as `BoardCommentContentDTO`.
 */
export const parseBoardCommentContent = (value: unknown): BoardCommentContentDTO | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;

  if (!str(raw.board_id) || raw.board_id === "") return null;
  if (!str(raw.node_id)) return null;

  // A resolution event carries no body of its own; every other comment must
  // have one, because an empty comment is a mistake at the keyboard.
  const resolves = raw.resolves === undefined ? undefined : raw.resolves;
  if (resolves !== undefined && (!str(resolves) || resolves === "")) return null;
  const body = resolves === undefined ? raw.body : (raw.body ?? "");
  if (!str(body)) return null;
  if (resolves === undefined && body.trim() === "") return null;

  const parentId = raw.parent_id;
  if (parentId !== undefined && (!str(parentId) || parentId === "")) return null;

  const point = parsePoint(raw.point);
  if (point === null) return null;

  return {
    boardId: raw.board_id,
    nodeId: raw.node_id,
    body,
    ...(point === undefined ? {} : { point }),
    ...(parentId === undefined ? {} : { parentId }),
    ...(resolves === undefined ? {} : { resolves }),
  };
};

/**
 * `undefined` for an absent point, `null` for a malformed one.
 *
 * The two are different answers: a comment with no pin is ordinary, and one
 * whose pin is `{ x: "left" }` is an event this client will not trust.
 * Coordinates are finite numbers — unlike timestamps they are not integers, so
 * `Number.isFinite` is the right check, and it still excludes NaN and Infinity.
 */
const parsePoint = (value: unknown): { x: number; y: number } | null | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.x !== "number" || !Number.isFinite(raw.x)) return null;
  if (typeof raw.y !== "number" || !Number.isFinite(raw.y)) return null;
  return { x: raw.x, y: raw.y };
};

/**
 * A comment DTO in its ON-THE-WIRE form: snake_case, plus the `m.thread`
 * relation so other Matrix clients render the thread.
 *
 * Shared by every adapter so one shape is sent and one shape is parsed. The
 * relation is written for interoperability only — `parseBoardCommentContent`
 * reads `parent_id`, so a malformed or spoofed relation cannot reparent a
 * reply in this app.
 */
export const boardCommentWire = (content: BoardCommentContentDTO): Record<string, unknown> => ({
  board_id: content.boardId,
  node_id: content.nodeId,
  body: content.body,
  ...(content.point === undefined ? {} : { point: { x: content.point.x, y: content.point.y } }),
  ...(content.parentId === undefined
    ? {}
    : {
        parent_id: content.parentId,
        "m.relates_to": { rel_type: "m.thread", event_id: content.parentId },
      }),
  ...(content.resolves === undefined ? {} : { resolves: content.resolves }),
});
