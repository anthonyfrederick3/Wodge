import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { dismissToast, getToasts, pushToast, resetToasts, TOAST_EXIT_MS } from "./toast";

beforeEach(() => {
  vi.useFakeTimers();
  resetToasts();
});

afterEach(() => {
  resetToasts();
  vi.useRealTimers();
});

describe("toast store", () => {
  it("marks a dismissed toast exiting, then removes it after TOAST_EXIT_MS", () => {
    const id = pushToast("Boom");
    dismissToast(id);
    // Exit-pending: still present, flagged for the exit transition.
    expect(getToasts()).toEqual([{ id, message: "Boom", kind: "error", exiting: true }]);
    vi.advanceTimersByTime(TOAST_EXIT_MS - 1);
    expect(getToasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(getToasts()).toEqual([]);
  });

  it("dismissing an already-exiting toast is a no-op (single removal)", () => {
    const id = pushToast("Boom");
    dismissToast(id);
    dismissToast(id);
    expect(getToasts()).toHaveLength(1);
    vi.advanceTimersByTime(TOAST_EXIT_MS * 2);
    expect(getToasts()).toEqual([]);
  });

  it("dismissing an unknown id is a no-op", () => {
    const id = pushToast("Stay");
    dismissToast(id + 999);
    expect(getToasts()).toEqual([{ id, message: "Stay", kind: "error" }]);
    vi.advanceTimersByTime(TOAST_EXIT_MS * 2);
    expect(getToasts()).toHaveLength(1);
  });

  it("resetToasts cancels pending exit timers", () => {
    const id = pushToast("Boom");
    dismissToast(id);
    resetToasts();
    // The cleared timer must not fire into the next test's store.
    const other = pushToast("Next");
    vi.advanceTimersByTime(TOAST_EXIT_MS * 2);
    expect(getToasts()).toEqual([{ id: other, message: "Next", kind: "error" }]);
  });
});
