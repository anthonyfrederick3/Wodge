import type { AclRow, Capability, Principal } from "./acl.js";
import type { DocumentRecord, Store } from "./store.js";

/** In-memory Store for tests. Excluded from the build. */
export function createFakeStore(): Store & { readonly docs: Map<string, DocumentRecord> } {
  const docs = new Map<string, DocumentRecord>();
  const acl = new Map<string, AclRow[]>();
  const content = new Map<string, Buffer>();
  const keys = new Map<string, string>();
  const idOf = (p: Principal): string =>
    p.kind === "user"
      ? p.mxid
      : p.kind === "room" || p.kind === "space"
        ? p.roomId
        : p.kind === "domain"
          ? p.server
          : p.kind === "idp-group"
            ? p.groupId
            : p.tokenHash;

  const store: Store = {
    async createDocument(input) {
      docs.set(input.docId, {
        docId: input.docId,
        ownerMxid: input.ownerMxid,
        kind: input.kind,
        title: input.title,
        lifecycle: "active",
        updatedAt: new Date(),
      });
      keys.set(input.docId, input.sessionKey);
    },
    async getDocument(docId) {
      const d = docs.get(docId);
      return d === undefined || d.lifecycle === "deleted" ? null : d;
    },
    async getSessionKey(docId) {
      return keys.get(docId) ?? null;
    },
    async rotateSessionKey(docId, sessionKey) {
      keys.set(docId, sessionKey);
    },
    async casSessionKey(docId, next, expected) {
      const current = keys.get(docId) ?? null;
      const unset = current === null || current === "";
      if (expected === null ? unset : current === expected) {
        keys.set(docId, next);
        return next;
      }
      return current ?? next;
    },
    async putContent(docId, buf) {
      content.set(docId, buf);
    },
    async getContent(docId) {
      return content.get(docId) ?? null;
    },
    async listAcl(docId) {
      return acl.get(docId) ?? [];
    },
    async grant(docId, principal, capability) {
      const rows = (acl.get(docId) ?? []).filter(
        (r) => !(r.principal.kind === principal.kind && idOf(r.principal) === idOf(principal)),
      );
      rows.push({ principal, capability: capability as Capability });
      acl.set(docId, rows);
    },
    async revoke(docId, principal) {
      acl.set(
        docId,
        (acl.get(docId) ?? []).filter(
          (r) => !(r.principal.kind === principal.kind && idOf(r.principal) === idOf(principal)),
        ),
      );
    },
    async listOwned(owner) {
      return [...docs.values()].filter((d) => d.ownerMxid === owner && d.lifecycle !== "deleted");
    },
    async listCandidates() {
      return [...docs.values()].filter((d) => d.lifecycle !== "deleted");
    },
    async setLifecycle(docId, lifecycle) {
      const d = docs.get(docId);
      if (d !== undefined) docs.set(docId, { ...d, lifecycle });
    },
    async rename(docId, title) {
      const d = docs.get(docId);
      if (d !== undefined) docs.set(docId, { ...d, title });
    },
  };
  return Object.assign(store, { docs });
}
