import { useEffect, useState } from "react";
import type {
  WorkspaceAclEntryDTO,
  WorkspaceCapability,
  WorkspaceDocDTO,
  WorkspacePrincipalDTO,
} from "@chat/contracts/dtos/rooms";
import { parseWorkspacePrincipal } from "@chat/contracts/workspace/parse";
import { useDataLayer } from "../../data/data-layer-context";
import { ensureDocumentsService } from "../../lib/room-service";
import { Button } from "../primitives/Button";

/**
 * Who a document is shared with, and how to change it.
 *
 * Five audiences, because that is what the model supports: a person, a room or
 * space, a whole server, an IdP group, and a link. The gateway re-validates every
 * one of these — `parseWorkspacePrincipal` here only stops an unusable value before
 * a round trip, using the SAME rules so the two cannot disagree.
 */
export function ShareDialog({
  doc,
  serviceUserId,
  onClose,
}: {
  doc: WorkspaceDocDTO;
  serviceUserId?: string | undefined;
  onClose: () => void;
}) {
  const dataLayer = useDataLayer();
  const [acl, setAcl] = useState<WorkspaceAclEntryDTO[] | null>(null);
  const [kind, setKind] = useState<WorkspacePrincipalDTO["kind"]>("user");
  const [value, setValue] = useState("");
  const [capability, setCapability] = useState<WorkspaceCapability>("view");
  const [error, setError] = useState<string | null>(null);
  /** Shown exactly once: only the hash is stored, so it cannot be recovered later. */
  const [shareToken, setShareToken] = useState<string | null>(null);

  const reload = async (): Promise<void> => {
    try {
      setAcl(await dataLayer.listWorkspaceAcl(doc.docId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.docId]);

  const grant = async (): Promise<void> => {
    setError(null);
    const principal =
      kind === "link"
        ? // The gateway mints the token and stores only its hash; the value we send
          // is ignored on a grant, and the token comes back in the response, once.
          ({ kind: "link", value: "" } as WorkspacePrincipalDTO)
        : parseWorkspacePrincipal({ kind, value: value.trim() });
    if (principal === null) {
      setError(
        kind === "idp-group"
          ? "A group must be identified by its id, not its name"
          : "That doesn’t look like a valid " + kind,
      );
      return;
    }
    try {
      if (principal.kind === "room" || principal.kind === "space") {
        await ensureDocumentsService(dataLayer, principal.value, serviceUserId);
      }
      const result = await dataLayer.grantWorkspaceAccess(doc.docId, principal, capability);
      if (result.shareToken !== undefined) setShareToken(result.shareToken);
      setValue("");
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const revoke = async (principal: WorkspacePrincipalDTO): Promise<void> => {
    try {
      await dataLayer.revokeWorkspaceAccess(doc.docId, principal);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      role="dialog"
      aria-label={`Share ${doc.title}`}
      className="absolute inset-x-0 bottom-0 z-10 max-h-[70%] overflow-y-auto border-t border-border bg-surface p-3 shadow-lg"
    >
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold">Share “{doc.title || "Untitled document"}”</h3>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>

      {error !== null && (
        <p role="alert" className="mb-2 text-sm text-danger">
          {error}
        </p>
      )}

      {shareToken !== null && (
        <div className="mb-2 rounded border border-border p-2">
          <p className="text-xs text-fg-muted">
            Anyone signed in with this link can open it. It’s shown once — only a hash is stored, so
            it can’t be recovered later.
          </p>
          <code className="mt-1 block break-all text-xs">{shareToken}</code>
        </div>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <select
          aria-label="Share with"
          className="rounded border border-border bg-transparent px-2 py-1 text-sm"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value as WorkspacePrincipalDTO["kind"]);
          }}
        >
          <option value="user">A person</option>
          <option value="room">A room</option>
          <option value="space">A space</option>
          <option value="domain">Everyone on a server</option>
          <option value="idp-group">A group</option>
          <option value="link">Anyone with the link</option>
        </select>
        {kind !== "link" && (
          <input
            aria-label="Who to share with"
            className="min-w-0 flex-1 rounded border border-border bg-transparent px-2 py-1 text-sm"
            placeholder={
              kind === "user"
                ? "@person:agency.gov"
                : kind === "domain"
                  ? "agency.gov"
                  : kind === "idp-group"
                    ? "group id"
                    : "!room:agency.gov"
            }
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
            }}
          />
        )}
        <select
          aria-label="Access level"
          className="rounded border border-border bg-transparent px-2 py-1 text-sm"
          value={capability}
          onChange={(e) => {
            setCapability(e.target.value as WorkspaceCapability);
          }}
        >
          <option value="view">Can view</option>
          <option value="edit">Can edit</option>
        </select>
        <Button
          size="sm"
          onClick={() => {
            void grant();
          }}
        >
          Share
        </Button>
      </div>

      <ul>
        {(acl ?? []).map((row) => (
          <li
            key={`${row.principal.kind}:${row.principal.value}`}
            className="flex items-center justify-between border-t border-border py-1.5 text-sm"
          >
            <span className="min-w-0 truncate">
              {row.principal.kind === "link" ? "Anyone with the link" : row.principal.value}
              <span className="ml-2 text-xs text-fg-muted">
                {row.capability === "edit" ? "can edit" : "can view"}
              </span>
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                void revoke(row.principal);
              }}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      {acl !== null && acl.length === 0 && (
        <p className="py-2 text-sm text-fg-muted">Not shared with anyone yet.</p>
      )}
    </div>
  );
}
