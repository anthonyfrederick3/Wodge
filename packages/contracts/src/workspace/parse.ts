import type { WorkspaceCapability, WorkspaceDocKind, WorkspacePrincipalDTO } from "../dtos/rooms";

/**
 * Validation for workspace values that cross a trust boundary.
 *
 * The document itself no longer rides a Matrix event — `workspace-gateway` holds
 * it — so what remains here is what the CLIENT must not get wrong before sending
 * it on: the four CryptPad applications, the two capabilities, and the shape of a
 * sharing principal.
 */

export const WORKSPACE_DOC_KINDS: readonly WorkspaceDocKind[] = ["doc", "sheet", "slide", "form"];

export function isWorkspaceDocKind(value: unknown): value is WorkspaceDocKind {
  return typeof value === "string" && (WORKSPACE_DOC_KINDS as readonly string[]).includes(value);
}

export function isWorkspaceCapability(value: unknown): value is WorkspaceCapability {
  return value === "view" || value === "edit";
}

/**
 * Parse a sharing principal, or `null` if it is not one.
 *
 * The gateway re-validates every one of these — this is not the security boundary
 * and must not be mistaken for it. It exists so the UI refuses an unusable
 * principal before a round trip, with the SAME rules, so the two cannot disagree
 * about what is shareable.
 */
export function parseWorkspacePrincipal(raw: unknown): WorkspacePrincipalDTO | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as { kind?: unknown; value?: unknown; domain?: unknown };
  const value = typeof p.value === "string" ? p.value : "";
  switch (p.kind) {
    case "user":
      return value.startsWith("@") && value.includes(":") ? { kind: "user", value } : null;
    case "room":
    case "space":
      return value.startsWith("!") ? { kind: p.kind, value } : null;
    case "domain":
      return /^[a-z0-9.-]+(:\d+)?$/i.test(value) ? { kind: "domain", value } : null;
    case "idp-group":
      // A stable group id only. Group NAMES and PATHS are mutable, and an
      // identifier used in authorization has to be immutable — a renamed group
      // would otherwise silently re-point an existing grant.
      return /^[0-9a-f-]{36}$/i.test(value) ? { kind: "idp-group", value } : null;
    case "link": {
      if (value === "") return null;
      const domain = typeof p.domain === "string" && p.domain !== "" ? p.domain : undefined;
      return domain === undefined ? { kind: "link", value } : { kind: "link", value, domain };
    }
    default:
      return null;
  }
}
