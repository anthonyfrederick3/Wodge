import type { WorkspaceDocKind } from "../dtos/rooms";

/**
 * The postMessage protocol between the app (WorkspaceSurface) and the app-owned
 * workspace-host page that runs CryptPad's Integration API (`cryptpad-api.js`).
 *
 * WHY a message protocol at all: the host is meant to run on a SEPARATE origin from
 * the app (the recommended deployment) so `cryptpad-api.js` never shares the origin
 * that holds the Matrix E2EE keys — an isolation the spike flagged as the one real
 * supply-chain exposure. App and host therefore speak ONLY through this narrow
 * channel, and every INBOUND message is untrusted: a compromised frame on the other
 * origin could send anything, so each is shape-checked here (parseHostMessage /
 * parseAppMessage) exactly like a wire event, and a malformed one is dropped.
 *
 * Document CONTENT crosses as BYTES (`Uint8Array`), never as a `blob:` URL: a blob
 * URL is scoped to the origin that created it and is unreadable across origins, so
 * `config.document.url` cannot be an app-origin blob handed to a cross-origin host.
 * The app sends the decrypted bytes; the host builds its OWN object URL from them,
 * and streams the edited bytes back on save for the app to re-encrypt and store.
 *
 * `version` fails the protocol closed: a host speaking a newer protocol than the app
 * understands is dropped rather than half-interpreted.
 */
export const WORKSPACE_BRIDGE_VERSION = 1;

/** App → Host: what the app asks the host to do. */
export type AppToHostMessage =
  | {
      readonly type: "workspace.open";
      readonly version: typeof WORKSPACE_BRIDGE_VERSION;
      readonly padId: string;
      readonly kind: WorkspaceDocKind;
      readonly title: string;
      /**
       * The decrypted document bytes to seed the collaborative session, or `null`
       * for a NEW pad — CryptPad then generates the initial content AND a session
       * key, which it hands back via a `workspace.newKey`.
       */
      readonly content: Uint8Array | null;
      /**
       * The CryptPad session key for an existing pad, or `null` to have CryptPad
       * generate one (returned via `workspace.newKey`).
       */
      readonly key: string | null;
    }
  | {
      /**
       * The app's reconciled answer to a `workspace.newKey`: the CANONICAL session key the
       * editor must use. The host defers CryptPad's `onNewKey` callback until this arrives,
       * so two clients that cold-open the same keyless pad converge on one key (the first
       * sealed in the room) instead of splitting into two sessions.
       */
      readonly type: "workspace.useKey";
      readonly version: typeof WORKSPACE_BRIDGE_VERSION;
      readonly padId: string;
      readonly key: string;
    }
  | {
      readonly type: "workspace.theme";
      readonly version: typeof WORKSPACE_BRIDGE_VERSION;
      readonly resolved: "light" | "dark";
    };

/** Host → App: what the host relays back from CryptPad's Integration API. */
export type HostToAppMessage =
  | {
      /** The host loaded `cryptpad-api.js` and is listening — the handshake. */
      readonly type: "workspace.ready";
      readonly version: typeof WORKSPACE_BRIDGE_VERSION;
    }
  | {
      /**
       * CryptPad generated a session key for this pad (`onNewKey`). `old`/`new` are
       * its compare-and-swap fingerprints, present when concurrent creators race so
       * the app can resolve to one; `null` for a plain first creation.
       */
      readonly type: "workspace.newKey";
      readonly version: typeof WORKSPACE_BRIDGE_VERSION;
      readonly padId: string;
      readonly key: string;
      readonly old: string | null;
      readonly new: string | null;
    }
  | {
      /** `onSave`: the edited document bytes for the app to encrypt and store. */
      readonly type: "workspace.save";
      readonly version: typeof WORKSPACE_BRIDGE_VERSION;
      readonly padId: string;
      readonly content: Uint8Array;
    }
  | {
      /** The host or CryptPad failed; `padId` is null when no pad is open yet. */
      readonly type: "workspace.error";
      readonly version: typeof WORKSPACE_BRIDGE_VERSION;
      readonly padId: string | null;
      readonly message: string;
    };

const KINDS = new Set<WorkspaceDocKind>(["doc", "sheet", "slide", "form"]);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";
const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array;
const isNullOrStr = (v: unknown): v is string | null => v === null || typeof v === "string";

/** True only for a valid protocol envelope: an object stamped with our version. */
const isEnvelope = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  (value as { version?: unknown }).version === WORKSPACE_BRIDGE_VERSION;

/**
 * Validate an untrusted HOST→APP message off the postMessage channel. The app calls
 * this on every inbound event AFTER pinning `event.origin` and `event.source` — origin
 * pinning proves who sent it; this proves it is shaped like something we handle.
 */
export const parseHostMessage = (data: unknown): HostToAppMessage | null => {
  if (!isEnvelope(data)) return null;
  switch (data.type) {
    case "workspace.ready":
      return { type: "workspace.ready", version: WORKSPACE_BRIDGE_VERSION };
    case "workspace.newKey":
      if (!isNonEmpty(data.padId) || !isNonEmpty(data.key)) return null;
      if (!isNullOrStr(data.old) || !isNullOrStr(data.new)) return null;
      return {
        type: "workspace.newKey",
        version: WORKSPACE_BRIDGE_VERSION,
        padId: data.padId,
        key: data.key,
        old: data.old,
        new: data.new,
      };
    case "workspace.save":
      if (!isNonEmpty(data.padId) || !isBytes(data.content)) return null;
      return {
        type: "workspace.save",
        version: WORKSPACE_BRIDGE_VERSION,
        padId: data.padId,
        content: data.content,
      };
    case "workspace.error":
      if (!isStr(data.message) || !isNullOrStr(data.padId)) return null;
      return {
        type: "workspace.error",
        version: WORKSPACE_BRIDGE_VERSION,
        padId: data.padId,
        message: data.message,
      };
    default:
      return null;
  }
};

/**
 * Validate an untrusted APP→HOST message. The host page calls this after pinning the
 * app origin — the host runs `cryptpad-api.js`, so it too must refuse to act on a
 * message it cannot fully account for rather than feed junk into the editor.
 */
export const parseAppMessage = (data: unknown): AppToHostMessage | null => {
  if (!isEnvelope(data)) return null;
  switch (data.type) {
    case "workspace.open":
      if (!isNonEmpty(data.padId) || !isStr(data.title)) return null;
      if (!isStr(data.kind) || !KINDS.has(data.kind as WorkspaceDocKind)) return null;
      if (!(data.content === null || isBytes(data.content))) return null;
      if (!isNullOrStr(data.key)) return null;
      return {
        type: "workspace.open",
        version: WORKSPACE_BRIDGE_VERSION,
        padId: data.padId,
        kind: data.kind as WorkspaceDocKind,
        title: data.title,
        content: data.content,
        key: data.key,
      };
    case "workspace.useKey":
      if (!isNonEmpty(data.padId) || !isNonEmpty(data.key)) return null;
      return {
        type: "workspace.useKey",
        version: WORKSPACE_BRIDGE_VERSION,
        padId: data.padId,
        key: data.key,
      };
    case "workspace.theme":
      if (data.resolved !== "light" && data.resolved !== "dark") return null;
      return {
        type: "workspace.theme",
        version: WORKSPACE_BRIDGE_VERSION,
        resolved: data.resolved,
      };
    default:
      return null;
  }
};
