import { describe, it, expect, afterEach } from "vitest";
import { isTauri } from "./is-tauri";

const w = window as unknown as Record<string, unknown>;

describe("isTauri", () => {
  afterEach(() => {
    delete w.__TAURI_INTERNALS__;
    delete w.__TAURI__;
  });

  it("is false in a plain browser (no Tauri globals)", () => {
    expect(isTauri()).toBe(false);
  });

  it("is true when the Tauri v2 internals global is present", () => {
    w.__TAURI_INTERNALS__ = {};
    expect(isTauri()).toBe(true);
  });

  it("is true for the v1 global too", () => {
    w.__TAURI__ = {};
    expect(isTauri()).toBe(true);
  });
});
