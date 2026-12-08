import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { at } from "../../test-utils/at";

/**
 * Harness for the workspace-document contract.
 *
 * A document is a USER-OWNED object in gateway custody, so unlike the earlier
 * pad design there is no room to seed and no encryption flag: the contract's
 * subject is what a layer does about ownership, capability and revocation.
 *
 * `asUser` switches the acting account, because most of what matters here is the
 * difference between what an owner sees and what everybody else does.
 */
export interface WorkspaceHarness {
  readonly layer: MatrixDataLayer;
  /** Switch the signed-in account; the layer keeps its documents. */
  asUser(userId: string): void;
  /** Give `userId` the IdP groups an `idp-group` row would match. */
  setGroups(userId: string, groups: string[]): void;
}

const OWNER = "@owner:example.org";
const OTHER = "@other:example.org";
const GROUP = "7ec7ea8d-2a81-496a-b551-01f6365057d6";

export function describeWorkspaceContract(name: string, make: () => WorkspaceHarness): void {
  describe(`${name} — workspace documents`, () => {
    const create = async (h: WorkspaceHarness, title = "Plan") =>
      h.layer.createWorkspaceDoc("doc", title, "session-key-1");

    it("creates a document owned by the signed-in account", async () => {
      const h = make();
      h.asUser(OWNER);
      const doc = await create(h);
      expect(doc.owner).toBe(OWNER);
      expect(doc.kind).toBe("doc");
      expect(doc.lifecycle).toBe("active");
    });

    it("gives the owner edit and the session key, with no ACL row", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      const opened = await h.layer.openWorkspaceDoc(docId);
      expect(opened.capability).toBe("edit");
      expect(opened.sessionKey).toBe("session-key-1");
      expect(opened.content).toBeNull();
    });

    it("refuses a stranger with no matching row", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      h.asUser(OTHER);
      await expect(h.layer.openWorkspaceDoc(docId)).rejects.toMatchObject({ code: "Forbidden" });
    });

    it("lists a document to its owner and hides it from everyone else", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      expect((await h.layer.listWorkspaceDocs()).map((d) => d.docId)).toContain(docId);
      h.asUser(OTHER);
      expect((await h.layer.listWorkspaceDocs()).map((d) => d.docId)).not.toContain(docId);
    });

    it("grants view: the grantee can open but NOT save", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      await h.layer.grantWorkspaceAccess(docId, { kind: "user", value: OTHER }, "view");
      h.asUser(OTHER);
      expect((await h.layer.openWorkspaceDoc(docId)).capability).toBe("view");
      await expect(
        h.layer.saveWorkspaceDoc(docId, new Uint8Array([1, 2, 3])),
      ).rejects.toMatchObject({ code: "Forbidden" });
    });

    it("grants edit: the grantee can save, and the owner reads it back", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      await h.layer.grantWorkspaceAccess(docId, { kind: "user", value: OTHER }, "edit");
      h.asUser(OTHER);
      await h.layer.saveWorkspaceDoc(docId, new Uint8Array([7, 8, 9]));
      h.asUser(OWNER);
      expect(Array.from((await h.layer.openWorkspaceDoc(docId)).content ?? [])).toEqual([7, 8, 9]);
    });

    // Freshness on release alone would let a revoked client keep saving from an
    // editor it already has open.
    it("revocation stops the NEXT write, not just the next open", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      await h.layer.grantWorkspaceAccess(docId, { kind: "user", value: OTHER }, "edit");
      h.asUser(OTHER);
      await h.layer.saveWorkspaceDoc(docId, new Uint8Array([1]));
      h.asUser(OWNER);
      await h.layer.revokeWorkspaceAccess(docId, { kind: "user", value: OTHER });
      h.asUser(OTHER);
      await expect(h.layer.saveWorkspaceDoc(docId, new Uint8Array([2]))).rejects.toMatchObject({
        code: "Forbidden",
      });
      await expect(h.layer.openWorkspaceDoc(docId)).rejects.toMatchObject({ code: "Forbidden" });
    });

    it("grants a whole server by domain", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      await h.layer.grantWorkspaceAccess(docId, { kind: "domain", value: "example.org" }, "view");
      h.asUser(OTHER);
      expect((await h.layer.openWorkspaceDoc(docId)).capability).toBe("view");
    });

    it("grants an IdP group, and refuses a non-member", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      await h.layer.grantWorkspaceAccess(docId, { kind: "idp-group", value: GROUP }, "edit");
      h.setGroups(OTHER, [GROUP]);
      h.asUser(OTHER);
      expect((await h.layer.openWorkspaceDoc(docId)).capability).toBe("edit");
      h.setGroups(OTHER, []);
      await expect(h.layer.openWorkspaceDoc(docId)).rejects.toMatchObject({ code: "Forbidden" });
    });

    // Group NAMES are mutable; an identifier used in authorization must not be.
    it("refuses an idp-group named rather than identified", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      await expect(
        h.layer.grantWorkspaceAccess(docId, { kind: "idp-group", value: "engineering" }, "view"),
      ).rejects.toMatchObject({ code: "InvalidInput" });
    });

    it("is owner-only for sharing — an edit grant does not let a grantee re-share", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      await h.layer.grantWorkspaceAccess(docId, { kind: "user", value: OTHER }, "edit");
      h.asUser(OTHER);
      await expect(
        h.layer.grantWorkspaceAccess(docId, { kind: "user", value: "@third:example.org" }, "view"),
      ).rejects.toMatchObject({ code: "Forbidden" });
      await expect(h.layer.listWorkspaceAcl(docId)).rejects.toMatchObject({ code: "Forbidden" });
    });

    it("reports NotFound for an unknown document", async () => {
      const h = make();
      h.asUser(OWNER);
      await expect(h.layer.openWorkspaceDoc("no-such-doc")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    // The fake is the oracle every UI test is written against. If it is more
    // permissive than the gateway, those tests pass on behaviour that does not exist.
    describe("fidelity to the gateway", () => {
      it("stores a link as a HASH and returns the token exactly once", async () => {
        const h = make();
        h.asUser(OWNER);
        const { docId } = await create(h);
        const result = await h.layer.grantWorkspaceAccess(
          docId,
          { kind: "link", value: "" },
          "view",
        );
        const token = result.shareToken;
        expect(typeof token).toBe("string");
        const acl = await h.layer.listWorkspaceAcl(docId);
        // Never the raw token — a store read must not hand out a working link.
        expect(acl[0]?.principal.value).not.toBe(token);
      });

      it("admits a caller holding the token and refuses one without it", async () => {
        const h = make();
        h.asUser(OWNER);
        const { docId } = await create(h);
        const { shareToken } = await h.layer.grantWorkspaceAccess(
          docId,
          { kind: "link", value: "" },
          "view",
        );
        h.asUser(OTHER);
        await expect(h.layer.openWorkspaceDoc(docId)).rejects.toMatchObject({ code: "Forbidden" });
        expect((await h.layer.openWorkspaceDoc(docId, shareToken)).capability).toBe("view");
      });

      it("revoking a link by its stored hash actually revokes it", async () => {
        const h = make();
        h.asUser(OWNER);
        const { docId } = await create(h);
        const { shareToken } = await h.layer.grantWorkspaceAccess(
          docId,
          { kind: "link", value: "" },
          "view",
        );
        const acl = await h.layer.listWorkspaceAcl(docId);
        const row = at(acl, 0);
        await h.layer.revokeWorkspaceAccess(docId, row.principal);
        h.asUser(OTHER);
        await expect(h.layer.openWorkspaceDoc(docId, shareToken)).rejects.toMatchObject({
          code: "Forbidden",
        });
      });

      it("refuses an edit link — a link grants view only", async () => {
        const h = make();
        h.asUser(OWNER);
        const { docId } = await create(h);
        await expect(
          h.layer.grantWorkspaceAccess(docId, { kind: "link", value: "" }, "edit"),
        ).rejects.toMatchObject({ code: "InvalidInput" });
      });

      it("reports the HIGHEST capability, not the lowest matching row", async () => {
        const h = make();
        h.asUser(OWNER);
        const { docId } = await create(h);
        await h.layer.grantWorkspaceAccess(docId, { kind: "domain", value: "example.org" }, "view");
        await h.layer.grantWorkspaceAccess(docId, { kind: "user", value: OTHER }, "edit");
        h.asUser(OTHER);
        expect((await h.layer.openWorkspaceDoc(docId)).capability).toBe("edit");
      });
    });

    it("lists the ACL to its owner", async () => {
      const h = make();
      h.asUser(OWNER);
      const { docId } = await create(h);
      await h.layer.grantWorkspaceAccess(docId, { kind: "user", value: OTHER }, "view");
      const acl = await h.layer.listWorkspaceAcl(docId);
      expect(acl).toHaveLength(1);
      expect(acl[0]?.principal).toEqual({ kind: "user", value: OTHER });
      expect(acl[0]?.capability).toBe("view");
    });
  });
}
