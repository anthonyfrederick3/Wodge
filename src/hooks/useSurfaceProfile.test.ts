import { describe, it, expect, vi, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useSurfaceProfile } from "./useSurfaceProfile";

/**
 * The profile decides which toolset board-kit offers. It is deliberately not an
 * authority decision — capabilities are read from power levels elsewhere — so
 * these cases are about accuracy, not about failing closed.
 */

/** Captures the listeners the hook registers so a width change can be fired. */
const stubMatchMedia = (wide: boolean) => {
  const listeners = new Set<() => void>();
  const queries: string[] = [];
  let matches = wide;
  window.matchMedia = vi.fn((query: string) => {
    queries.push(query);
    return {
      get matches() {
        return matches;
      },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList;
  });
  return {
    queries,
    resize: (nowWide: boolean) => {
      matches = nowWide;
      act(() => {
        for (const fn of listeners) fn();
      });
    },
    listenerCount: () => listeners.size,
  };
};

afterEach(() => {
  // @ts-expect-error — jsdom has no matchMedia of its own to restore.
  delete window.matchMedia;
  // @ts-expect-error — only present when a test simulates the native shell.
  delete window.__TAURI_INTERNALS__;
});

describe("useSurfaceProfile", () => {
  it("reports mobile on a narrow screen", () => {
    stubMatchMedia(false);
    expect(renderHook(() => useSurfaceProfile()).result.current).toBe("mobile");
  });

  it("reports web on a wide screen in a browser", () => {
    stubMatchMedia(true);
    expect(renderHook(() => useSurfaceProfile()).result.current).toBe("web");
  });

  it("reports desktop in the native shell", () => {
    stubMatchMedia(true);
    // What `isTauri` reads.
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(renderHook(() => useSurfaceProfile()).result.current).toBe("desktop");
  });

  it("stays mobile in the native shell on a narrow screen", () => {
    stubMatchMedia(false);
    // Tauri targets phones too, so the shell alone cannot mean a wide surface.
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(renderHook(() => useSurfaceProfile()).result.current).toBe("mobile");
  });

  it("follows the screen across a resize", () => {
    const media = stubMatchMedia(true);
    const { result } = renderHook(() => useSurfaceProfile());
    expect(result.current).toBe("web");

    media.resize(false);

    // A window dragged narrow must restyle the toolbar, not keep the tools of
    // the size it was opened at.
    expect(result.current).toBe("mobile");
  });

  it("stops listening when the last consumer unmounts", () => {
    const media = stubMatchMedia(true);
    const { unmount } = renderHook(() => useSurfaceProfile());
    expect(media.listenerCount()).toBe(1);

    unmount();

    expect(media.listenerCount()).toBe(0);
  });

  it("queries the same breakpoint the room layout switches at", () => {
    const media = stubMatchMedia(true);
    renderHook(() => useSurfaceProfile());
    // Tailwind's `md`. The room pane's `md:` classes and this string have to
    // agree, or the profile describes a layout the user isn't looking at.
    expect(media.queries).toContain("(min-width: 48rem)");
  });

  it("assumes a full-size surface when the browser cannot be asked", () => {
    // No matchMedia at all. Guessing "mobile" would strip tools from a desktop
    // user on no evidence; the profile grants no authority either way.
    expect(renderHook(() => useSurfaceProfile()).result.current).toBe("web");
  });
});
