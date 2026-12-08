import { useEffect, useRef, useState } from "react";

/** A loading signal that would flash for under this long never appears. */
export const SIGNAL_SHOW_DELAY_MS = 500;
/** Once shown, a loading signal dwells at least this long (anti-flicker). */
export const SIGNAL_MIN_DWELL_MS = 1000;

/**
 * The dossier's anti-flicker contract for loading signals (demo 16): delay
 * showing until the operation has lasted 500ms; once visible, hold for at
 * least 1s even if the operation finishes earlier. Returns whether the signal
 * should be VISIBLE — callers drive their spinner/shimmer from it while their
 * disabled/aria-busy states keep tracking the real operation.
 */
export function useLoadingSignal(active: boolean): boolean {
  const [shown, setShown] = useState(false);
  const shownAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (active) {
      const delay = window.setTimeout(() => {
        shownAtRef.current = Date.now();
        setShown(true);
      }, SIGNAL_SHOW_DELAY_MS);
      return () => {
        clearTimeout(delay);
      };
    }
    const shownAt = shownAtRef.current;
    if (shownAt === null) return undefined; // never shown — nothing to hold
    const remaining = Math.max(0, SIGNAL_MIN_DWELL_MS - (Date.now() - shownAt));
    const dwell = window.setTimeout(() => {
      shownAtRef.current = null;
      setShown(false);
    }, remaining);
    return () => {
      clearTimeout(dwell);
    };
  }, [active]);

  return shown;
}
