import { createRoot } from "react-dom/client";
import { JamCanvas } from "./JamCanvas.tsx";
import { createStore } from "./scene-store.ts";
import type { JamSurfaceHandle, MountSurface } from "./surface.ts";

/**
 * The real canvas.
 *
 * Everything with a decision in it lives in `excalidraw-scene.ts`, which is tested.
 * What is left here is `createRoot` and one element — deliberately, because jsdom has
 * no layout and Excalidraw needs measurable dimensions, so this file cannot be
 * exercised outside a browser. Task 18 covers it with Playwright.
 *
 * A React root inside a plain-DOM port: the engine contract is `mount(host)`, and the
 * shell may not be React at all. The root is created and destroyed by this surface,
 * so nothing above it needs to know Excalidraw is a component.
 */

/**
 * Mount Excalidraw into `host`.
 *
 * `onCommentRequest` is not wired here yet: Excalidraw has no native "comment on
 * this shape" action, and adding one means rendering into its UI. Task 13 owns
 * anchoring, so the callback stays part of the port — unused by this surface and
 * exercised by the fake — rather than being left out of the type and added back
 * later.
 */
export const mountExcalidrawSurface: MountSurface = (host, options): JamSurfaceHandle => {
  const store = createStore({
    elements: options.elements,
    canEdit: options.canEdit,
    canComment: options.canComment,
    annotated: options.annotated,
  });
  const container = host.ownerDocument.createElement("div");
  // Excalidraw measures its container, and a container with no height renders a
  // canvas of no height — a blank board that looks like a load failure.
  container.style.width = "100%";
  container.style.height = "100%";
  host.append(container);

  const root = createRoot(container);
  root.render(<JamCanvas store={store} options={options} />);

  return {
    update: (next) => {
      store.write({
        elements: next.elements,
        canEdit: next.canEdit,
        canComment: next.canComment,
        annotated: next.annotated,
      });
    },
    destroy: () => {
      // Asynchronous by React's own rule: unmounting a root synchronously from
      // inside a render or effect throws. The engine clears the host itself
      // immediately afterwards, so nothing is visible in the meantime.
      queueMicrotask(() => {
        root.unmount();
      });
      container.remove();
    },
  };
};
