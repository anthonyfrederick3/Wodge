import { runBoardEngineConformance } from "@board-kit/contracts/conformance";
import { createDesignEngineHarness } from "./test-doubles.ts";

/**
 * The portable engine contract, against the design engine.
 *
 * Run with the fake bundle and the in-memory design service, so it exercises the
 * engine's own projection, gating and event ordering rather than Penpot's
 * rendering. The real editor is a multi-megabyte ClojureScript build from the
 * fork that jsdom cannot run — and that this repo does not contain — so the
 * injected loader is the only way this contract can be checked at all here.
 *
 * The two HEADLESS cases (`buildIndex`, `renderThumbnail`) pass only because the
 * harness injects a stand-in for a design service that does not exist yet.
 * Wired the way production can be wired today, both REFUSE — see the
 * "not implemented yet" cases in `engine.test.ts`, which is where that fact is
 * pinned down so this suite cannot quietly imply otherwise.
 */
runBoardEngineConformance("engine-design", () => createDesignEngineHarness());
