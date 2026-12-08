import { useState } from "react";
import type { WorkspaceDocDTO, WorkspaceDocKind } from "@chat/contracts/dtos/rooms";
import { useDataLayer } from "../../data/data-layer-context";
import { useWorkspaceDocs } from "../../hooks/rooms/useWorkspaceDocs";
import { Button } from "../primitives/Button";
import { DocumentIcon, PlusIcon } from "../primitives/icons";
import { WorkspaceSurface } from "./WorkspaceSurface";
import { ShareDialog } from "./ShareDialog";
import type { WorkspaceDocContentDTO } from "@chat/contracts/dtos/rooms";

/**
 * The Workspace hub — every document this account can reach, in one place.
 *
 * This is the surface the add-on registry reserved and the earlier design gave up:
 * because documents are user-owned rather than room artifacts, there is a single
 * corpus to show. Rooms become one way a document is shared, not the container it
 * lives in, so "my documents" and "shared with me" are the same list.
 */
export function WorkspaceHub({
  workspaceOrigin,
  serviceUserId,
}: {
  workspaceOrigin: string;
  serviceUserId?: string | undefined;
}) {
  const dataLayer = useDataLayer();
  const docs = useWorkspaceDocs();
  const [open, setOpen] = useState<WorkspaceDocContentDTO | null>(null);
  const [sharing, setSharing] = useState<WorkspaceDocDTO | null>(null);
  const [error, setError] = useState<string | null>(null);

  const openDoc = async (docId: string): Promise<void> => {
    try {
      // Authorised fresh at the gateway, so the capability the editor renders is
      // this caller's, resolved now — not whatever the listing implied.
      setOpen(await dataLayer.openWorkspaceDoc(docId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const create = async (kind: WorkspaceDocKind): Promise<void> => {
    try {
      const created = await dataLayer.createWorkspaceDoc(kind, "Untitled document", "");
      await openDoc(created.docId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (open !== null) {
    return (
      <WorkspaceSurface
        key={open.docId}
        doc={open}
        workspaceOrigin={workspaceOrigin}
        onClose={() => {
          setOpen(null);
        }}
      />
    );
  }

  const mine = docs.data?.filter((d) => d.lifecycle === "active") ?? [];

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
        <h2 className="text-sm font-semibold">Documents</h2>
        <Button
          size="sm"
          onClick={() => {
            void create("doc");
          }}
        >
          <PlusIcon /> New document
        </Button>
      </div>

      {error !== null && (
        <div role="alert" className="shrink-0 px-3 py-2 text-sm text-danger">
          {error}
        </div>
      )}

      {docs.isLoading ? (
        <p className="px-3 py-4 text-sm text-fg-muted">Loading…</p>
      ) : docs.isError ? (
        // NOT the empty state. "No documents yet" is a claim about this account's
        // corpus, and a listing that never landed cannot support it — the same
        // failure-is-not-a-denial rule the gateway keeps, at the surface a user
        // reads. Telling someone their documents are gone when the gateway is
        // merely unreachable is the worse of the two wrong answers.
        <p role="alert" className="px-3 py-4 text-sm text-danger">
          {docs.error instanceof Error
            ? docs.error.message
            : "Couldn’t load your documents — try again"}
        </p>
      ) : mine.length === 0 ? (
        <p className="px-3 py-4 text-sm text-fg-muted">
          No documents yet. Everything you create or that’s shared with you appears here.
        </p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {mine.map((doc) => (
            <li
              key={doc.docId}
              className="flex items-center gap-2 border-b border-border px-3 py-2"
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() => {
                  void openDoc(doc.docId);
                }}
              >
                <DocumentIcon aria-hidden className="shrink-0 text-fg-muted" />
                <span className="truncate text-sm">{doc.title || "Untitled document"}</span>
              </button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSharing(doc);
                }}
              >
                Share
              </Button>
            </li>
          ))}
        </ul>
      )}

      {sharing !== null && (
        <ShareDialog
          doc={sharing}
          serviceUserId={serviceUserId}
          onClose={() => {
            setSharing(null);
          }}
        />
      )}
    </div>
  );
}
