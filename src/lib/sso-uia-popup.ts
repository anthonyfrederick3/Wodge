/**
 * Drive an SSO user-interactive-auth (UIA) step (M6): open Synapse's UIA-SSO
 * fallback page in a popup so the user re-authenticates at their IdP, and resolve
 * once they're done. The fallback completes server-side (it doesn't hand us a
 * token like login-SSO does), so completion is detected heuristically — when the
 * popup closes. The data layer then retries the guarded op with the session
 * alone. IL-4-clean: no storage; the only state is the transient window handle.
 *
 * Injected into `WebDataLayer` (see `selectDataLayer`) as its `ssoUiaHandler`.
 *
 * Used ONLY for non-destructive UIA — device sign-out. Because the popup opens
 * AFTER the challenge (past the click gesture) and closing it can't confirm the
 * auth actually completed, a cancelled popup just makes the op fail cleanly with
 * nothing lost. That heuristic is unsafe for a DESTRUCTIVE op: encryption reset
 * deletes key backups + secret storage before the UIA callback, so reset is
 * refused upstream (data layer) rather than driven through here.
 */

/** Give up polling for the popup after this long, so a never-closed window can't
 * hang the op ("Signing out…") or leak its poll interval forever. */
const POPUP_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 350;

export function openSsoUiaPopup(fallbackUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const popup = window.open(fallbackUrl, "chat-sso-uia", "popup,width=480,height=680");
    if (popup === null) {
      reject(
        new Error(
          "The re-authentication window was blocked. Allow pop-ups for this site and retry.",
        ),
      );
      return;
    }
    let poll = 0;
    const timeout = window.setTimeout(() => {
      window.clearInterval(poll);
      try {
        if (!popup.closed) popup.close();
      } catch {
        // Cross-origin / already gone — nothing to do.
      }
      reject(new Error("Re-authentication timed out. Close the pop-up and try again."));
    }, POPUP_TIMEOUT_MS);
    poll = window.setInterval(() => {
      if (popup.closed) {
        window.clearInterval(poll);
        window.clearTimeout(timeout);
        resolve();
      }
    }, POLL_MS);
  });
}
