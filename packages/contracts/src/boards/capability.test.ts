import vectors from "./capability-vectors.json" with { type: "json" };
import { boardCapabilitiesFor, canManageBoards } from "./capability";

/**
 * Runs the SHARED vectors against the app-side mapping. `chat-acl-bridge` runs
 * the same file against its own copy. Neither test imports the other's code, so
 * either side drifting fails — which the previous test could not detect, since
 * it compared the catalogue against the very function the catalogue calls.
 */
describe("board capability vectors (app side)", () => {
  it.each(vectors.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect([...boardCapabilitiesFor(c.powerLevel, c.config)].sort()).toEqual(c.capabilities);
    expect(canManageBoards(c.powerLevel, c.config)).toBe(c.canManage);
  });
});
