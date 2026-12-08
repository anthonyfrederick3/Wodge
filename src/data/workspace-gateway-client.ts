import type {
  WorkspaceAclEntryDTO,
  WorkspaceCapability,
  WorkspaceDocContentDTO,
  WorkspaceDocDTO,
  WorkspaceDocKind,
  WorkspaceGrantResultDTO,
  WorkspacePrincipalDTO,
} from "@chat/contracts/dtos/rooms";
import { DataLayerError } from "./errors";

/**
 * HTTP client for `workspace-gateway`.
 *
 * The browser holds a short-lived ticket, never a gateway credential: the Matrix
 * access token is presented ONCE to mint (ADR-1) and the ticket is re-minted before
 * it lapses. The token itself never leaves the data layer.
 *
 * A 503 from the gateway means authorization could not be DETERMINED — an
 * unreachable homeserver, identity-link or IdP. It is mapped to a recoverable
 * error, never to `Forbidden`: a failure is not a denial, and a caller can retry a
 * failure but cannot retry a refusal.
 */

const TICKET_REFRESH_MARGIN_MS = 60_000;

export interface GatewayClientDeps {
  readonly origin: string;
  /** Supplies the CURRENT Matrix access token, or null when signed out. */
  readonly accessToken: () => string | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

interface Ticket {
  readonly token: string;
  readonly expiresAt: number;
}

const decodeBase64 = (b64: string): Uint8Array => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
};

const encodeBase64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

export function createWorkspaceGatewayClient(deps: GatewayClientDeps) {
  const doFetch = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  let ticket: Ticket | null = null;

  const mint = async (): Promise<Ticket> => {
    const token = deps.accessToken();
    if (token === null) throw DataLayerError.of("NotAuthenticated", "Not signed in");
    const res = await doFetch(`${deps.origin}/workspace/_gateway/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 401) throw DataLayerError.of("NotAuthenticated", "Session rejected");
    if (!res.ok) {
      throw DataLayerError.of("NetworkError", "The workspace is unavailable — try again", {
        recoverable: true,
      });
    }
    const body = (await res.json()) as { ticket: string; expiresAt: number };
    return { token: body.ticket, expiresAt: body.expiresAt };
  };

  const current = async (): Promise<string> => {
    if (ticket === null || ticket.expiresAt - TICKET_REFRESH_MARGIN_MS <= now()) {
      ticket = await mint();
    }
    return ticket.token;
  };

  const call = async (
    path: string,
    init: RequestInit & { shareToken?: string | undefined } = {},
  ): Promise<unknown> => {
    const { shareToken, ...rest } = init;
    const headers: Record<string, string> = {
      authorization: `Bearer ${await current()}`,
      ...((rest.headers as Record<string, string> | undefined) ?? {}),
    };
    // The share token rides a HEADER, never a path or query string, so it cannot
    // reach an access log or a Referer.
    if (shareToken !== undefined) headers["x-workspace-share-token"] = shareToken;

    let res: Response;
    try {
      res = await doFetch(`${deps.origin}${path}`, { ...rest, headers });
    } catch {
      throw DataLayerError.of("NetworkError", "The workspace is unavailable — try again", {
        recoverable: true,
      });
    }
    if (res.status === 401) {
      // The ticket lapsed mid-flight; drop it so the next call re-mints.
      ticket = null;
      throw DataLayerError.of("NotAuthenticated", "Session expired");
    }
    if (res.status === 403) {
      throw DataLayerError.of("Forbidden", "You don't have access to this document");
    }
    if (res.status === 404) throw DataLayerError.of("NotFound", "Document not found");
    if (res.status === 503) {
      // NOT Forbidden. The gateway could not determine authorization, which is a
      // failure the caller may retry — not a decision that access is refused.
      throw DataLayerError.of("NetworkError", "Couldn’t check access just now — try again", {
        recoverable: true,
      });
    }
    if (!res.ok)
      throw DataLayerError.of("ServerError", `Workspace request failed (${String(res.status)})`);
    return res.status === 204 ? null : await res.json();
  };

  return {
    async listDocs(roomId?: string): Promise<WorkspaceDocDTO[]> {
      // The room filter is applied by the GATEWAY, not here: only an owner may read
      // an ACL, so a client cannot tell which documents a room holds for anyone else.
      const query = roomId === undefined ? "" : `?room=${encodeURIComponent(roomId)}`;
      const body = (await call(`/workspace/docs${query}`)) as { documents: WorkspaceDocDTO[] };
      return body.documents;
    },

    async createDoc(
      kind: WorkspaceDocKind,
      title: string,
      sessionKey: string,
    ): Promise<WorkspaceDocDTO> {
      const body = (await call("/workspace/docs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, title, sessionKey }),
      })) as { docId: string };
      return {
        docId: body.docId,
        kind,
        title,
        lifecycle: "active",
        owner: "",
        updatedAt: now(),
      };
    },

    async openDoc(docId: string, shareToken?: string): Promise<WorkspaceDocContentDTO> {
      const body = (await call(`/workspace/docs/${encodeURIComponent(docId)}`, {
        shareToken,
      })) as {
        docId: string;
        title: string;
        kind: WorkspaceDocKind;
        capability: WorkspaceCapability;
        sessionKey: string | null;
        content: string | null;
      };
      return {
        docId: body.docId,
        title: body.title,
        kind: body.kind,
        capability: body.capability,
        sessionKey: body.sessionKey,
        content: body.content === null ? null : decodeBase64(body.content),
      };
    },

    async saveDoc(docId: string, content: Uint8Array, shareToken?: string): Promise<void> {
      await call(`/workspace/docs/${encodeURIComponent(docId)}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: encodeBase64(content) === "" ? new Uint8Array() : (content as BodyInit),
        shareToken,
      });
    },

    async setSessionKey(docId: string, key: string, previous: string | null): Promise<string> {
      const body = (await call(`/workspace/docs/${encodeURIComponent(docId)}/session-key`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, expected: previous }),
      })) as { sessionKey: string };
      return body.sessionKey;
    },

    async update(
      docId: string,
      patch: { title?: string; lifecycle?: "active" | "archived" },
    ): Promise<void> {
      await call(`/workspace/docs/${encodeURIComponent(docId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
    },

    async listAcl(docId: string): Promise<WorkspaceAclEntryDTO[]> {
      const body = (await call(`/workspace/docs/${encodeURIComponent(docId)}/acl`)) as {
        acl: WorkspaceAclEntryDTO[];
      };
      return body.acl;
    },

    async grant(
      docId: string,
      principal: WorkspacePrincipalDTO,
      capability: WorkspaceCapability,
    ): Promise<WorkspaceGrantResultDTO> {
      return (await call(`/workspace/docs/${encodeURIComponent(docId)}/acl`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principal, capability }),
      })) as WorkspaceGrantResultDTO;
    },

    async revoke(docId: string, principal: WorkspacePrincipalDTO): Promise<void> {
      await call(`/workspace/docs/${encodeURIComponent(docId)}/acl`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principal }),
      });
    },
  };
}

export type WorkspaceGatewayClient = ReturnType<typeof createWorkspaceGatewayClient>;
