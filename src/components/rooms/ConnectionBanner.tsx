import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useConnectionStatus } from "../../hooks/timeline/useConnectionStatus";

/** How long the "Back online." recovery flash stays before collapsing. */
const RECOVERY_FLASH_MS = 1300;
/**
 * Delay before unmounting a closed banner's content — matches the 240ms
 * grid-rows collapse transition so the content doesn't vanish mid-animation.
 */
const COLLAPSE_MS = 240;

type BannerTone = "offline" | "error" | "online";

const TONE_CLASS: Record<BannerTone, string> = {
  // Offline is informative, not alarming: sends are queued and auto-resend on
  // reconnect (see the bridge's drainOutbound).
  offline: "border-border bg-surface-muted text-fg-muted",
  error: "border-danger-border bg-danger-bg text-danger",
  // Dossier demo 14: presence-online tint, border at higher alpha, fg text.
  online:
    "border-[color-mix(in_oklch,var(--color-presence-online),transparent_55%)] bg-[color-mix(in_oklch,var(--color-presence-online),transparent_88%)] text-fg",
};

/**
 * A thin status bar shown below the room header when the connection is down.
 *
 * - `offline` → neutral notice; sends are queued and auto-resend on reconnect
 *   (see the bridge's drainOutbound), so this is informative, not alarming.
 * - `error`   → danger notice with the underlying message; the SDK keeps
 *   retrying the sync loop.
 * - recovery  → a "Back online." flash in the online tone for ~1.3s.
 * - `online` / `connecting` → nothing. "connecting" is suppressed so the
 *   banner doesn't flash on every boot/short blip.
 *
 * The banner grows/collapses via the grid-rows pattern (dossier demo 14):
 * an outer grid animates grid-template-rows 0fr↔1fr around an overflow-hidden
 * clip, so height changes animate instead of jumping.
 */
export function ConnectionBanner() {
  const status = useConnectionStatus();
  const [banner, setBanner] = useState<{ tone: BannerTone; message: string } | null>(null);
  // True while the collapse transition runs (content still mounted).
  const [closing, setClosing] = useState(false);
  const [open, setOpen] = useState(false);
  const wantOpen = banner !== null && !closing;
  // Sticky "the connection was down" flag, so an offline→connecting→online
  // path still earns the recovery flash (connecting is still down).
  const wasDown = useRef(false);
  const flashTimer = useRef(0);
  const clearTimer = useRef(0);

  useEffect(() => {
    return () => {
      window.clearTimeout(flashTimer.current);
      window.clearTimeout(clearTimer.current);
    };
  }, []);

  // Drive `open` toward wantOpen. Appearing goes through a rAF so the wrapper
  // paints once at 0fr first — flipping in the same commit would mount the
  // banner already open and skip the grow transition. Collapsing flips
  // immediately; the wrapper was already painted open, so the transition runs.
  useLayoutEffect(() => {
    if (wantOpen === open) return;
    if (open) {
      setOpen(false);
      return;
    }
    const raf = requestAnimationFrame(() => {
      setOpen(true);
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [wantOpen, open]);

  useEffect(() => {
    const show = (tone: BannerTone, message: string) => {
      // Cancel any pending unmount — a new banner reuses the open wrapper.
      window.clearTimeout(flashTimer.current);
      window.clearTimeout(clearTimer.current);
      setBanner({ tone, message });
      setClosing(false);
    };
    const collapse = () => {
      window.clearTimeout(clearTimer.current);
      setClosing(true);
      // Keep the content mounted until the collapse transition finishes.
      clearTimer.current = window.setTimeout(() => {
        setBanner(null);
        setClosing(false);
      }, COLLAPSE_MS);
    };

    if (status.state === "offline") {
      wasDown.current = true;
      show("offline", "You're offline. Messages will send when you reconnect.");
    } else if (status.state === "error") {
      wasDown.current = true;
      show(
        "error",
        `Connection problem${status.error.message ? `: ${status.error.message}` : ""}. Retrying…`,
      );
    } else if (status.state === "online" && wasDown.current) {
      // Recovery flash: confirm the reconnect, then collapse on its own.
      wasDown.current = false;
      show("online", "Back online.");
      flashTimer.current = window.setTimeout(collapse, RECOVERY_FLASH_MS);
    }
    // "connecting" never changes the banner: suppressed on boot so it doesn't
    // flash on every short blip, and mid-outage the down notice stays up.
  }, [status]);

  if (banner === null) return null;

  return (
    <div
      className={`grid transition-[grid-template-rows] duration-[240ms] ease-out ${
        open ? "[grid-template-rows:1fr]" : "[grid-template-rows:0fr]"
      }`}
    >
      <div className="overflow-hidden">
        <p
          role="status"
          className={`border-b px-4 py-2 text-xs transition-opacity duration-200 ease-out ${TONE_CLASS[banner.tone]} ${
            open ? "opacity-100" : "opacity-0"
          }`}
        >
          {banner.message}
        </p>
      </div>
    </div>
  );
}
