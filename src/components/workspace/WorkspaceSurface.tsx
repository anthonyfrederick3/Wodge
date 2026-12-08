import { useEffect, useMemo, useRef, useState } from "react";
import { parseHostMessage, type AppToHostMessage } from "@chat/contracts/workspace/bridge";
import type { WorkspaceDocContentDTO } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";
import { Button } from "../primitives/Button";
import { ArrowLeftIcon } from "../primitives/icons";
import { createWorkspaceClient, type WorkspaceClient } from "./workspace-client";

interface WorkspaceSurfaceProps {
  /** The opened document: bytes, session key, and THIS caller's capability. */
  doc: WorkspaceDocContentDTO;
  /** The CryptPad origin, from `useAddon("workspace").wiring.origin`. */
  workspaceOrigin: string;
  onClose: () => void;
}

/**
 * Mounts a workspace (CryptPad) pad's editor. It frames the app-owned workspace-host page,
 * which runs `cryptpad-api.js` and speaks the validated bridge protocol; this component is
 * the APP side — it pins the host origin + frame on every message and drives a
 * `createWorkspaceClient` state machine that maps the host's `ready`/`newKey`/`save` back to
 * the E2EE data layer (open the pad's decrypted bytes + key; seal a generated key; store an
 * edited document and update `docRef`).
 *
 * The host is served BY the app at `/workspace-host.html` in this build (same origin), so
 * `cryptpad-api.js` shares the app origin — the spike's documented prototype tradeoff.
 * Production serves the host from its own origin; the postMessage bridge is identical either
 * way, and the origin this component pins is derived from the host URL, not hard-coded.
 */
export function WorkspaceSurface({ doc, workspaceOrigin, onClose }: WorkspaceSurfaceProps) {
  const dataLayer = useDataLayer();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const clientRef = useRef<WorkspaceClient | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  // Inline title rename. The app owns the pad's title (CryptPad is handed it at open); this
  // writes the new title straight to the pad event, which the room's pad list picks up.
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");

  // Focus + select the title when the rename input opens (autoFocus is barred by a11y lint).
  useEffect(() => {
    if (renaming) titleInputRef.current?.select();
  }, [renaming]);

  const commitRename = async (): Promise<void> => {
    const next = draftTitle.trim();
    setRenaming(false);
    if (next === "" || next === doc.title) return;
    try {
      await dataLayer.renameWorkspaceDoc(doc.docId, next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Same-origin host in this build; the origin we PIN inbound messages to and post to.
  const hostOrigin = window.location.origin;
  const hostSrc = useMemo(
    () =>
      `/workspace-host.html?appOrigin=${encodeURIComponent(hostOrigin)}&cryptPadOrigin=${encodeURIComponent(workspaceOrigin)}`,
    [hostOrigin, workspaceOrigin],
  );

  // Build (or rebuild) the bridge client for the current pad. Its data-layer callbacks are
  // bound to this room; `postToHost` targets the iframe with the EXACT host origin.
  useEffect(() => {
    setError(null);
    clientRef.current = createWorkspaceClient(
      {
        docId: doc.docId,
        kind: doc.kind,
        title: doc.title,
        sessionKey: doc.sessionKey,
        content: doc.content,
        capability: doc.capability,
      },
      {
        saveContent: (bytes) => dataLayer.saveWorkspaceDoc(doc.docId, bytes),
        registerSessionKey: (key, previous) =>
          dataLayer.setWorkspaceSessionKey(doc.docId, key, previous),
        postToHost: (message: AppToHostMessage) => {
          iframeRef.current?.contentWindow?.postMessage(message, hostOrigin);
        },
        onError: setError,
      },
    );
  }, [dataLayer, doc, hostOrigin]);

  // Inbound: accept messages ONLY from our host iframe on the pinned origin, and only what
  // the bridge parser validates. Installed once; reads the latest client via the ref.
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== hostOrigin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const message = parseHostMessage(event.data);
      if (message === null) return;
      void clientRef.current?.handle(message);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [hostOrigin]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          onClick={onClose}
          aria-label="Back to activities"
          title="Back"
        >
          <ArrowLeftIcon />
        </Button>
        {doc.capability === "view" && (
          <span
            className="shrink-0 rounded bg-bg-subtle px-1.5 py-0.5 text-xs text-fg-muted"
            title="You have view access to this document"
          >
            View only
          </span>
        )}
        {renaming ? (
          <input
            ref={titleInputRef}
            aria-label="Document title"
            className="min-w-0 flex-1 rounded border border-border bg-transparent px-1.5 py-0.5 text-sm font-medium text-fg outline-none focus:border-fg-muted"
            value={draftTitle}
            onChange={(event) => {
              setDraftTitle(event.target.value);
            }}
            onBlur={() => {
              void commitRename();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") void commitRename();
              else if (event.key === "Escape") setRenaming(false);
            }}
          />
        ) : doc.capability === "view" ? (
          <span className="min-w-0 flex-1 truncate text-left text-sm font-medium text-fg">
            {doc.title || "Untitled document"}
          </span>
        ) : (
          <button
            type="button"
            title="Rename document"
            className="min-w-0 flex-1 truncate text-left text-sm font-medium text-fg hover:underline"
            onClick={() => {
              setDraftTitle(doc.title);
              setRenaming(true);
            }}
          >
            {doc.title || "Untitled document"}
          </button>
        )}
      </div>
      {error !== null && (
        <div
          role="alert"
          className="shrink-0 border-b border-border px-3 py-1.5 text-sm text-danger"
        >
          {error}
        </div>
      )}
      {/* `h-full` as well as `flex-1`: the host page's own layout sizes the editor
          from its viewport, and a flex-basis alone left it a short strip in the
          top-left of the pane instead of filling it. */}
      <iframe
        ref={iframeRef}
        title={doc.title || "Workspace"}
        src={hostSrc}
        className="h-full min-h-0 w-full flex-1 border-0"
      />
    </div>
  );
}
