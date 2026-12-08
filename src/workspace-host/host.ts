import {
  WORKSPACE_BRIDGE_VERSION,
  parseAppMessage,
  type HostToAppMessage,
  type AppToHostMessage,
} from "@chat/contracts/workspace/bridge";
import type { WorkspaceDocKind } from "@chat/contracts/dtos/rooms";

/**
 * The workspace-HOST logic: it runs on a SEPARATE origin from the app, loads CryptPad's
 * Integration API (`cryptpad-api.js`), and bridges it to the app over postMessage. It
 * imports ONLY the bridge protocol — never the data layer, Matrix client, or any key
 * material — so the isolation the design depends on is enforced at the import boundary,
 * not just by convention: a bug here cannot reach the app's E2EE keys.
 *
 * Flow: the app frames this page → the host posts `ready` → the app posts `open` with the
 * decrypted document bytes + session key → the host mounts the CryptPad editor → CryptPad's
 * callbacks come back as `newKey` (a generated session key to seal) and `save` (edited bytes
 * to re-encrypt and store). The host never persists anything; the app owns storage + keys.
 */

/** The subset of the CryptPad Integration API config this host builds. */
export interface CryptPadConfig {
  document: {
    /**
     * Where the editor fetches the document body. OMITTED for a brand-new
     * document — see `onOpen`. Optional because "there is no body yet" is a real
     * state, not a zero-byte one.
     */
    url?: string;
    key?: string;
    fileType: string;
    title: string;
  };
  documentType: string;
  /**
   * REQUIRED even when empty. CryptPad's `createOOConfig` does
   * `copy(ooconfig.editorConfig, integrationConfig.editorConfig)`, and `copy` runs
   * `Object.keys` on it — so omitting it throws "Cannot convert undefined or null
   * to object" deep inside `startOO` and the editor hangs at "syncing changes,
   * please wait" with nothing on screen to say why. Verified live on 2026.5.1.
   */
  editorConfig: Record<string, unknown>;
  events: {
    onReady: () => void;
    /**
     * CryptPad's onNewKey. `old` is its CURRENT session key: for a FIRST creation there is
     * none, and cryptpad-api.js passes `undefined` (NOT `null`) — the config seeds no
     * `document.key`. The bridge contract is `string | null`, so the relay below normalizes
     * `undefined → null`; forwarding `undefined` verbatim makes `parseHostMessage` drop the
     * whole `newKey` (its `old` fails `isNullOrStr`), and the editor then hangs forever
     * waiting for the key it just asked us to reconcile.
     */
    onNewKey: (
      data: { old: string | null | undefined; new: string },
      cb: (key: string) => void,
    ) => void;
    onSave: (data: Blob, cb: () => void) => void;
    onError: (err: unknown) => void;
  };
  autosave: number;
}

export type CryptPadApi = (containerId: string, config: CryptPadConfig) => void;

/**
 * Dependencies injected so the logic is testable without a DOM or a real CryptPad: the
 * real page passes `window.CryptPadAPI`, a parent-posting function bound to the app origin,
 * `URL.createObjectURL`, a Blob→bytes reader, and a window message subscription.
 */
export interface WorkspaceHostDeps {
  cryptPadApi: CryptPadApi;
  /** Post a message to the app parent. The caller binds this to the EXACT app origin. */
  postToApp: (message: HostToAppMessage) => void;
  /** The app origin every inbound message must come from. */
  appOrigin: string;
  /** Identity of the frame the app messages must originate from (the parent window). */
  appSource: unknown;
  containerId: string;
  createObjectURL: (blob: Blob) => string;
  readBlob: (blob: Blob) => Promise<Uint8Array>;
  /** Subscribe to inbound messages; returns an unsubscribe. */
  subscribe: (handler: (event: MessageEvent) => void) => () => void;
}

/**
 * CryptPad app + file-extension per document kind. These strings are CryptPad's; the
 * bridge passes them straight through. VERIFIED against a live 2026.5.1 instance:
 * `cryptpad-api.js` normalises `spreadsheet`/`cell` to `sheet`, `slide` to
 * `presentation`, and `word`/`text` to `doc`, so those are the canonical names.
 *
 * `doc` is the OnlyOffice word processor, which is what "New document" should mean.
 * All three OnlyOffice-backed kinds require OnlyOffice installed on the instance
 * (`CPAD_INSTALL_ONLYOFFICE`); without it they stall at "Loading…". They also
 * require `onOpen` to omit `document.url` for a new document rather than pass an
 * empty blob — see the comment there, which is the finding that made this mapping
 * possible.
 */
const KIND_TO_APP: Record<WorkspaceDocKind, { documentType: string; fileType: string }> = {
  doc: { documentType: "doc", fileType: "docx" },
  sheet: { documentType: "sheet", fileType: "xlsx" },
  slide: { documentType: "presentation", fileType: "pptx" },
  form: { documentType: "form", fileType: "form" },
};

const envelope = <T extends HostToAppMessage["type"]>(type: T) =>
  ({ type, version: WORKSPACE_BRIDGE_VERSION }) as const;

export interface WorkspaceHost {
  destroy: () => void;
}

