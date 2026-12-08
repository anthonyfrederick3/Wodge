import { useSyncExternalStore } from "react";
import type { SurfaceProfile } from "@board-kit/contracts";
import { isTauri } from "../data/tauri/is-tauri";

/**
 * Which surface board-kit is rendering into, so it can pick a toolset that fits
 * the input available.
 *
 * This is NOT an authority decision. Capabilities answer what the viewer is
 * allowed to do and are read separately from the room's power levels; the
 * profile only says how much room there is to do it in. Keeping them apart is
 * deliberate — a phone must not be a demotion, and a wide screen must not be a
 * grant.
 */

/**
 * Tailwind's `md` breakpoint (48rem), which is also where the room layout
 * switches between one pane and two.
 *
 * Hand-kept in sync with those `md:` classes. A profile that disagreed with the
 * layout would hand board-kit the phone toolset on a screen showing the desktop
 * arrangement, which is worse than either answer alone.
 */
const WIDE_SCREEN = "(min-width: 48rem)";

const wideScreenQuery = (): MediaQueryList | null =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(WIDE_SCREEN)
    : null;

const subscribe = (onChange: () => void): (() => void) => {
  const query = wideScreenQuery();
  if (query === null) return () => undefined;
  query.addEventListener("change", onChange);
  return () => {
    query.removeEventListener("change", onChange);
  };
};

const getSnapshot = (): SurfaceProfile => {
  // An environment with no `matchMedia` is not evidence of a small screen, and
  // guessing "mobile" would strip tools from a desktop user for no reason.
  // Because the profile carries no authority, the accurate default is the right
  // one rather than the most restrictive one.
  if (wideScreenQuery()?.matches === false) return "mobile";
  // The native shell IS the desktop surface. Reporting it as "web" would be
  // simply wrong, even while board-kit happens to offer both the same tools.
  return isTauri() ? "desktop" : "web";
};

export function useSurfaceProfile(): SurfaceProfile {
  return useSyncExternalStore(subscribe, getSnapshot);
}
