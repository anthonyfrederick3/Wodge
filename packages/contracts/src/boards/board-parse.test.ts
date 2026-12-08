import { parseBoardEventContent } from "./parse";

/**
 * The purpose tag, from the hostile side. Any member may write this state
 * event once a room opts in, so every case here is something another client
 * can actually send — and the rule under test is the spec's defence in depth:
 * a tag survives only WHOLE (known purpose + non-empty session id), and
 * everything else reads as an ordinary board rather than vanishing.
 */

const ordinary = {
  kind: "jam",
  title: "Sprint 12 retro",
  lifecycle: "active",
  createdBy: "@fac:example.org",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

describe("parseBoardEventContent purpose tagging", () => {
  it("keeps a whole retro tag", () => {
    const parsed = parseBoardEventContent({
      ...ordinary,
      purpose: "retro",
      sessionId: "!r:x|retro-abc:abc",
    });
    expect(parsed?.purpose).toBe("retro");
    expect(parsed?.sessionId).toBe("!r:x|retro-abc:abc");
  });

  it("reads an UNKNOWN purpose as an ordinary board instead of rejecting it", () => {
    // A newer client's purpose must not make the board vanish from this one —
    // and must not leak past `purpose === undefined` filters either.
    const parsed = parseBoardEventContent({
      ...ordinary,
      purpose: "standup",
      sessionId: "s1",
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.purpose).toBeUndefined();
    expect(parsed?.sessionId).toBeUndefined();
  });

  it("drops half a tag rather than admitting it", () => {
    // purpose without its session cannot resolve an owner; a session without
    // purpose would dodge every purpose-based exclusion while claiming one.
    for (const half of [
      { purpose: "retro" },
      { purpose: "retro", sessionId: "" },
      { purpose: "retro", sessionId: 7 },
      { sessionId: "s1" },
      { purpose: 42, sessionId: "s1" },
    ]) {
      const parsed = parseBoardEventContent({ ...ordinary, ...half });
      expect(parsed).not.toBeNull();
      expect(parsed?.purpose).toBeUndefined();
      expect(parsed?.sessionId).toBeUndefined();
    }
  });

  it("leaves ordinary boards untouched", () => {
    const parsed = parseBoardEventContent(ordinary);
    expect(parsed).not.toBeNull();
    expect(parsed && "purpose" in parsed).toBe(false);
    expect(parsed && "sessionId" in parsed).toBe(false);
  });
});
