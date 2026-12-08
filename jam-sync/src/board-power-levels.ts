/** The thresholds the ACL bridge grades against. */
export interface BoardPowerLevels {
  readonly managerPowerLevel: number;
  readonly editPowerLevel: number;
}

const EDIT = "JAM_SYNC_EDIT_POWER_LEVEL";
const MANAGER = "JAM_SYNC_MANAGER_POWER_LEVEL";

const powerLevel = (name: string, raw: string): number => {
  const value = /^-?\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`);
  return value;
};

/**
 * The deployment's board thresholds, matching `boards` in Chat's config.json.
 *
 * The same all-or-nothing rule as that block: neither set means the default
 * collaborative levels, and anything half-written or malformed THROWS. Falling
 * back would leave editing open at PL 0 for an operator who meant to restrict
 * it. Empty counts as unset, because compose passes an absent variable as "".
 */
export const boardPowerLevelsFrom = (env: NodeJS.ProcessEnv): BoardPowerLevels | undefined => {
  const edit = env[EDIT] ?? "";
  const manager = env[MANAGER] ?? "";
  if (edit === "" && manager === "") return undefined;
  if (edit === "" || manager === "") throw new Error(`Set both ${EDIT} and ${MANAGER}, or neither`);
  return {
    editPowerLevel: powerLevel(EDIT, edit),
    managerPowerLevel: powerLevel(MANAGER, manager),
  };
};
