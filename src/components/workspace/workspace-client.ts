import {
  WORKSPACE_BRIDGE_VERSION,
  type AppToHostMessage,
  type HostToAppMessage,
} from "@chat/contracts/workspace/bridge";
import type { WorkspaceDocKind } from "@chat/contracts/dtos/rooms";
import { blankDocumentFor } from "./blank-templates";

/**
 * The APP side of the workspace bridge, as a pure state machine — the counterpart
 * to the host's `createWorkspaceHost`.
 *
 *   ready   → send the document's bytes + session key so the host can open the editor
 *   newKey  → CryptPad generated a session key → adopt it, or converge on the one
 *             a concurrent client already registered
 *   save    → edited bytes → write them back through the gateway
 *   error   → surface it
 *
 * Much smaller than it used to be. Custody moved to `workspace-gateway`, so this no
 * longer encrypts, uploads, or seals anything into a Matrix event — it moves bytes
 * and a key between the editor and the data layer. Kept free of React/DOM/data-layer
 * types (only injected callbacks) so it stays unit-testable.
 */

export interface WorkspaceDocState {
  readonly docId: string;
  readonly kind: WorkspaceDocKind;
  readonly title: string;
  readonly sessionKey: string | null;
  readonly content: Uint8Array | null;
  /** What this caller may do. A viewer's edits are never written back. */
  readonly capability: "view" | "edit";
}

export interface WorkspaceClientDeps {
  /** Write edited bytes back (dataLayer.saveWorkspaceDoc, bound to this document). */
  saveContent: (bytes: Uint8Array) => Promise<void>;
  /**
   * Register CryptPad's generated key, returning the key now IN FORCE — which may
   * be another client's if it registered first (dataLayer.setWorkspaceSessionKey).
   */
  registerSessionKey: (key: string, previous: string | null) => Promise<string>;
  postToHost: (message: AppToHostMessage) => void;
  onError: (message: string) => void;
}

export interface WorkspaceClient {
  handle: (message: HostToAppMessage) => Promise<void>;
  readonly state: WorkspaceDocState;
}

const openEnvelope = { type: "workspace.open", version: WORKSPACE_BRIDGE_VERSION } as const;

export function createWorkspaceClient(
  initial: WorkspaceDocState,
  deps: WorkspaceClientDeps,
): WorkspaceClient {
  let state = initial;

  const handle = async (message: HostToAppMessage): Promise<void> => {
    try {
      switch (message.type) {
        case "workspace.ready": {
          // A null/empty key means "new document" — the host omits `document.key` so
          // CryptPad generates one and hands it back via newKey.
          const key = state.sessionKey === "" ? null : state.sessionKey;
          // A brand-new OnlyOffice-backed document needs a VALID empty file, not
          // zero bytes: the Integration API requires document.url, and an empty
          // .docx is not a document, so the editor would hang forever. Seeded only
          // when there is genuinely no content — an existing document always wins.
          const content =
            state.content !== null && state.content.byteLength > 0
              ? state.content
              : blankDocumentFor(state.kind);
          deps.postToHost({
            ...openEnvelope,
            padId: state.docId,
            kind: state.kind,
            title: state.title,
            content,
            key,
          });
          break;
        }
        case "workspace.newKey": {
          // The host is holding CryptPad's onNewKey callback for our reply, so we
          // MUST always release it. A failed registration degrades — surface the
          // error and fall back to CryptPad's proposed key — rather than hanging the
          // editor forever. The reply is sent OUTSIDE the try so it happens either way.
          let canonical = message.key;
          try {
            // The gateway compares-and-swaps: if another client cold-opened at the
            // same time and registered first, it returns THEIR key and we adopt it,
            // so both editors converge on one session rather than forking.
            // CryptPad's own `old` is the compare-and-swap hint (normalised to
            // null when it sends undefined). Prefer it over local state: it is
            // what the editor believed was in force when it generated the key.
            canonical = await deps.registerSessionKey(message.key, message.old);
            state = { ...state, sessionKey: canonical };
          } catch (err) {
            deps.onError(err instanceof Error ? err.message : String(err));
            state = { ...state, sessionKey: message.key };
          }
          deps.postToHost({
            type: "workspace.useKey",
            version: WORKSPACE_BRIDGE_VERSION,
            padId: state.docId,
            key: canonical,
          });
          break;
        }
        case "workspace.save": {
          // A viewer's editor should never have produced a save, but the bridge is a
          // trust boundary: refuse locally too rather than relying on the gateway's
          // 403 to be the only guard.
          if (state.capability !== "edit") {
            deps.onError("You don't have permission to edit this document");
            break;
          }
          await deps.saveContent(message.content);
          state = { ...state, content: message.content };
          break;
        }
        case "workspace.error": {
          deps.onError(message.message);
          break;
        }
      }
    } catch (err) {
      deps.onError(err instanceof Error ? err.message : String(err));
    }
  };

  return {
    handle,
    get state() {
      return state;
    },
  };
}
