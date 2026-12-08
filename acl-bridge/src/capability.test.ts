import { canManage, capabilitiesFor } from "./capability.js";

const DEFAULTS = { managerPowerLevel: 50, editPowerLevel: 0 };

describe("capabilitiesFor", () => {
  it("grants view, comment, edit, export and inspect to an ordinary member", () => {
    expect([...capabilitiesFor(0, DEFAULTS)].sort()).toEqual([
      "comment",
      "edit",
      "export",
      "inspect",
      "view",
    ]);
  });

  it("grants the same set to a moderator", () => {
    // Management is separate from capability: rename, delete and restore act on
    // the board RECORD, not its document, so they are not capabilities and a
    // moderator gets no extra document rights for being one.
    expect([...capabilitiesFor(50, DEFAULTS)].sort()).toEqual([
      "comment",
      "edit",
      "export",
      "inspect",
      "view",
    ]);
  });

  it("withholds edit below the edit threshold", () => {
    const caps = capabilitiesFor(0, { managerPowerLevel: 50, editPowerLevel: 25 });
    expect(caps.has("edit")).toBe(false);
    expect(caps.has("comment")).toBe(true);
    expect(caps.has("view")).toBe(true);
  });

  it("returns a fresh set each call", () => {
    // A shared set would let one caller's mutation reach every other holder,
    // including one cached inside the bridge.
    const a = capabilitiesFor(0, DEFAULTS);
    const b = capabilitiesFor(0, DEFAULTS);
    expect(a).not.toBe(b);
    a.delete("edit");
    expect(b.has("edit")).toBe(true);
  });
});

describe("canManage", () => {
  it("is true at or above the manager level and false below", () => {
    expect(canManage(50, DEFAULTS)).toBe(true);
    expect(canManage(100, DEFAULTS)).toBe(true);
    expect(canManage(49, DEFAULTS)).toBe(false);
    expect(canManage(0, DEFAULTS)).toBe(false);
  });
});
