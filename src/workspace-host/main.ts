import { WORKSPACE_BRIDGE_VERSION, type HostToAppMessage } from "@chat/contracts/workspace/bridge";
import { createWorkspaceHost, type CryptPadApi } from "./host";

/**
 * Browser entry for the app-owned workspace-host page. It runs on a SEPARATE origin from
 * the app (in production), loads CryptPad's `cryptpad-api.js` from the configured CryptPad
 * origin, and bridges it to the app via postMessage. All the logic lives in
 * {@link createWorkspaceHost} (unit-tested); this shell only supplies the real browser
 * dependencies and the two origins the app passes on the iframe `src`:
 *
 *   /workspace-host.html?appOrigin=<app>&cryptPadOrigin=<cryptpad-main>
 *
 * `appOrigin` is the origin every inbound message is pinned to and the ONLY target this
 * page will postMessage to (never "*"). `cryptPadOrigin` is where `cryptpad-api.js` loads
 * from. Both are validated as bare http(s) origins before anything runs.
 */

const ORIGIN_RE = /^https?:\/\/[^/?#\s]+$/;
const CONTAINER_ID = "editor-container";

const params = new URLSearchParams(window.location.search);
const appOrigin = params.get("appOrigin");
const cryptPadOrigin = params.get("cryptPadOrigin");

/** No validated app origin yet, so we cannot postMessage safely — surface in the DOM. */
const bail = (message: string): void => {
  document.body.textContent = `workspace-host: ${message}`;
};

if (appOrigin === null || !ORIGIN_RE.test(appOrigin)) {
  bail("missing or invalid appOrigin");
} else if (cryptPadOrigin === null || !ORIGIN_RE.test(cryptPadOrigin)) {
  bail("missing or invalid cryptPadOrigin");
} else {
  const parentWindow = window.parent;
  const postToApp = (message: HostToAppMessage): void => {
    // EXACT target origin — a workspace pad's bytes/keys must never go to "*".
    parentWindow.postMessage(message, appOrigin);
  };
  const reportLoadError = (message: string): void => {
    postToApp({ type: "workspace.error", version: WORKSPACE_BRIDGE_VERSION, padId: null, message });
  };

  const start = (): void => {
    const api = (window as unknown as { CryptPadAPI?: unknown }).CryptPadAPI;
    if (typeof api !== "function") {
      reportLoadError("cryptpad-api.js did not define CryptPadAPI");
      return;
    }
    createWorkspaceHost({
      cryptPadApi: api as CryptPadApi,
      postToApp,
      appOrigin,
      appSource: parentWindow,
      containerId: CONTAINER_ID,
      createObjectURL: (blob) => URL.createObjectURL(blob),
      readBlob: async (blob) => new Uint8Array(await blob.arrayBuffer()),
      subscribe: (handler) => {
        window.addEventListener("message", handler);
        return () => {
          window.removeEventListener("message", handler);
        };
      },
    });
  };

  // Load cryptpad-api.js from the CryptPad origin (served with `ACAO: *`), then start.
  const script = document.createElement("script");
  script.src = `${cryptPadOrigin}/cryptpad-api.js`;
  script.addEventListener("load", start);
  script.addEventListener("error", () => {
    reportLoadError("failed to load cryptpad-api.js");
  });
  document.head.appendChild(script);
}
