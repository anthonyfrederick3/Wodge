/**
 * Power level → board capabilities.
 *
 * The app-side canonical copy of the mapping `chat-acl-bridge` applies for
 * agent/MCP access. The two are separate deployables with separate toolchains,
 * so the code cannot literally be shared — but they must produce the same answer
 * for the same level, or the UI shows a user affordances the server-side bridge
 * then refuses. `acl-bridge/README.md` names this file as the authority.
 */

export type BoardCapability = "view" | "comment" | "edit" | "export" | "inspect";

export interface BoardCapabilityConfig {
  /** PL at or above which a member may manage the board record. */
  readonly managerPowerLevel: number;
  /** PL at or above which a member may mutate the document. */
  readonly editPowerLevel: number;
}

/**
 * Deployment defaults. Boards are collaborative by default, so `edit` is open to
 * ordinary members; a deployment that wants read-mostly boards raises
 * `editPowerLevel` in one place rather than per call site.
 */
export const DEFAULT_BOARD_CAPABILITY_CONFIG: BoardCapabilityConfig = {
  managerPowerLevel: 50,
  editPowerLevel: 0,
};

/**
 * A fresh `Set` per call — callers cache grants, and a shared set would let one
 * consumer's mutation reach every other holder.
 *
 * `edit` is governed by `editPowerLevel` alone. Whether the ROOM permits board
 * writes at all is a separate question (`boardsEnabled`), deliberately not
 * folded in here: conflating them would make a moderator's capabilities depend
 * on room configuration rather than on their level, and would let board creation
 * slip past the opt-in gate.
 */
export const boardCapabilitiesFor = (
  powerLevel: number,
  config: BoardCapabilityConfig = DEFAULT_BOARD_CAPABILITY_CONFIG,
): Set<BoardCapability> => {
  const caps = new Set<BoardCapability>(["view", "comment", "export", "inspect"]);
  if (powerLevel >= config.editPowerLevel) caps.add("edit");
  return caps;
};

/**
 * Management is NOT a capability: rename, archive and restore act on the board
 * record rather than its document.
 */
export const canManageBoards = (
  powerLevel: number,
  config: BoardCapabilityConfig = DEFAULT_BOARD_CAPABILITY_CONFIG,
): boolean => powerLevel >= config.managerPowerLevel;
