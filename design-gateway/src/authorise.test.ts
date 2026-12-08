import { describe, expect, it } from "vitest";
import { authorise, type AuthoriseInput } from "./authorise.js";
import { grantFingerprint } from "./grant.js";
import type { TicketClaims } from "./ticket.js";

const ROOT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const subject = {
  userId: "@alice:example.org",
  roomId: "!room:example.org",
  resourceId: "!room:example.org|b1",
};

const liveGrant = (caps: readonly string[] = ["view", "comment", "export", "inspect", "edit"]) => ({
  allowed: true,
  capabilities: new Set(caps),
  canManage: false,
  lifecycle: "active" as string | null,
});

const claimsFor = (grant = liveGrant()): TicketClaims => ({
  userId: subject.userId,
  boardId: "!room:example.org|b1",
  root: ROOT,
  teamId: "22222222-2222-2222-2222-222222222222",
  capabilities: [...grant.capabilities],
  grantFingerprint: grantFingerprint(subject, grant),
  mappingVersion: "mv-1",
});

const input = (over: Partial<AuthoriseInput> = {}): AuthoriseInput => {
  const grant = over.grant === undefined ? liveGrant() : over.grant;
  return {
    claims: claimsFor(liveGrant()),
    method: "get-file",
    touchedFileIds: [ROOT],
    grant,
    subject,
    mappingVersion: "mv-1",
    ...over,
  };
};

describe("default deny", () => {
  it("allows a reviewed method", () => {
    expect(authorise(input()).kind).toBe("allow");
  });

  it("denies a method that is not on the allowlist", () => {
    // The enumeration surface: none of these has an entry, so none is reachable.
    for (const method of ["get-teams", "search-files", "get-view-only-bundle", "export-binfile"]) {
      const decision = authorise(input({ method }));
      expect(decision.kind).toBe("deny");
    }
  });

  it("denies a method nobody has ever heard of", () => {
    expect(authorise(input({ method: "some-future-penpot-method" })).kind).toBe("deny");
  });
});

describe("scope", () => {
  it("denies a call that touches another file", () => {
    expect(authorise(input({ touchedFileIds: [OTHER] })).kind).toBe("deny");
  });

  /**
   * The cross-file pull hides here: the direct target is in scope and only the
   * indirectly-named resource is not. A check that looked at the target alone
   * would allow it.
   */
  it("denies when the target is in scope but an indirect resource is not", () => {
    expect(authorise(input({ touchedFileIds: [ROOT, OTHER] })).kind).toBe("deny");
  });

  it("denies when no file could be resolved at all", () => {
    expect(authorise(input({ touchedFileIds: [] })).kind).toBe("deny");
  });
});

describe("capability", () => {
  it("denies a mutation on a view-only grant", () => {
    const viewer = liveGrant(["view", "comment"]);
    const decision = authorise(
      input({ method: "update-file", grant: viewer, claims: claimsFor(viewer) }),
    );
    expect(decision.kind).toBe("deny");
  });

  it("allows a mutation on an editing grant", () => {
    expect(authorise(input({ method: "update-file" })).kind).toBe("allow");
  });

  /**
   * Capability is read from the FRESH grant, never from the ticket — the ticket
   * records what was true at mint, and re-grading exists because that may have
   * changed.
   */
  it("reads capability from the live grant, not from the ticket's own claim", () => {
    // Constructed so the freshness check CANNOT be what denies this: the
    // fingerprint is computed from the demoted grant, so step 2 passes cleanly.
    // Only the ticket's `capabilities` array still claims edit. If the capability
    // check read the ticket, this would be allowed — which is why the check reads
    // the grant, and why this test pins the source rather than the outcome.
    const demoted = liveGrant(["view"]);
    const staleTicket: TicketClaims = {
      ...claimsFor(demoted),
      capabilities: ["edit", "view"],
    };
    const decision = authorise({
      ...input(),
      method: "update-file",
      claims: staleTicket,
      grant: demoted,
    });
    expect(decision.kind).toBe("deny");
    if (decision.kind === "deny") expect(decision.reason).toMatch(/capability/);
  });
});

describe("freshness", () => {
  it("denies when the live grant no longer matches the ticket's fingerprint", () => {
    expect(authorise(input({ grant: liveGrant(["view"]) })).kind).toBe("deny");
  });

  it("denies when the board now maps to a different file", () => {
    expect(authorise(input({ mappingVersion: "mv-2" })).kind).toBe("deny");
  });

  /**
   * An outage is not a denial. If a homeserver hiccup read as "not allowed",
   * every board would slam shut on a blip; if it read as "allowed", an outage
   * would grant access. It has to be its own answer.
   */
  it("reports unavailable — not deny — when the grant could not be derived", () => {
    const decision = authorise(input({ grant: null }));
    expect(decision.kind).toBe("unavailable");
  });
});
