import { describe, it, expect } from "vitest";
import { formatDayDivider, sameDay } from "./relative-time";

// A fixed reference "now": 2026-06-27, 12:00 local.
const NOW = new Date(2026, 5, 27, 12, 0, 0).getTime();
const at = (y: number, m: number, d: number, h = 9): number => new Date(y, m, d, h).getTime();

describe("sameDay", () => {
  it("is true for two times on the same local day", () => {
    expect(sameDay(at(2026, 5, 27, 1), at(2026, 5, 27, 23))).toBe(true);
  });

  it("is false across a day boundary", () => {
    expect(sameDay(at(2026, 5, 27, 23), at(2026, 5, 28, 0))).toBe(false);
  });
});

describe("formatDayDivider", () => {
  it("labels the current day 'Today'", () => {
    expect(formatDayDivider(at(2026, 5, 27, 8), NOW)).toBe("Today");
  });

  it("labels the prior day 'Yesterday'", () => {
    expect(formatDayDivider(at(2026, 5, 26, 22), NOW)).toBe("Yesterday");
  });

  it("uses a full date for older days", () => {
    const label = formatDayDivider(at(2026, 5, 20, 10), NOW);
    expect(label).not.toBe("Today");
    expect(label).not.toBe("Yesterday");
    expect(label).toMatch(/2026/);
    expect(label).toMatch(/June/);
  });
});
