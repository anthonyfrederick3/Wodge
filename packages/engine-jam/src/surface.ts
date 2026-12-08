import type { SurfaceProfile } from "@board-kit/contracts";
import type { JamElement } from "./document.ts";
import type { JamLibraryHandle } from "./asset-library.ts";

/**
 * The drawing canvas, as the engine talks to it.
 *
 * INJECTED rather than imported, so the engine can be verified without one.
 * jsdom has no layout, and Excalidraw needs measurable dimensions to do anything
 * at all — a conformance suite running against the real canvas would be testing
 * whether jsdom can lay out a canvas. The real surface is covered end to end by
 * Playwright in Task 18.
 *
 * Injection rather than module mocking: `vi.mock` would tie this package's
 * testability to one runner, and would hoist a stub over every consumer in the
 * file that used it. A parameter is visible in the type.
 */

export interface JamSurfaceOptions {
  readonly elements: readonly JamElement[];
  /**
   * Desktop or mobile, which decides the TOOL SET and not merely the layout — jam's
   * mobile profile withholds tools desktop offers.
   *
   * Mount-time only, and deliberately absent from `update`: a session does not
   * change device mid-mount, while capabilities change constantly. Passing it as
   * mutable state would invite a surface to treat a fixed fact as a live one.
   *
   * The POLICY — which tools each profile allows — belongs to the surface, which
   * knows the canvas's tool names. Task 15 defines jam's mobile minimal edit mode;
   * this is the wiring that makes it definable at all.
   */
  readonly profile: SurfaceProfile;
  /**
   * Whether the user may change the scene.
   *
   * The surface is expected to withhold its editing tools, but the engine does
   * NOT rely on that: it re-checks before committing. A canvas is a large piece
   * of third-party code, and "the toolbar was hidden" is not an authorisation
   * mechanism.
   */
  readonly canEdit: boolean;
  /** Whether a comment request will be honoured; see `update`. */
  readonly canComment: boolean;
  /** Shapes carrying comments at mount time; updates flow through `update`. */
  readonly annotated: readonly string[];
  readonly onChange: (elements: readonly JamElement[]) => void;
  readonly onSelect: (nodeIds: readonly string[]) => void;
  /** The user asked to comment on a shape. Anchoring is Task 13. */
  readonly onCommentRequest: (nodeId: string) => void;
  /**
   * The user's asset library, when the host persists one: a seed to load and
   * somewhere to report changes. Absent, the canvas's own in-memory library
   * still works for the tab's lifetime.
   */
  readonly library?: JamLibraryHandle;
}

export interface JamSurfaceHandle {
  /** Re-render: a remote change arrived, or the capability set narrowed. */
  update(next: {
    readonly elements: readonly JamElement[];
    readonly canEdit: boolean;
    /**
     * Whether a comment request from this surface will be honoured. Markers
     * render only when it will: a control that silently does nothing is how
     * every one of these surfaces has been found broken so far.
     */
    readonly canComment: boolean;
    /** Shapes the shell says carry comments — the surface marks them. */
    readonly annotated: readonly string[];
  }): void;
  destroy(): void;
}

export type MountSurface = (host: HTMLElement, options: JamSurfaceOptions) => JamSurfaceHandle;
