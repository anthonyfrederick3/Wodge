import { createMemoryCeremonyStore } from "@board-kit/ceremonies/memory";
import { createFakeBoardDocumentOps } from "@board-kit/ceremonies/testing";
import { runCeremonyStoreConformance } from "@board-kit/ceremonies/conformance";

describe("board-kit link", () => {
  it("resolves raw TS across the file: link", () => {
    expect(typeof createMemoryCeremonyStore).toBe("function");
    expect(typeof createFakeBoardDocumentOps).toBe("function");
    expect(typeof runCeremonyStoreConformance).toBe("function");
  });
});
