import type { AclRow, Capability, Document, Principal } from "./acl.js";
import { open, seal, type Sealed } from "./crypto.js";

/**
 * Postgres custody for documents, their session keys and their ACL.
 *
 * Takes a minimal query interface rather than a `pg.Pool` so the shape is
 * testable without a database, matching `jam-sync`'s fake-pool approach.
 */

export interface Queryable {
  query<R = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface DocumentRecord extends Document {
  readonly kind: string;
  readonly title: string;
  readonly lifecycle: string;
  readonly updatedAt: Date;
}

export interface StoreDeps {
  readonly db: Queryable;
  /** The at-rest key. Never leaves this process. */
  readonly key: Buffer;
}

const toPrincipal = (r: { kind: string; value: string; domain: string | null }): Principal => {
  switch (r.kind) {
    case "user":
      return { kind: "user", mxid: r.value };
    case "room":
      return { kind: "room", roomId: r.value };
    case "space":
      return { kind: "space", roomId: r.value };
    case "domain":
      return { kind: "domain", server: r.value };
    case "idp-group":
      return { kind: "idp-group", groupId: r.value };
    case "link":
      return r.domain === null
        ? { kind: "link", tokenHash: r.value }
        : { kind: "link", tokenHash: r.value, domain: r.domain };
    default:
      throw new Error(`unknown principal kind in store: ${r.kind}`);
  }
};

const fromPrincipal = (p: Principal): { kind: string; value: string; domain: string | null } => {
  switch (p.kind) {
    case "user":
      return { kind: "user", value: p.mxid, domain: null };
    case "room":
      return { kind: "room", value: p.roomId, domain: null };
    case "space":
      return { kind: "space", value: p.roomId, domain: null };
    case "domain":
      return { kind: "domain", value: p.server, domain: null };
    case "idp-group":
      return { kind: "idp-group", value: p.groupId, domain: null };
    case "link":
      return { kind: "link", value: p.tokenHash, domain: p.domain ?? null };
  }
};

export function createStore(deps: StoreDeps) {
  const { db, key } = deps;
  return {
    async createDocument(input: {
      docId: string;
      ownerMxid: string;
      kind: string;
      title: string;
      sessionKey: string;
    }): Promise<void> {
      const sealed = seal(key, Buffer.from(input.sessionKey, "utf8"));
      await db.query(
        `insert into documents (doc_id, owner_mxid, kind, title, session_key_ct, session_key_iv)
         values ($1, $2, $3, $4, $5, $6)`,
        [input.docId, input.ownerMxid, input.kind, input.title, sealed.ciphertext, sealed.iv],
      );
    },

    async getDocument(docId: string): Promise<DocumentRecord | null> {
      const { rows } = await db.query<{
        doc_id: string;
        owner_mxid: string;
        kind: string;
        title: string;
        lifecycle: string;
        updated_at: Date;
      }>(
        `select doc_id, owner_mxid, kind, title, lifecycle, updated_at
         from documents where doc_id = $1 and lifecycle <> 'deleted'`,
        [docId],
      );
      const r = rows[0];
      if (r === undefined) return null;
      return {
        docId: r.doc_id,
        ownerMxid: r.owner_mxid,
        kind: r.kind,
        title: r.title,
        lifecycle: r.lifecycle,
        updatedAt: r.updated_at,
      };
    },

    async getSessionKey(docId: string): Promise<string | null> {
      const { rows } = await db.query<{ session_key_ct: Buffer; session_key_iv: Buffer }>(
        `select session_key_ct, session_key_iv from documents where doc_id = $1`,
        [docId],
      );
      const r = rows[0];
      if (r === undefined || r.session_key_ct === null) return null;
      return open(key, { ciphertext: r.session_key_ct, iv: r.session_key_iv }).toString("utf8");
    },

    /**
     * Set the session key, optionally only if it still matches `expected`.
     *
     * The compare-and-swap is rev.3's requirement carried forward: when several
     * clients cold-open a document at once, CryptPad generates a key in each and
     * they must converge on ONE. `expected === null` means "only if unset".
     * Returns the key now in force, which is what every caller should adopt.
     */
    async casSessionKey(docId: string, next: string, expected: string | null): Promise<string> {
      const current = await this.getSessionKey(docId);
      const unset = current === null || current === "";
      if (expected === null ? unset : current === expected) {
        await this.rotateSessionKey(docId, next);
        return next;
      }
      // Someone else won the race; the loser adopts the winner's key.
      return current ?? next;
    },

    /** Rotating the session key is how a live editing session is cut off. */
    async rotateSessionKey(docId: string, sessionKey: string): Promise<void> {
      const sealed = seal(key, Buffer.from(sessionKey, "utf8"));
      await db.query(
        `update documents set session_key_ct = $2, session_key_iv = $3, updated_at = now()
         where doc_id = $1`,
        [docId, sealed.ciphertext, sealed.iv],
      );
    },

    async putContent(docId: string, content: Buffer): Promise<void> {
      const sealed: Sealed = seal(key, content);
      await db.query(
        `insert into document_blobs (doc_id, ciphertext, iv, updated_at)
         values ($1, $2, $3, now())
         on conflict (doc_id) do update
           set ciphertext = excluded.ciphertext, iv = excluded.iv, updated_at = now()`,
        [docId, sealed.ciphertext, sealed.iv],
      );
      await db.query(`update documents set updated_at = now() where doc_id = $1`, [docId]);
    },

    async getContent(docId: string): Promise<Buffer | null> {
      const { rows } = await db.query<{ ciphertext: Buffer; iv: Buffer }>(
        `select ciphertext, iv from document_blobs where doc_id = $1`,
        [docId],
      );
      const r = rows[0];
      return r === undefined ? null : open(key, { ciphertext: r.ciphertext, iv: r.iv });
    },

    async listAcl(docId: string): Promise<AclRow[]> {
      const { rows } = await db.query<{
        kind: string;
        value: string;
        domain: string | null;
        capability: Capability;
      }>(`select kind, value, domain, capability from acl where doc_id = $1`, [docId]);
      return rows.map((r) => ({ principal: toPrincipal(r), capability: r.capability }));
    },

    async grant(
      docId: string,
      principal: Principal,
      capability: Capability,
      actor: string,
    ): Promise<void> {
      const p = fromPrincipal(principal);
      await db.query(
        `insert into acl (doc_id, kind, value, domain, capability, granted_by)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (doc_id, kind, value) do update
           set capability = excluded.capability, domain = excluded.domain,
               granted_by = excluded.granted_by, granted_at = now()`,
        [docId, p.kind, p.value, p.domain, capability, actor],
      );
      await db.query(
        `insert into acl_audit (doc_id, action, kind, value, capability, actor)
         values ($1, 'grant', $2, $3, $4, $5)`,
        [docId, p.kind, p.value, capability, actor],
      );
    },

    async revoke(docId: string, principal: Principal, actor: string): Promise<void> {
      const p = fromPrincipal(principal);
      await db.query(`delete from acl where doc_id = $1 and kind = $2 and value = $3`, [
        docId,
        p.kind,
        p.value,
      ]);
      await db.query(
        `insert into acl_audit (doc_id, action, kind, value, capability, actor)
         values ($1, 'revoke', $2, $3, null, $4)`,
        [docId, p.kind, p.value, actor],
      );
    },

    /** Documents this caller owns. Shared-with-me is resolved through the ACL. */
    async listOwned(ownerMxid: string): Promise<DocumentRecord[]> {
      const { rows } = await db.query<{
        doc_id: string;
        owner_mxid: string;
        kind: string;
        title: string;
        lifecycle: string;
        updated_at: Date;
      }>(
        `select doc_id, owner_mxid, kind, title, lifecycle, updated_at
         from documents where owner_mxid = $1 and lifecycle <> 'deleted'
         order by updated_at desc`,
        [ownerMxid],
      );
      return rows.map((r) => ({
        docId: r.doc_id,
        ownerMxid: r.owner_mxid,
        kind: r.kind,
        title: r.title,
        lifecycle: r.lifecycle,
        updatedAt: r.updated_at,
      }));
    },

    /** Candidate documents for a caller: any doc with a row that could match. */
    async listCandidates(mxid: string, domain: string): Promise<DocumentRecord[]> {
      const { rows } = await db.query<{
        doc_id: string;
        owner_mxid: string;
        kind: string;
        title: string;
        lifecycle: string;
        updated_at: Date;
      }>(
        `select distinct d.doc_id, d.owner_mxid, d.kind, d.title, d.lifecycle, d.updated_at
         from documents d join acl a on a.doc_id = d.doc_id
         where d.lifecycle <> 'deleted'
           and ( (a.kind = 'user' and a.value = $1)
              or (a.kind = 'domain' and a.value = $2)
              or a.kind in ('room', 'space', 'idp-group') )
         order by d.updated_at desc`,
        [mxid, domain],
      );
      return rows.map((r) => ({
        docId: r.doc_id,
        ownerMxid: r.owner_mxid,
        kind: r.kind,
        title: r.title,
        lifecycle: r.lifecycle,
        updatedAt: r.updated_at,
      }));
    },

    async setLifecycle(docId: string, lifecycle: "active" | "archived" | "deleted"): Promise<void> {
      await db.query(`update documents set lifecycle = $2, updated_at = now() where doc_id = $1`, [
        docId,
        lifecycle,
      ]);
    },

    async rename(docId: string, title: string): Promise<void> {
      await db.query(`update documents set title = $2, updated_at = now() where doc_id = $1`, [
        docId,
        title,
      ]);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
