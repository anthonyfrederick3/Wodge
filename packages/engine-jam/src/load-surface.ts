import type { MountSurface } from "./surface.ts";

/**
 * Fetch the Excalidraw surface, on first use.
 *
 * A dynamic import, so the bundler puts Excalidraw and its stylesheet in their own
 * chunk and nothing fetches it until somebody opens a board. Excalidraw is by far
 * the largest thing this app would ship, and a user who never opens a board should
 * never pay for it.
 *
 * Kept out of the package's root entry: importing this module is cheap, but a root
 * that re-exported the surface itself would put Excalidraw back in the dependency
 * graph of every consumer — including the headless index build, which Node cannot
 * even load it in.
 */
export const loadExcalidrawSurface = async (): Promise<MountSurface> => {
  const module = await import("./mount.tsx");
  return module.mountExcalidrawSurface;
};