/**
 * Wire the bridge to CryptPad. Announces `ready`, then on each `open` mounts the editor and
 * relays CryptPad's `onNewKey`/`onSave`/`onError` back as bridge messages. Returns a handle
 * whose `destroy` detaches the listener.
 */
export function createWorkspaceHost(deps: WorkspaceHostDeps): WorkspaceHost {
  const { cryptPadApi, postToApp, appOrigin, appSource, containerId } = deps;
  // The pad the editor currently holds — stamped onto save/newKey/error so the app knows
  // which pad a callback belongs to. Set by `open`.
  let currentPadId: string | null = null;
  // A CryptPad onNewKey callback awaiting the app's reconciled key (workspace.useKey).
  let pendingKeyCb: ((key: string) => void) | null = null;

  const onOpen = (msg: Extract<AppToHostMessage, { type: "workspace.open" }>): void => {
    currentPadId = msg.padId;
    const app = KIND_TO_APP[msg.kind];
    // A NEW document has no body, and "no body" is NOT "a zero-byte body".
    //
    // The Integration API fetches `document.url` and hands the result to the editor
    // as the document. For an OnlyOffice format an empty blob is not a document —
    // a .docx is a zip — so the editor hangs at "syncing changes, please wait"
    // forever. Verified live against 2026.5.1.
    //
    // Omitting the url takes CryptPad's own documented fallback: `getBlob` fails,
    // it warns, and it starts the editor with NO blob, which is how a blank
    // document is meant to be created. The code app happened to tolerate the empty
    // blob because plain text may legitimately be empty; the OnlyOffice ones do not.
    //
    // The host mints its OWN object URL from the bytes when there ARE bytes — a blob
    // URL from the app origin would be unreadable here (blob URLs are origin-scoped).
    const body = msg.content !== null && msg.content.byteLength > 0 ? msg.content : null;
    const url = body === null ? undefined : deps.createObjectURL(new Blob([new Uint8Array(body)]));
    const config: CryptPadConfig = {
      document: {
        ...(url === undefined ? {} : { url }),
        // Omit the key for a NEW pad so CryptPad generates one (returned via onNewKey).
        ...(msg.key === null ? {} : { key: msg.key }),
        fileType: app.fileType,
        title: msg.title,
      },
      documentType: app.documentType,
      // Empty, but present — see the type. This is not a placeholder to fill in
      // later; its absence is a crash.
      editorConfig: {},
      events: {
        onReady: () => {
          /* editor mounted; the bridge `ready` was already sent on init */
        },
        onNewKey: (data, cb) => {
          const padId = currentPadId;
          if (padId === null) {
            // No pad context (should not happen): fall back to accepting CryptPad's key.
            cb(data.new);
            return;
          }
          // ACKNOWLEDGED handshake: DON'T accept CryptPad's key yet. Ask the app which key
          // to use; it reconciles against the current sealed key (a concurrent creator may
          // have won) and replies with `workspace.useKey`, which releases this callback.
          // Without this deferral two cold-openers would each accept their OWN key and split
          // the session.
          //
          // NORMALIZE `old` to the contract: CryptPad passes `undefined` on first creation,
          // but the wire shape is `string | null`, and `parseHostMessage` DROPS a `newKey`
          // whose `old` is `undefined` — which would silently hang the editor. `?? null`.
          pendingKeyCb = cb;
          postToApp({
            ...envelope("workspace.newKey"),
            padId,
            key: data.new,
            old: data.old ?? null,
            new: data.new,
          });
        },
        onSave: (data, cb) => {
          const padId = currentPadId;
          deps
            .readBlob(data)
            .then((content) => {
              if (padId !== null) {
                postToApp({ ...envelope("workspace.save"), padId, content });
              }
              cb();
            })
            .catch((err: unknown) => {
              postToApp({ ...envelope("workspace.error"), padId, message: String(err) });
            });
        },
        onError: (err) => {
          postToApp({ ...envelope("workspace.error"), padId: currentPadId, message: String(err) });
        },
      },
      autosave: 10,
    };
    cryptPadApi(containerId, config);
  };

  const handler = (event: MessageEvent): void => {
    // Pin BOTH the origin and the source frame before trusting anything — the same gate
    // the app's own embeds use. A message from any other origin/frame is ignored.
    if (event.origin !== appOrigin) return;
    if (event.source !== appSource) return;
    const msg = parseAppMessage(event.data);
    if (msg === null) return;
    if (msg.type === "workspace.open") {
      onOpen(msg);
    } else if (msg.type === "workspace.useKey") {
      // The app's reconciled answer to our newKey — release CryptPad's onNewKey callback
      // with the CANONICAL key, only for the pad currently open.
      if (pendingKeyCb !== null && msg.padId === currentPadId) {
        const cb = pendingKeyCb;
        pendingKeyCb = null;
        cb(msg.key);
      }
    }
    // theme is accepted by the protocol but CryptPad theming is out of scope for the
    // prototype; it is parsed (so a malformed one is still rejected) and then ignored.
  };

  const unsubscribe = deps.subscribe(handler);
  // Announce the host is mounted and listening. The app waits for this before `open`.
  postToApp(envelope("workspace.ready"));

  return {
    destroy: () => {
      unsubscribe();
    },
  };
}
