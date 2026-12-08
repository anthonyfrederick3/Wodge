import { useSyncExternalStore } from "react";
import { isTauri } from "../data/tauri/is-tauri";

/**
 * Theme preference — 'light' | 'dark' | 'system' — backed by a tiny module
 * store (no context/provider needed; there is exactly one theme per window).
 * The pre-paint boot for first load lives in public/theme-init.js; this hook
 * is the in-app control surface (Settings → Appearance) and keeps the DOM in
 * sync afterward: `.dark` on <html> + the theme-color meta. Storage events
 * sync the setting across tabs. Under Tauri, 'system' follows the native
 * shell's OS-theme signal (the webview's matchMedia doesn't always track it);
 * any Tauri failure silently falls back to matchMedia.
 */

export type ThemeSetting = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

const STORAGE_KEY = "chat:theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";
/** Keep in sync with public/theme-init.js. */
const THEME_COLOR: Record<ResolvedTheme, string> = { light: "#fafafa", dark: "#1b1b1b" };

let setting: ThemeSetting = "system";
let systemDark = false;
let initialized = false;
let snapshot: { setting: ThemeSetting; resolved: ResolvedTheme } = {
  setting: "system",
  resolved: "light",
};
const listeners = new Set<() => void>();

function readStoredSetting(): ThemeSetting {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    /* storage blocked — default */
  }
  return "system";
}

function resolvedNow(): ResolvedTheme {
  return setting === "system" ? (systemDark ? "dark" : "light") : setting;
}

function applyDom(resolved: ResolvedTheme): void {
  document.documentElement.classList.toggle("dark", resolved === "dark");
  let meta = document.querySelector<HTMLMetaElement>("meta[name='theme-color']");
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  meta.content = THEME_COLOR[resolved];
}

/** Recompute after any input change; sync the DOM and notify only on real change. */
function refresh(): void {
  const resolved = resolvedNow();
  applyDom(resolved);
  if (resolved !== snapshot.resolved || setting !== snapshot.setting) {
    snapshot = { setting, resolved };
    for (const listener of listeners) listener();
  }
}

function setSystemDark(dark: boolean): void {
  if (dark === systemDark) return;
  systemDark = dark;
  refresh();
}

function init(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  setting = readStoredSetting();
  // jsdom (and very old webviews) lack matchMedia — treat as light.
  const mql = typeof window.matchMedia === "function" ? window.matchMedia(DARK_QUERY) : null;
  systemDark = mql?.matches ?? false;
  snapshot = { setting, resolved: resolvedNow() };
  applyDom(snapshot.resolved);
  mql?.addEventListener("change", (e) => {
    setSystemDark(e.matches);
  });
  window.addEventListener("storage", (e) => {
    if (e.key !== null && e.key !== STORAGE_KEY) return;
    const next = readStoredSetting();
    if (next !== setting) {
      setting = next;
      refresh();
    }
  });
  if (isTauri()) {
    void (async () => {
      try {
        // Dynamic on purpose (platform-specific module): the Tauri API must
        // not load in plain web bundles — same runtime-branch pattern as
        // selectDataLayer's data-layer import.
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const appWindow = getCurrentWindow();
        const osTheme = await appWindow.theme();
        if (osTheme) setSystemDark(osTheme === "dark");
        await appWindow.onThemeChanged(({ payload }) => {
          setSystemDark(payload === "dark");
        });
      } catch {
        /* native theme signal unavailable — matchMedia stays the source */
      }
    })();
  }
}

function subscribe(listener: () => void): () => void {
  init();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): { setting: ThemeSetting; resolved: ResolvedTheme } {
  init();
  return snapshot;
}

function setSetting(next: ThemeSetting): void {
  setting = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* storage blocked — in-memory still applies for this session */
    }
    refresh();
  } else {
    snapshot = { setting, resolved: resolvedNow() };
  }
}

export function useTheme(): {
  setting: ThemeSetting;
  resolved: ResolvedTheme;
  setSetting: (next: ThemeSetting) => void;
} {
  const { setting: current, resolved } = useSyncExternalStore(subscribe, getSnapshot);
  return { setting: current, resolved, setSetting };
}
