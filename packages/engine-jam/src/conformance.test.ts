import { runBoardEngineConformance } from "@board-kit/contracts/conformance";
import { createJamEngineHarness } from "./test-doubles.ts";

/**
 * The portable engine contract, against the jam engine.
 *
 * Run with the fake canvas and the in-memory document, so it exercises the
 * engine's own projection and event ordering rather than Excalidraw's rendering
 * or a relay's reconciliation. Those have their own coverage: Playwright for the
 * canvas (Task 18), the relay's suite for reconciliation (Task 7).
 */
runBoardEngineConformance("engine-jam", () => createJamEngineHarness());
