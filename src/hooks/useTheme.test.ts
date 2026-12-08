import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * useTheme's store is module-level and initializes once, so each test gets a
 * fresh module registry (vi.resetModules + dynamic import — intentionally
 * exercising the module boundary) with matchMedia stubbed before first init.
 */

type ChangeHandler = (e: { matches: boolean }) => void;

function stubMatchMedia(initialDark: boolean) {
  const handlers = new Set<ChangeHandler>();
  const mql = {
    matches: initialDark,
    media: "(prefers-color-scheme: dark)",
    addEventListener: (_: string, handler: ChangeHandler) => {
      handlers.add(handler);
    },
    removeEventListener: (_: string, handler: ChangeHandler) => {
      handlers.delete(handler);
    },
  };
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: () => mql,
  });
  return {
    setOsDark(dark: boolean) {
      mql.matches = dark;
      for (const handler of handlers) handler({ matches: dark });
    },
  };
}

async function freshUseTheme() {
  return await import("./useTheme");
}

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  document.documentElement.classList.remove("dark");
  document.querySelector("meta[name='theme-color']")?.remove();
});

afterEach(() => {
  document.documentElement.classList.remove("dark");
  window.localStorage.clear();
});

describe("useTheme", () => {
  it("defaults to system and resolves light when the OS is light", async () => {
    stubMatchMedia(false);
    const { useTheme } = await freshUseTheme();
    const { result } = renderHook(() => useTheme());

    expect(result.current.setting).toBe("system");
    expect(result.current.resolved).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("setSetting('dark') applies .dark, updates theme-color, and persists", async () => {
    stubMatchMedia(false);
    const { useTheme } = await freshUseTheme();
    const { result } = renderHook(() => useTheme());

    act(() => {
      result.current.setSetting("dark");
    });

    expect(result.current.setting).toBe("dark");
    expect(result.current.resolved).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.querySelector("meta[name='theme-color']")?.getAttribute("content")).toBe(
      "#1b1b1b",
    );
    expect(window.localStorage.getItem("chat:theme")).toBe("dark");
  });

  it("follows matchMedia changes while set to system", async () => {
    const os = stubMatchMedia(false);
    const { useTheme } = await freshUseTheme();
    const { result } = renderHook(() => useTheme());
    expect(result.current.resolved).toBe("light");

    act(() => {
      os.setOsDark(true);
    });

    expect(result.current.setting).toBe("system");
    expect(result.current.resolved).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("ignores OS changes once an explicit theme is chosen", async () => {
    const os = stubMatchMedia(false);
    const { useTheme } = await freshUseTheme();
    const { result } = renderHook(() => useTheme());

    act(() => {
      result.current.setSetting("light");
    });
    act(() => {
      os.setOsDark(true);
    });

    expect(result.current.resolved).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});
