/**
 * One room's typing state (Matrix `m.typing` ephemeral event), as the data
 * layer last observed it. Read via `MatrixDataLayer.getTyping`; live updates
 * arrive as the `typing.changed` DataLayerEvent, which carries the same
 * `roomId` + `userIds` pair.
 */
export interface TypingDTO {
  roomId: string;
  /** User IDs currently typing, REPLACE semantics (Matrix m.typing). Excludes nobody — the UI filters self. */
  userIds: string[];
  /** When the layer last observed a typing-state change for this room (epoch ms). */
  updatedTs: number;
}
