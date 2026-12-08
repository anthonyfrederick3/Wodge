/**
 * Mirrors `Capability` in `@board-kit/contracts`. Declared locally rather than
 * imported: this package is a standalone Node service with its own toolchain
 * and must not depend on the board-kit workspace resolution (see
 * `board-kit/docs/CONSUMING.md`). The two are kept in step by the shell, which
 * consumes both.
 */
export type Capability = "view" | "comment" | "edit" | "export" | "inspect";

export interface CapabilityConfig {
  /** PL at or above which a member may manage the board record. */
  readonly managerPowerLevel: number;
  /** PL at or above which a member may mutate the document. */
  readonly editPowerLevel: number;
}

/**
 * A fresh `Set` on every call, deliberately — the bridge caches grants, and a
 * shared set would let any holder's mutation reach every other holder and the
 * cache entry itself.
 */
export const capabilitiesFor = (powerLevel: number, config: CapabilityConfig): Set<Capability> => {
  const caps = new Set<Capability>(["view", "comment", "export", "inspect"]);
  if (powerLevel >= config.editPowerLevel) caps.add("edit");
  return caps;
};

/**
 * Management is NOT a capability. Rename, delete and restore act on the board
 * record rather than its document, so they are checked separately and never
 * appear in a `CapabilitySet`.
 */
export const canManage = (powerLevel: number, config: CapabilityConfig): boolean =>
  powerLevel >= config.managerPowerLevel;
