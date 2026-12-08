import { describe, expect, it } from "vitest";
import { DENIED_WITH_REASON, lookup, POLICY, QUIET_DENY_STUBS } from "./policy.js";

/**
 * The capture-driven compatibility test.
 *
 * Mediation is only "one chokepoint" if the gateway is NOT a generic forwarder.
 * The risk this guards against: a Penpot upgrade starts making the editor issue a
 * method the gateway has never classified, and a forwarder would pass it silently
 * — inheriting whatever that method leaks. So every method the embedded editor
 * actually issues on the open-and-edit path must be EITHER allowlisted (with a
 * reviewed scope) OR explicitly denied (with a reason). A method that is neither
 * is an unreviewed hole, and this test fails on it.
 *
 * CAPTURED_METHODS is the observed traffic. It is updated by re-capturing a real
 * editor session (open a board, edit a shape, add media, move an object, close)
 * against the gateway and recording every distinct `/api/rpc/command/<method>`
 * and `/api/main/methods/<method>` it calls. When Penpot is upgraded, re-capture
 * and re-run: a new method shows up here as "unclassified" and forces a decision
 * rather than widening the boundary by default.
 */
const CAPTURED_METHODS: readonly string[] = [
  // --- boot reads: the caller's own profile and the file's one team ---
  "get-profile",
  "get-team",
  "get-font-variants",
  // --- open-and-edit reads the editor issues ---
  "get-file",
  "get-file-fragment",
  "get-file-object-thumbnails",
  "get-page",
  "get-file-data-for-thumbnail",
  // --- the single document mutator ---
  "update-file",
  // --- media written while editing ---
  "upload-file-media-object",
  "create-file-object-thumbnail",
  "delete-file-object-thumbnails",
  // --- methods the editor issues that we deliberately DENY ---
  "get-teams",
  "get-team-members",
  "get-team-users",
  "get-team-shared-files",
  "get-project",
  "get-view-only-bundle",
  "get-file-libraries",
  "get-library-file-references",
  "get-file-info",
  "create-comment",
  "get-comment-threads",
  "get-profiles-for-file-comments",
  "search-files",
  "update-profile-props",
];

const classify = (method: string): "allow" | "deny" | "unclassified" => {
  if (lookup(method) !== undefined) return "allow";
  if (DENIED_WITH_REASON.has(method)) return "deny";
  return "unclassified";
};

describe("capture-driven compatibility", () => {
  it("classifies every method the editor is observed to issue", () => {
    const unclassified = CAPTURED_METHODS.filter((m) => classify(m) === "unclassified");
    expect(
      unclassified,
      `unreviewed methods reaching the gateway: ${unclassified.join(", ")}`,
    ).toEqual([]);
  });

  it("has no allowlisted method the editor never issues (no dead allow rules)", () => {
    const captured = new Set(CAPTURED_METHODS);
    const deadAllows = POLICY.map((entry) => entry.method).filter((m) => !captured.has(m));
    expect(deadAllows, `allowlisted but never captured: ${deadAllows.join(", ")}`).toEqual([]);
  });

  it("keeps the allow and deny sets disjoint", () => {
    const both = POLICY.map((e) => e.method).filter((m) => DENIED_WITH_REASON.has(m));
    expect(both, `methods both allowed and denied: ${both.join(", ")}`).toEqual([]);
  });

  it("denies every cross-file-leaking method the audit called out", () => {
    // The three the policy docstring names explicitly: a roster/email leak, a
    // library-dumping export, and an unauthenticated existence oracle.
    for (const method of ["get-view-only-bundle", "export-binfile", "get-file-info"]) {
      expect(classify(method), `${method} must be denied`).not.toBe("allow");
    }
  });

  it("every quiet-deny stub is still a decided denial (never allowed)", () => {
    // The benign-empty stubs quiet the console; they must NOT quietly widen the
    // boundary — each stubbed method stays denied at the data level.
    for (const method of QUIET_DENY_STUBS.keys()) {
      expect(classify(method), `${method} is stubbed but must remain a denial`).toBe("deny");
    }
  });
});
