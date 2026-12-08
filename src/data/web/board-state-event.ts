import type { BoardEventContentDTO, BoardThumbnailContentDTO } from "@chat/contracts/dtos/rooms";

/**
 * Registers the board catalogue's room-state event with the SDK's typed event
 * maps, so `sendStateEvent` is checked at the call site instead of cast.
 *
 * `StateEvents` is an `interface` precisely so downstream code can extend it;
 * declaration merging means this coexists with the ceremony augmentation.
 */
declare module "matrix-js-sdk" {
  interface StateEvents {
    "us.teambespin.chat.board": BoardEventContentDTO;
    "us.teambespin.chat.board.thumbnail": BoardThumbnailContentDTO;
  }
}

export const BOARD_STATE_EVENT_TYPE = "us.teambespin.chat.board";
/** Separate from the catalogue entry so a capture cannot undo a rename. */
export const BOARD_THUMBNAIL_EVENT_TYPE = "us.teambespin.chat.board.thumbnail";
/** Matrix's default power level for sending state when a room omits it. */
export const STATE_DEFAULT_LEVEL = 50;

/**
 * The timeline event a board comment rides in.
 *
 * Re-exported here with its siblings so the web layer has one import site for
 * board event types; the constant itself lives in `@chat/contracts` because
 * every adapter must agree on it.
 */
export { BOARD_COMMENT_EVENT_TYPE } from "@chat/contracts/boards/parse";
