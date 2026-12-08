import { describe, expect, it } from "vitest";
import { classifyFrame } from "./ws-scope.js";

const ROOT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

/** A transit frame `{:type <type> [:file-id <id>]}`, on the wire the editor sends. */
const frame = (type: string, fileId?: string): string => {
  const pairs = ["~:type", `~:${type}`];
  if (fileId !== undefined) pairs.push("~:file-id", `~u${fileId}`);
  return JSON.stringify(["^ ", ...pairs]);
};

describe("file-scoped frames", () => {
  it("forwards a subscribe to the ticket's own file", () => {
    expect(classifyFrame(frame("subscribe-file", ROOT), ROOT)).toEqual({ kind: "forward" });
  });

  it("refuses a subscribe to another file, and tells the client", () => {
    const action = classifyFrame(frame("subscribe-file", OTHER), ROOT);
    expect(action.kind).toBe("refuse");
  });

  it("forwards a pointer update on the ticket's own file", () => {
    expect(classifyFrame(frame("pointer-update", ROOT), ROOT)).toEqual({ kind: "forward" });
  });

  it("drops a pointer update on another file silently", () => {
    expect(classifyFrame(frame("pointer-update", OTHER), ROOT).kind).toBe("drop");
  });

  it("drops a subscribe that names no file", () => {
    expect(classifyFrame(frame("subscribe-file"), ROOT).kind).toBe("drop");
  });
});

describe("cross-file and unknown frames", () => {
  it("drops a team subscription (cross-file by definition)", () => {
    expect(classifyFrame(frame("subscribe-team"), ROOT).kind).toBe("drop");
  });

  it("drops a broadcast (profile-topic injection)", () => {
    expect(classifyFrame(frame("broadcast"), ROOT).kind).toBe("drop");
  });

  it("drops an unrecognised frame type (default-deny)", () => {
    expect(classifyFrame(frame("exfiltrate-everything", ROOT), ROOT).kind).toBe("drop");
  });
});

describe("lifecycle frames", () => {
  for (const type of ["open", "close", "keepalive", "disconnect"]) {
    it(`forwards ${type}`, () => {
      expect(classifyFrame(frame(type, ROOT), ROOT)).toEqual({ kind: "forward" });
    });
  }
});

describe("unsubscribe-file is file-scoped", () => {
  it("forwards an unsubscribe of the ticket's own file", () => {
    expect(classifyFrame(frame("unsubscribe-file", ROOT), ROOT)).toEqual({ kind: "forward" });
  });

  it("drops an unsubscribe naming another file", () => {
    expect(classifyFrame(frame("unsubscribe-file", OTHER), ROOT).kind).toBe("drop");
  });
});

describe("malformed frames", () => {
  it("drops a frame that is not decodable transit", () => {
    expect(classifyFrame("not transit at all {{{", ROOT).kind).toBe("drop");
  });

  it("drops a frame that is not a transit map", () => {
    expect(classifyFrame(JSON.stringify(["~:just-a-vector"]), ROOT).kind).toBe("drop");
  });
});
