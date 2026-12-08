import type { MobileToolButton } from "./excalidraw-scene.ts";

/**
 * The palette that replaces Excalidraw's toolbar on mobile.
 *
 * Its own file so `JamCanvas.tsx` keeps exporting only components — a module
 * exporting a component and a plain function breaks React fast refresh, which
 * this repo enforces with `--max-warnings=0`.
 *
 * Deliberately decision-free: which buttons exist and what each activates is
 * `mobilePalette` in `excalidraw-scene.ts`, tested there. What is left here
 * cannot be exercised in jsdom alongside Excalidraw, so it is only markup;
 * Task 18's Playwright run is what sees these buttons on a real canvas.
 */

export function MobileToolbar({
  palette,
  onActivate,
}: {
  palette: readonly MobileToolButton[];
  onActivate: (tool: MobileToolButton["activates"]) => void;
}) {
  // A reader's palette is empty, and an empty pill floating over the canvas
  // reads as broken UI rather than as read-only.
  if (palette.length === 0) return null;
  return (
    <div className="jam-mobile-toolbar" role="toolbar" aria-label="Drawing tools">
      {palette.map((button) => (
        <button
          key={button.tool}
          type="button"
          onClick={() => {
            onActivate(button.activates);
          }}
        >
          {button.label}
        </button>
      ))}
    </div>
  );
}
