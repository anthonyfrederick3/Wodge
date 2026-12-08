import { exportToBlob } from "@excalidraw/excalidraw";
import type { JamElement } from "./document.ts";

/**
 * The real thumbnail: Excalidraw's own renderer, rasterising the scene to PNG.
 *
 * BROWSER-ONLY, behind its own entry (`@chat/engine-jam/export`): `exportToBlob`
 * drags the whole of Excalidraw with it, which imports a JSON module plain Node
 * refuses — putting this on the root entry would stop `buildIndex`'s headless
 * path from loading at all, the same trap the canvas itself already avoids. The
 * engine's built-in SVG placeholder stays the headless answer; this is what the
 * product wiring hands catalogue tiles once a canvas exists to rasterise with.
 */
export const renderSceneThumbnail = (
  elements: readonly JamElement[],
  /**
   * The scene's binary payloads, for image elements. The document port carries
   * elements ONLY today — an image drawn on one client already reaches peers as
   * a broken reference, a recorded gap — so callers have nothing to pass yet;
   * the parameter exists so the exporter is not the blocker when the files path
   * lands, and so an image-bearing scene thumbnails correctly the moment it is.
   */
  files: Record<string, unknown> | null = null,
): Promise<Blob> => {
  // Tombstones are dropped HERE, not left to the renderer: Excalidraw skips
  // deleted elements when drawing, but the bounding box it sizes the export by
  // can still include them — a thumbnail mostly empty because a large deleted
  // shape stretched its frame is a tile that misrepresents the board.
  const live = elements.filter((element) => element.isDeleted !== true);
  /**
   * One scale for both axes, chosen in priority order: land the long side
   * near 320 (up OR down — a 60px doodle upscaled stays sharp in the tile,
   * a sprawling board downscales), never truncate the short side below a
   * pixel (a >320:1 aspect otherwise yields a zero canvas and a rejected
   * export), and never exceed real browser canvas limits — the one cap that
   * must win when a truly degenerate scene makes the goals conflict.
   */
  const dimensions = (w: number, h: number): { width: number; height: number; scale: number } => {
    const long = Math.max(w, h, 1);
    const short = Math.max(Math.min(w, h), 1);
    const scale = Math.min(Math.max(320 / long, 1 / short), 4096 / long);
    // The CANVAS dimensions are clamped to whole pixels ≥ 1 even when the
    // caps conflict (a >4096:1 scene): a fractional dimension truncates to
    // a zero canvas and toBlob returns null. The render scale stays
    // uniform; the last partial pixel simply isn't drawn into.
    return {
      width: Math.max(1, Math.ceil(w * scale)),
      height: Math.max(1, Math.ceil(h * scale)),
      scale,
    };
  };
  // exportToBlob's declaration re-exports from @excalidraw/utils, which the lint
  // program cannot resolve (tsc can — the typecheck passes). The one call is
  // wrapped in this module precisely so the unresolved type stops here.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call
  return exportToBlob({
    // The passthrough type carries fields Excalidraw's own type declares
    // required-with-defaults; the renderer normalises what it needs.
    elements: live as never,
    appState: { exportBackground: true },
    files: files as never,
    mimeType: "image/png",
    getDimensions: dimensions,
  }) as Promise<Blob>;
};
