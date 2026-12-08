import { describe, it, expect, vi } from "vitest";
import { authorize, AuthorizationUnavailable, type AclRow, type Resolvers } from "./acl.js";

const doc = { docId: "d1", ownerMxid: "@owner:agency.gov" };
const alice = { mxid: "@alice:agency.gov" };
const outsider = { mxid: "@eve:other.gov" };

const resolvers = (over: Partial<Resolvers> = {}): Resolvers => ({
  isJoined: async () => false,
  groupsOf: async () => [],
  ...over,
});

describe("authorize", () => {
  it("grants the owner edit with no rows at all", async () => {
    expect(await authorize(doc, [], { mxid: doc.ownerMxid }, "edit", resolvers())).toBe("edit");
  });

  it("denies a caller with no matching row", async () => {
    expect(await authorize(doc, [], alice, "view", resolvers())).toBeNull();
  });

  it("grants a direct user row", async () => {
    const rows: AclRow[] = [{ principal: { kind: "user", mxid: alice.mxid }, capability: "edit" }];
    expect(await authorize(doc, rows, alice, "edit", resolvers())).toBe("edit");
  });

  it("grants a domain row to a matching server only", async () => {
    const rows: AclRow[] = [
      { principal: { kind: "domain", server: "agency.gov" }, capability: "view" },
    ];
    expect(await authorize(doc, rows, alice, "view", resolvers())).toBe("view");
    expect(await authorize(doc, rows, outsider, "view", resolvers())).toBeNull();
  });

  it("takes the HIGHEST capability across matching rows", async () => {
    const rows: AclRow[] = [
      { principal: { kind: "domain", server: "agency.gov" }, capability: "view" },
      { principal: { kind: "user", mxid: alice.mxid }, capability: "edit" },
    ];
    expect(await authorize(doc, rows, alice, "edit", resolvers())).toBe("edit");
  });

  describe("room and space rows", () => {
    it("grants only when the caller is currently JOINED", async () => {
      const rows: AclRow[] = [{ principal: { kind: "room", roomId: "!r" }, capability: "edit" }];
      expect(
        await authorize(doc, rows, alice, "edit", resolvers({ isJoined: async () => true })),
      ).toBe("edit");
      expect(
        await authorize(doc, rows, alice, "edit", resolvers({ isJoined: async () => false })),
      ).toBeNull();
    });

    it("THROWS when membership cannot be checked — a failure is not a denial", async () => {
      const rows: AclRow[] = [{ principal: { kind: "room", roomId: "!r" }, capability: "view" }];
      await expect(
        authorize(
          doc,
          rows,
          alice,
          "view",
          resolvers({
            isJoined: async () => {
              throw new Error("homeserver down");
            },
          }),
        ),
      ).rejects.toBeInstanceOf(AuthorizationUnavailable);
    });
  });

  describe("link rows", () => {
    const link = (domain?: string): AclRow => ({
      principal: { kind: "link", tokenHash: "hash-1", ...(domain === undefined ? {} : { domain }) },
      capability: "view",
    });

    it("grants only when the caller presents the matching token", async () => {
      expect(
        await authorize(doc, [link()], { ...alice, linkTokenHash: "hash-1" }, "view", resolvers()),
      ).toBe("view");
      expect(await authorize(doc, [link()], alice, "view", resolvers())).toBeNull();
      expect(
        await authorize(doc, [link()], { ...alice, linkTokenHash: "wrong" }, "view", resolvers()),
      ).toBeNull();
    });

    it("honours a domain restriction carried by the row itself", async () => {
      const rows = [link("agency.gov")];
      expect(
        await authorize(doc, rows, { ...alice, linkTokenHash: "hash-1" }, "view", resolvers()),
      ).toBe("view");
      expect(
        await authorize(doc, rows, { ...outsider, linkTokenHash: "hash-1" }, "view", resolvers()),
      ).toBeNull();
    });

    // Codex round 4: a link row's domain restriction must be atomic to that row.
    it("does NOT let an unrelated domain row satisfy a restricted link row", async () => {
      const rows: AclRow[] = [
        link("agency.gov"),
        { principal: { kind: "domain", server: "other.gov" }, capability: "view" },
      ];
      // Eve is on other.gov, so the DOMAIN row grants her view on its own merits...
      expect(
        await authorize(doc, rows, { ...outsider, linkTokenHash: "hash-1" }, "view", resolvers()),
      ).toBe("view");
      // ...but the restricted LINK row must not have contributed. Remove the
      // domain row and she has nothing, proving the link row never matched.
      expect(
        await authorize(
          doc,
          [rows[0]!],
          { ...outsider, linkTokenHash: "hash-1" },
          "view",
          resolvers(),
        ),
      ).toBeNull();
    });
  });

  describe("idp-group rows", () => {
    const groupRow: AclRow = {
      principal: { kind: "idp-group", groupId: "g-eng" },
      capability: "edit",
    };

    it("grants when the caller holds the group", async () => {
      expect(
        await authorize(
          doc,
          [groupRow],
          alice,
          "edit",
          resolvers({ groupsOf: async () => ["g-eng"] }),
        ),
      ).toBe("edit");
    });

    it("denies when the caller does not hold it", async () => {
      expect(
        await authorize(
          doc,
          [groupRow],
          alice,
          "edit",
          resolvers({ groupsOf: async () => ["g-other"] }),
        ),
      ).toBeNull();
    });

    // Invariant 7.10 — no verified external subject, no group access.
    it("denies an account with no verified external subject", async () => {
      expect(
        await authorize(doc, [groupRow], alice, "edit", resolvers({ groupsOf: async () => null })),
      ).toBeNull();
    });

    it("THROWS when groups cannot be resolved and nothing else grants access", async () => {
      await expect(
        authorize(
          doc,
          [groupRow],
          alice,
          "edit",
          resolvers({
            groupsOf: async () => {
              throw new Error("idp down");
            },
          }),
        ),
      ).rejects.toBeInstanceOf(AuthorizationUnavailable);
    });
  });

  describe("per-principal IdP failure (Codex round 3)", () => {
    it("does NOT consult the IdP when a non-group row already suffices", async () => {
      const groupsOf = vi.fn(async () => {
        throw new Error("idp down");
      });
      const rows: AclRow[] = [
        { principal: { kind: "user", mxid: alice.mxid }, capability: "edit" },
        { principal: { kind: "idp-group", groupId: "g-eng" }, capability: "edit" },
      ];
      expect(await authorize(doc, rows, alice, "edit", resolvers({ groupsOf }))).toBe("edit");
      expect(groupsOf).not.toHaveBeenCalled();
    });

    it("DOES consult the IdP when the group row could raise the answer", async () => {
      const groupsOf = vi.fn(async () => ["g-eng"] as readonly string[]);
      const rows: AclRow[] = [
        { principal: { kind: "user", mxid: alice.mxid }, capability: "view" },
        { principal: { kind: "idp-group", groupId: "g-eng" }, capability: "edit" },
      ];
      // view is held, but edit is being asked for — the group row could matter.
      expect(await authorize(doc, rows, alice, "edit", resolvers({ groupsOf }))).toBe("edit");
      expect(groupsOf).toHaveBeenCalledOnce();
    });

    it("does not consult the IdP for a group row that cannot raise the answer", async () => {
      const groupsOf = vi.fn(async () => [] as readonly string[]);
      const rows: AclRow[] = [
        { principal: { kind: "user", mxid: alice.mxid }, capability: "edit" },
        { principal: { kind: "idp-group", groupId: "g-eng" }, capability: "view" },
      ];
      expect(await authorize(doc, rows, alice, "view", resolvers({ groupsOf }))).toBe("edit");
      expect(groupsOf).not.toHaveBeenCalled();
    });

    it("an IdP outage never denies a caller whose access came from elsewhere", async () => {
      const rows: AclRow[] = [
        { principal: { kind: "domain", server: "agency.gov" }, capability: "view" },
        { principal: { kind: "idp-group", groupId: "g-eng" }, capability: "view" },
      ];
      const groupsOf = vi.fn(async () => {
        throw new Error("idp down");
      });
      expect(await authorize(doc, rows, alice, "view", resolvers({ groupsOf }))).toBe("view");
      expect(groupsOf).not.toHaveBeenCalled();
    });
  });

  it("never lets a non-owner inherit owner rights by MXID prefix", async () => {
    const lookalike = { mxid: "@owner:evil.gov" };
    expect(await authorize(doc, [], lookalike, "view", resolvers())).toBeNull();
  });
});
