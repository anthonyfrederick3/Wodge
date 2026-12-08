import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * The store is module-level and initializes once, so each test gets a fresh
 * module registry (vi.resetModules + dynamic import — same approach as
 * useTheme.test) with storage cleared before first init.
 */

async function freshModule() {
  return await import("./usePrivacySettings");
}

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe("usePrivacySettings", () => {
  it("defaults to broadcasting typing and public read receipts", async () => {
    const { usePrivacySettings } = await freshModule();
    const { result } = renderHook(() => usePrivacySettings());
    expect(result.current.broadcastTyping).toBe(true);
    expect(result.current.privateReadReceipts).toBe(false);
  });

  it("persists toggles to localStorage and re-reads them on a fresh init", async () => {
    const { usePrivacySettings } = await freshModule();
    const { result } = renderHook(() => usePrivacySettings());
    act(() => {
      result.current.setBroadcastTyping(false);
    });
    act(() => {
      result.current.setPrivateReadReceipts(true);
    });
    expect(result.current.broadcastTyping).toBe(false);
    expect(result.current.privateReadReceipts).toBe(true);
    expect(JSON.parse(window.localStorage.getItem("chat:privacy") ?? "{}")).toEqual({
      broadcastTyping: false,
      privateReadReceipts: true,
    });

    // A fresh module (new tab / reload) restores the persisted values.
    vi.resetModules();
    const restored = await freshModule();
    const { result: restoredResult } = renderHook(() => restored.usePrivacySettings());
    expect(restoredResult.current.broadcastTyping).toBe(false);
    expect(restoredResult.current.privateReadReceipts).toBe(true);
  });

  it("syncs cross-tab via the storage event", async () => {
    const { usePrivacySettings } = await freshModule();
    const { result } = renderHook(() => usePrivacySettings());
    act(() => {
      // Another tab's write: storage is already updated when the event fires.
      window.localStorage.setItem(
        "chat:privacy",
        JSON.stringify({ broadcastTyping: false, privateReadReceipts: true }),
      );
      window.dispatchEvent(new StorageEvent("storage", { key: "chat:privacy" }));
    });
    expect(result.current.broadcastTyping).toBe(false);
    expect(result.current.privateReadReceipts).toBe(true);
  });

  it("falls back to defaults on corrupt stored JSON", async () => {
    window.localStorage.setItem("chat:privacy", "not json {");
    const { usePrivacySettings } = await freshModule();
    const { result } = renderHook(() => usePrivacySettings());
    expect(result.current.broadcastTyping).toBe(true);
    expect(result.current.privateReadReceipts).toBe(false);
  });
});
