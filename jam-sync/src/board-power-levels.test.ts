import { describe, expect, it } from "vitest";
import { boardPowerLevelsFrom } from "./board-power-levels.js";

const env = (edit?: string, manager?: string): NodeJS.ProcessEnv => ({
  JAM_SYNC_EDIT_POWER_LEVEL: edit,
  JAM_SYNC_MANAGER_POWER_LEVEL: manager,
});

describe("boardPowerLevelsFrom", () => {
  it("leaves the defaults in place when neither level is set", () => {
    expect(boardPowerLevelsFrom({})).toBeUndefined();
    expect(boardPowerLevelsFrom(env("", ""))).toBeUndefined();
  });

  it("reads both levels, including zero and negative ones", () => {
    expect(boardPowerLevelsFrom(env("50", "100"))).toEqual({
      editPowerLevel: 50,
      managerPowerLevel: 100,
    });
    expect(boardPowerLevelsFrom(env("-1", "0"))).toEqual({
      editPowerLevel: -1,
      managerPowerLevel: 0,
    });
  });

  it("refuses a half-written policy", () => {
    expect(() => boardPowerLevelsFrom(env("50"))).toThrow(/both/);
    expect(() => boardPowerLevelsFrom(env("", "50"))).toThrow(/both/);
  });

  it.each(["50abc", "5.5", "moderator", " ", "9007199254740993"])("refuses %j", (raw) => {
    expect(() => boardPowerLevelsFrom(env(raw, "50"))).toThrow(/must be an integer/);
  });
});
