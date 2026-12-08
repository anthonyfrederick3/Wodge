import { describe, expect, it } from "vitest";
import { grantFingerprint, grantMatches, isReadable, isWritable } from "./grant.js";

const subject = {
  userId: "@alice:example.org",
  roomId: "!room:example.org",
  resourceId: "!room:example.org|b1",
};
const grant = (over: Partial<Parameters<typeof grantFingerprint>[1]> = {}) => ({
  allowed: true,
  capabilities: new Set(["view", "comment", "export", "inspect", "edit"]),
  canManage: false,
  lifecycle: "active" as string | null,
  ...over,
});

describe("grantFingerprint", () => {
  /**
   * The reason this module exists. `JSON.stringify` of a Set is `{}`, so an
   * encoding that serialised the grant object would give an editor and a viewer
   * the same fingerprint — and the downgrade the revocation gate exists to catch
   * would be invisible.
   */
  it("distinguishes an editor from a viewer", () => {
    const editor = grantFingerprint(subject, grant());
    const viewer = grantFingerprint(subject, grant({ capabilities: new Set(["view", "comment"]) }));
    expect(editor).not.toEqual(viewer);
  });

  it("is blind to capability ordering, so a re-added capability is not a change", () => {
    const a = grantFingerprint(subject, grant({ capabilities: new Set(["view", "edit"]) }));
    const b = grantFingerprint(subject, grant({ capabilities: new Set(["edit", "view"]) }));
    expect(a).toEqual(b);
  });

  it("distinguishes two users who hold identical grants in the same room", () => {
    // The grant carries no user id: without binding the subject explicitly, one
    // user's freshness check would pass on another user's authority.
    const alice = grantFingerprint(subject, grant());
    const bob = grantFingerprint({ ...subject, userId: "@bob:example.org" }, grant());
    expect(alice).not.toEqual(bob);
  });

  it("distinguishes the same user across rooms and resources", () => {
    expect(grantFingerprint(subject, grant())).not.toEqual(
      grantFingerprint({ ...subject, roomId: "!other:example.org" }, grant()),
    );
    expect(grantFingerprint(subject, grant())).not.toEqual(
      grantFingerprint({ ...subject, resourceId: "!room:example.org|b2" }, grant()),
    );
  });

  it("notices a lifecycle change even when capabilities are untouched", () => {
    expect(grantFingerprint(subject, grant())).not.toEqual(
      grantFingerprint(subject, grant({ lifecycle: "archived" })),
    );
  });

  it("notices allowed and canManage flipping", () => {
    expect(grantFingerprint(subject, grant())).not.toEqual(
      grantFingerprint(subject, grant({ allowed: false })),
    );
    expect(grantFingerprint(subject, grant())).not.toEqual(
      grantFingerprint(subject, grant({ canManage: true })),
    );
  });

  it("accepts an array as readily as a Set, so a caller cannot pick a weaker encoding", () => {
    expect(grantFingerprint(subject, grant({ capabilities: ["edit", "view"] }))).toEqual(
      grantFingerprint(subject, grant({ capabilities: new Set(["view", "edit"]) })),
    );
  });
});

describe("grantMatches", () => {
  it("matches an unchanged grant and rejects a downgraded one", () => {
    const fingerprint = grantFingerprint(subject, grant());
    expect(grantMatches(subject, grant(), fingerprint)).toBe(true);
    expect(grantMatches(subject, grant({ capabilities: new Set(["view"]) }), fingerprint)).toBe(
      false,
    );
  });
});

describe("isWritable", () => {
  it("requires edit AND an active lifecycle", () => {
    expect(isWritable(grant())).toBe(true);
    expect(isWritable(grant({ capabilities: new Set(["view"]) }))).toBe(false);
  });

  /**
   * The bridge reports `allowed: true` for archived and deleted boards — it
   * answers reachability and leaves the meaning to the caller. Trusting
   * `allowed` alone would let edits land in a deleted board.
   */
  it("refuses an archived or deleted board even though the grant is allowed", () => {
    expect(isWritable(grant({ lifecycle: "archived" }))).toBe(false);
    expect(isWritable(grant({ lifecycle: "deleted" }))).toBe(false);
    expect(grant({ lifecycle: "deleted" }).allowed).toBe(true);
  });
});

describe("isReadable", () => {
  it("keeps an archived board readable but not a deleted one", () => {
    expect(isReadable(grant({ lifecycle: "archived" }))).toBe(true);
    expect(isReadable(grant({ lifecycle: "deleted" }))).toBe(false);
  });
});
