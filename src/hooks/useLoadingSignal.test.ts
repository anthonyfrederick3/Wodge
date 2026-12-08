import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useLoadingSignal, SIGNAL_SHOW_DELAY_MS, SIGNAL_MIN_DWELL_MS } from "./useLoadingSignal";

describe("useLoadingSignal (anti-flicker contract: 500ms show-delay, ≥1s dwell)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays hidden for a sub-500ms operation", () => {
    const { result, rerender } = renderHook(({ active }) => useLoadingSignal(active), {
      initialProps: { active: true },
    });
    act(() => {
      vi.advanceTimersByTime(SIGNAL_SHOW_DELAY_MS - 1);
    });
    rerender({ active: false });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current).toBe(false);
  });

  it("shows at 500ms while the operation continues", () => {
    const { result } = renderHook(() => useLoadingSignal(true));
    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(SIGNAL_SHOW_DELAY_MS);
    });
    expect(result.current).toBe(true);
  });

  it("dwells ≥1s once shown, even when the operation finishes earlier", () => {
    const { result, rerender } = renderHook(({ active }) => useLoadingSignal(active), {
      initialProps: { active: true },
    });
    act(() => {
      vi.advanceTimersByTime(SIGNAL_SHOW_DELAY_MS + 100); // shown at 500ms
    });
    rerender({ active: false }); // finishes at 600ms
    expect(result.current).toBe(true);
    act(() => {
      vi.advanceTimersByTime(899); // 1.499s total — still dwelling
    });
    expect(result.current).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(false);
  });

  it("a restart inside the dwell cancels the pending hide without flashing", () => {
    const { result, rerender } = renderHook(({ active }) => useLoadingSignal(active), {
      initialProps: { active: true },
    });
    act(() => {
      vi.advanceTimersByTime(SIGNAL_SHOW_DELAY_MS);
    });
    rerender({ active: false });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    rerender({ active: true });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current).toBe(true); // never hid, still active
  });

  it("re-arms the show-delay after a full hide", () => {
    const { result, rerender } = renderHook(({ active }) => useLoadingSignal(active), {
      initialProps: { active: true },
    });
    act(() => {
      vi.advanceTimersByTime(SIGNAL_SHOW_DELAY_MS);
    });
    rerender({ active: false });
    act(() => {
      vi.advanceTimersByTime(SIGNAL_MIN_DWELL_MS);
    });
    expect(result.current).toBe(false);
    rerender({ active: true });
    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(SIGNAL_SHOW_DELAY_MS);
    });
    expect(result.current).toBe(true);
  });
});
