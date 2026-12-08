import { act, render } from "@testing-library/react";
import { createElement, useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JamElement } from "./document.ts";
import { createStore } from "./scene-store.ts";
import type { JamSurfaceOptions } from "./surface.ts";

let canvasProps: Record<string, unknown> | null = null;
const updateScene = vi.fn<(scene: { elements: readonly JamElement[] }) => void>();
const refresh = vi.fn<() => void>();

vi.mock("@excalidraw/excalidraw", () => ({
  Excalidraw: (props: Record<string, unknown>) => {
    canvasProps = props;
    useEffect(() => {
      (
        props.excalidrawAPI as (api: {
          updateScene: typeof updateScene;
          refresh: typeof refresh;
        }) => void
      )({ updateScene, refresh });
      // Excalidraw supplies the handle once for this mount.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return createElement("div", { "data-testid": "excalidraw" });
  },
}));

import { JamCanvas } from "./JamCanvas.tsx";

const element = (id: string): JamElement => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  version: 1,
  versionNonce: 1,
});

const options = (onChange: (elements: readonly JamElement[]) => void): JamSurfaceOptions => ({
  elements: [],
  profile: "web",
  canEdit: true,
  canComment: true,
  annotated: [],
  onChange,
  onSelect: () => undefined,
  onCommentRequest: () => undefined,
});

describe("JamCanvas remote scenes", () => {
  beforeEach(() => {
    canvasProps = null;
    updateScene.mockReset();
    refresh.mockReset();
  });

  it("applies a store update to the already-mounted Excalidraw scene without echoing it", () => {
    const changed = vi.fn<(elements: readonly JamElement[]) => void>();
    const store = createStore({
      elements: [],
      canEdit: true,
      canComment: true,
      annotated: [],
    });
    updateScene.mockImplementation(({ elements }) => {
      const onChange = canvasProps?.onChange as
        | ((next: readonly JamElement[], appState: Record<string, unknown>) => void)
        | undefined;
      onChange?.(elements, {
        activeTool: { type: "selection" },
        selectedElementIds: {},
        theme: "light",
        scrollX: 0,
        scrollY: 0,
        zoom: { value: 1 },
      });
    });
    render(createElement(JamCanvas, { store, options: options(changed) }));

    const revealed = [element("revealed-sticky")];
    act(() => {
      store.write({
        elements: revealed,
        canEdit: true,
        canComment: true,
        annotated: [],
      });
    });

    expect(updateScene).toHaveBeenCalledWith({ elements: revealed });
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("JamCanvas offsets", () => {
  beforeEach(() => {
    canvasProps = null;
    refresh.mockReset();
  });

  it("re-measures when an ancestor scrolls, not only the one Excalidraw watched", async () => {
    // Excalidraw binds detectScroll to the NEAREST scrollable ancestor at
    // mount; every other scrolling ancestor moves the canvas without telling
    // it, and the pointer maths then runs against stale offsets — the cursor
    // off by exactly the distance scrolled.
    const store = createStore({
      elements: [],
      canEdit: true,
      canComment: true,
      annotated: [],
    });
    render(
      createElement(JamCanvas, {
        store,
        options: options(() => undefined),
      }),
    );
    refresh.mockReset();

    await act(async () => {
      // Capture phase: a scroll inside any container reaches the window on
      // the way down, which is the only way to hear one that does not bubble.
      window.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => {
        requestAnimationFrame(() => {
          resolve(null);
        });
      });
    });

    expect(refresh).toHaveBeenCalled();
  });
});
