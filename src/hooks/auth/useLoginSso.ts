import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { useDataLayer } from "../../data/data-layer-context";
import { DataLayerError } from "../../data/errors";
import { useLogger } from "../../lib/log-context";
import { clearMediaBlobCache } from "../media/media-blob-cache";
import { QUERY_KEYS } from "../../lib/query";
import { isTauri } from "../../data/tauri/is-tauri";

/** What the popup's callback page postMessages back to the opener. */
interface SsoCallbackMessage {
  type: "matrix-sso-callback";
  state: string;
  loginToken: string;
}

/** Give up on a popup that never completes/closes, so the mutation can't hang. */
const SSO_POPUP_TIMEOUT_MS = 5 * 60_000;

/**
 * Wait for the SSO popup to postMessage its `{ state, loginToken }` back, or
 * reject if the user closes the popup first. Only accepts messages from our own
 * origin and of our callback type (so a stray cross-origin postMessage can't
 * inject a token). A short grace after `closed` lets a message posted just
 * before `window.close()` still arrive.
 */
function waitForSsoCallback(popup: Window): Promise<SsoCallbackMessage> {
  return new Promise((resolve, reject) => {
    const origin = window.location.origin;
    let settled = false;
    let closeGrace: number | null = null;

    const cleanup = (): void => {
      settled = true;
      window.removeEventListener("message", onMessage);
      window.clearInterval(poll);
      window.clearTimeout(timeout);
      if (closeGrace !== null) window.clearTimeout(closeGrace);
    };

    const onMessage = (e: MessageEvent): void => {
      if (settled || e.origin !== origin) return;
      const data = e.data as Partial<SsoCallbackMessage> | null;
      if (
        data?.type !== "matrix-sso-callback" ||
        typeof data.state !== "string" ||
        typeof data.loginToken !== "string"
      ) {
        return;
      }
      cleanup();
      resolve({ type: "matrix-sso-callback", state: data.state, loginToken: data.loginToken });
    };
    window.addEventListener("message", onMessage);

    const poll = window.setInterval(() => {
      if (settled || !popup.closed || closeGrace !== null) return;
      closeGrace = window.setTimeout(() => {
        if (!settled) {
          cleanup();
          reject(new Error("Sign-in window was closed before completing."));
        }
      }, 500);
    }, 400);

    // Bound the wait: a popup left open forever (never completes, never closed)
    // would otherwise hang the mutation and leak the listener + interval.
    const timeout = window.setTimeout(() => {
      if (settled) return;
      cleanup();
      try {
        if (!popup.closed) popup.close();
      } catch {
        // already gone
      }
      reject(new Error("Sign-in timed out. Close the pop-up and try again."));
    }, SSO_POPUP_TIMEOUT_MS);
  });
}

/**
 * Popup-based SSO sign-in. Opens the homeserver's SSO redirect in a popup, waits
 * for the callback page to hand back `{ state, loginToken }`, then completes the
 * login. The opener never navigates, so all SSO state stays in memory (IL-4: no
 * web storage). On success, primes the session cache like `usePasswordLogin`.
 *
 * The mutation argument is the homeserver URL plus an optional `idpId` — a
 * per-provider button targets that IdP directly; omitted, the homeserver shows
 * its own picker. Errors (pop-up blocked, window closed, or a rejected token
 * exchange) surface via `mutation.error`; the SSO UI renders the message inline.
 */
export function useLoginSso() {
  const dataLayer = useDataLayer();
  const queryClient = useQueryClient();
  const logger = useLogger();
  return useMutation({
    // The SSO UI renders its own inline error; skip the global toast.
    meta: { suppressErrorToast: true },
    mutationFn: async ({ server, idpId }: { server: string; idpId?: string }) => {
      logger.info(
        { event: "login.sso.attempt", module: "hooks/auth/useLoginSso" },
        "SSO login attempt",
      );
      const { authorizeUrl, state } = await dataLayer.loginSsoStart(server, idpId);
      // Native (Tauri): loginSsoStart already opened the system browser + started a loopback
      // listener (in Rust); loginSsoComplete blocks on that capture, so there's no popup or
      // postMessage. The empty `code` signals "wait for the loopback".
      if (isTauri()) {
        return dataLayer.loginSsoComplete(state, "");
      }
      const popup = window.open(authorizeUrl, "matrix-sso-login", "width=500,height=700");
      if (!popup) {
        throw new Error("Pop-up blocked. Allow pop-ups for this site, then try again.");
      }
      let callback: SsoCallbackMessage;
      try {
        callback = await waitForSsoCallback(popup);
      } finally {
        if (!popup.closed) popup.close();
      }
      // The callback echoes the state we issued; complete re-checks it server-side
      // against the in-memory nonce too (defense in depth). Guard here first so a
      // mismatched message never reaches the token exchange.
      if (callback.state !== state) {
        throw new Error("SSO sign-in could not be verified. Please try again.");
      }
      return dataLayer.loginSsoComplete(callback.state, callback.loginToken);
    },
    onSuccess: (session) => {
      logger.info(
        { event: "login.sso.success", module: "hooks/auth/useLoginSso" },
        "SSO login succeeded",
      );
      // Drop any prior session's media blobs before priming the new one (IL-4).
      clearMediaBlobCache();
      queryClient.setQueryData<SessionDTO | null>(QUERY_KEYS.session, session);
    },
    onError: (error) => {
      const code = DataLayerError.is(error) ? error.code : "Unknown";
      logger.warn(
        { event: "login.sso.failed", code, module: "hooks/auth/useLoginSso" },
        "SSO login failed",
      );
    },
  });
}
