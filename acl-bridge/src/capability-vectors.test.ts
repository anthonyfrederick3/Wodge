import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canManage, capabilitiesFor, type CapabilityConfig } from "./capability.js";

/**
 * The SAME vectors the app-side mapping is held to.
 *
 * This package and `packages/contracts` are separate deployables with separate
 * toolchains, so the code cannot be shared — but the ANSWERS must match, or the
 * UI offers a user affordances this bridge then refuses for the same board.
 * Read from disk rather than imported so neither side's build is coupled to the
 * other's.
 */
interface Vector {
  name: string;
  powerLevel: number;
  config: CapabilityConfig;
  capabilities: string[];
  canManage: boolean;
}

const vectorsPath = fileURLToPath(
  new URL("../../packages/contracts/src/boards/capability-vectors.json", import.meta.url),
);
const { cases } = JSON.parse(readFileSync(vectorsPath, "utf8")) as { cases: Vector[] };

describe("board capability vectors (acl-bridge side)", () => {
  it("finds the shared vector file", () => {
    // A moved or renamed file must fail loudly here rather than silently
    // skipping every case below.
    expect(cases.length).toBeGreaterThan(0);
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect([...capabilitiesFor(c.powerLevel, c.config)].sort()).toEqual(c.capabilities);
    expect(canManage(c.powerLevel, c.config)).toBe(c.canManage);
  });
});
