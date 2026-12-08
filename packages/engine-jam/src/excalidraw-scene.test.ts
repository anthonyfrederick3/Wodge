import {
  canvasView,
  commentMarkers,
  sameIds,
  sceneChanged,
  selectedIds,
  toJamElements,
  uiOptionsFor,
} from "./excalidraw-scene.ts";

/**
 * The decisions the real canvas rests on.
 *
 * `mount.tsx` cannot be tested here — jsdom has no layout and Excalidraw needs
 * measurable dimensions — so everything with a judgement in it lives in the module
 * under test and only `createRoot` plus one element stays over there. These cases are
 * what stands in for a browser.
 */

describe("reducing Excalidraw's scene", () => {
  it("keeps the fields the engine indexes", () => {
    expect(
      toJamElements([{ id: "a", type: "rectangle", x: 1, y: 2, width: 3, height: 4 }]),
    ).toEqual([{ id: "a", type: "rectangle", x: 1, y: 2, width: 3, height: 4 }]);
  });

  it("carries deleted elements through, flag and all", () => {
    // A delete propagates as a FLAG. Stripped here, this client would send back a
    // scene with the element simply absent, and a peer that still holds it would
    // read that as no change — resurrecting what somebody deleted. The index
    // projection is what excludes them, because that is what search and anchoring
    // read.
    const scene = toJamElements([
      { id: "gone", type: "rectangle", x: 0, y: 0, width: 1, height: 1, isDeleted: true },
      { id: "here", type: "rectangle", x: 0, y: 0, width: 1, height: 1 },
    ]);
    expect(scene.map((e) => e.id)).toEqual(["gone", "here"]);
    expect(scene[0]?.isDeleted).toBe(true);
  });

  it("drops an element with no id", () => {
    // The id is what a comment anchors to; an element that cannot be referred to
    // cannot be one.
    expect(toJamElements([{ type: "rectangle", x: 0, y: 0, width: 1, height: 1 }])).toEqual([]);
    expect(toJamElements([{ id: "", type: "rectangle", x: 0, y: 0, width: 1, height: 1 }])).toEqual(
      [],
    );
  });

  it("normalises a well-formed binding and carries the rest verbatim", () => {
    // The document keeps what Excalidraw wrote, including `null` for an unbound end
    // and `{}` mid-drag. Reading them as "no binding" is the INDEX projection's job:
    // this layer is not entitled to decide that a field it does not understand was a
    // mistake.
    const [bound, loose] = toJamElements([
      {
        id: "bound",
        type: "arrow",
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        startBinding: { elementId: "a" },
        endBinding: { elementId: "b" },
      },
      { id: "loose", type: "arrow", x: 0, y: 0, width: 1, height: 1, startBinding: null },
    ]);
    expect(bound?.startBinding?.elementId).toBe("a");
    expect(bound?.endBinding?.elementId).toBe("b");
    expect(loose?.startBinding).toBeNull();
  });

  it("carries fields it does not understand", () => {
    // Rebuilding an element from its named fields would commit a scene stripped of
    // every stroke colour, font and point list — each edit flattening the board's
    // appearance — and would drop the versions reconciliation decides by.
    const [element] = toJamElements([
      {
        id: "a",
        type: "rectangle",
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        strokeColor: "#1e1e1e",
        roughness: 2,
        points: [[0, 0]],
        version: 7,
        versionNonce: 12345,
        index: "a1",
      },
    ]);
    expect(element).toMatchObject({
      strokeColor: "#1e1e1e",
      roughness: 2,
      version: 7,
      versionNonce: 12345,
      index: "a1",
    });
  });

  it("substitutes zero for a coordinate Excalidraw did not give", () => {
    // Not dropped here: the index projection is what refuses a box it cannot use,
    // and a missing coordinate at THIS layer is more often a partial element mid
    // drag than a corrupt one.
    const [element] = toJamElements([{ id: "a", type: "rectangle" }]);
    expect(element).toEqual({ id: "a", type: "rectangle", x: 0, y: 0, width: 0, height: 0 });
  });

  it("names an element whose type is missing", () => {
    const [element] = toJamElements([{ id: "a", x: 0, y: 0, width: 1, height: 1 }]);
    expect(element?.type).toBe("unknown");
  });
});

describe("deciding whether the document actually changed", () => {
  const scene = [{ id: "a", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }];

  it("ignores a callback that changed nothing", () => {
    // Excalidraw calls onChange for pointer moves, selection, scroll and zoom.
    // Forwarding those marks the board dirty and commits on every mouse move, so
    // the engine would write continuously while a user merely looked at a board.
    expect(sceneChanged(scene, [...scene])).toBe(false);
  });

  it("does not compare by reference", () => {
    // Excalidraw returns a fresh array every call, so a reference check reports
    // every event as a change — and an identity check none of them.
    const copied = scene.map((e) => ({ ...e }));
    expect(sceneChanged(scene, copied)).toBe(false);
  });

  it("sees a moved element", () => {
    expect(sceneChanged(scene, [{ ...scene[0]!, x: 1 }])).toBe(true);
  });

  it("sees a resized element", () => {
    expect(sceneChanged(scene, [{ ...scene[0]!, width: 11 }])).toBe(true);
  });

  it("sees an added or removed element", () => {
    expect(sceneChanged(scene, [...scene, { ...scene[0]!, id: "b" }])).toBe(true);
    expect(sceneChanged(scene, [])).toBe(true);
  });

  it("sees a rebound arrow", () => {
    // A connector's endpoints are the only structural information on a board, so a
    // rebind is a document change even though nothing moved.
    const arrow = [
      {
        id: "a",
        type: "arrow",
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        startBinding: { elementId: "x" },
      },
    ];
    expect(sceneChanged(arrow, [{ ...arrow[0]!, startBinding: { elementId: "y" } }])).toBe(true);
    // Unbound entirely — the key absent, which is what `toJamElements` produces.
    const unbound = { id: "a", type: "arrow", x: 0, y: 0, width: 1, height: 1 };
    expect(sceneChanged(arrow, [unbound])).toBe(true);
  });

  it("sees a deletion", () => {
    // The one that matters most: a delete is a FLAG TOGGLE, not a shortening, so the
    // array keeps its length. Missed here, deleting a shape looks like nothing
    // happened — never committed, and back on the next reload.
    expect(sceneChanged(scene, [{ ...scene[0]!, isDeleted: true }])).toBe(true);
  });

  it("sees a typed caption, a renamed frame and a relabelled edge", () => {
    // None of these move anything, and all of them are edits.
    expect(sceneChanged(scene, [{ ...scene[0]!, text: "hello" }])).toBe(true);
    expect(sceneChanged(scene, [{ ...scene[0]!, name: "Sprint 12" }])).toBe(true);
    expect(sceneChanged(scene, [{ ...scene[0]!, label: "depends on" }])).toBe(true);
  });

  it("sees a shape dragged into a frame, or text bound to a container", () => {
    expect(sceneChanged(scene, [{ ...scene[0]!, frameId: "f" }])).toBe(true);
    expect(sceneChanged(scene, [{ ...scene[0]!, containerId: "box" }])).toBe(true);
  });

  it("sees an edit to a field this module never names", () => {
    // The failure the change detector keeps having: the document grew to carry
    // everything Excalidraw holds, and a comparison over a fixed field list stopped
    // noticing most of it. Styling edits would be dropped and gone on reload.
    const styled = [
      { id: "a", type: "rectangle", x: 0, y: 0, width: 10, height: 10, strokeColor: "#000" },
    ];
    expect(sceneChanged(styled, [{ ...styled[0]!, strokeColor: "#f00" }])).toBe(true);
    expect(sceneChanged(styled, [{ ...styled[0]!, fontSize: 20 }])).toBe(true);
    expect(sceneChanged(styled, [{ ...styled[0]!, points: [[1, 1]] }])).toBe(true);
  });

  it("reads Excalidraw's own change counter when there is one", () => {
    // `version` is incremented on every change to an element, so it catches edits to
    // fields nothing here has to enumerate.
    const versioned = [
      { id: "a", type: "rectangle", x: 0, y: 0, width: 1, height: 1, version: 4, versionNonce: 9 },
    ];
    expect(sceneChanged(versioned, [{ ...versioned[0]!, version: 5 }])).toBe(true);
    expect(sceneChanged(versioned, [{ ...versioned[0]!, versionNonce: 10 }])).toBe(true);
    // And an unchanged element with a fresh object identity is still unchanged.
    expect(sceneChanged(versioned, [{ ...versioned[0]! }])).toBe(false);
  });

  it("sees a replaced element at the same position", () => {
    // Same length, same box, different element: a check on length and geometry alone
    // would call this unchanged and never commit the replacement.
    expect(sceneChanged(scene, [{ ...scene[0]!, id: "b" }])).toBe(true);
  });
});

describe("reading Excalidraw's selection", () => {
  it("lists only the ids marked selected", () => {
    expect(selectedIds({ selectedElementIds: { a: true, b: false, c: true } })).toEqual(["a", "c"]);
  });

  it("survives app state without a selection", () => {
    expect(selectedIds({})).toEqual([]);
    expect(selectedIds({ selectedElementIds: null })).toEqual([]);
  });
});

describe("deciding whether the selection changed", () => {
  it("ignores a callback that reselected the same elements", () => {
    // Excalidraw calls onChange for pointer movement, scrolling and zoom. Every one
    // of those carries the current selection, so an unfiltered forward re-renders
    // whatever the shell draws around a selection, continuously, while panning.
    expect(sameIds(["a", "b"], ["a", "b"])).toBe(true);
  });

  it("sees an added, removed or replaced element", () => {
    expect(sameIds(["a"], ["a", "b"])).toBe(false);
    expect(sameIds(["a", "b"], ["a"])).toBe(false);
    expect(sameIds(["a"], ["b"])).toBe(false);
  });

  it("treats an emptied selection as a change", () => {
    // Deselecting is what tells the shell to take its selection UI away.
    expect(sameIds(["a"], [])).toBe(false);
    expect(sameIds([], [])).toBe(true);
  });
});

describe("which of Excalidraw's own actions to offer", () => {
  it("never offers its file load or save", () => {
    // The board's title and lifecycle live in Matrix room state, and Excalidraw's
    // own save writes a local file nobody else in the room can see.
    for (const profile of ["desktop", "mobile"] as const) {
      for (const canEdit of [true, false]) {
        const { canvasActions } = uiOptionsFor(profile, canEdit);
        expect(canvasActions.loadScene).toBe(false);
        expect(canvasActions.saveToActiveFile).toBe(false);
        expect(canvasActions.export).toBe(false);
      }
    }
  });

  it("withholds the destructive actions from a reader", () => {
    const { canvasActions } = uiOptionsFor("desktop", false);
    expect(canvasActions.clearCanvas).toBe(false);
    expect(canvasActions.changeViewBackgroundColor).toBe(false);
  });

  it("keeps a reader's view controls", () => {
    // Read-only withholds what writes, not what looks.
    expect(uiOptionsFor("desktop", false).canvasActions.toggleTheme).toBe(true);
  });

  it("withholds the image export on mobile", () => {
    // It opens a picker over the canvas, which on a phone covers the board entirely.
    expect(uiOptionsFor("mobile", true).canvasActions.saveAsImage).toBe(false);
    expect(uiOptionsFor("desktop", true).canvasActions.saveAsImage).toBe(true);
  });
});

describe("comment markers over the canvas", () => {
  const shape = (id: string, x: number, y: number, width = 10, height = 10) => ({
    id,
    type: "rectangle",
    x,
    y,
    width,
    height,
  });

  it("places a marker on each annotated shape's top-right corner, in viewport pixels", () => {
    const spots = commentMarkers([shape("a", 100, 50, 40), shape("b", 0, 0)], ["a"], {
      scrollX: -20,
      scrollY: 10,
      zoom: 2,
    });
    // screen = (scene + scroll) * zoom, at (x + width, y).
    expect(spots).toEqual([{ nodeId: "a", left: (100 + 40 - 20) * 2, top: (50 + 10) * 2 }]);
  });

  it("marks nothing for deleted shapes or ids the scene never held", () => {
    const spots = commentMarkers(
      [{ ...shape("gone", 0, 0), isDeleted: true }, shape("here", 5, 5)],
      ["gone", "missing", "here"],
      { scrollX: 0, scrollY: 0, zoom: 1 },
    );
    expect(spots.map((s) => s.nodeId)).toEqual(["here"]);
  });

  it("reads the canvas's own transform out of its state report, refusing half of one", () => {
    expect(canvasView({ scrollX: 1, scrollY: 2, zoom: { value: 0.5 } })).toEqual({
      scrollX: 1,
      scrollY: 2,
      zoom: 0.5,
    });
    // A report without the numbers is "cannot say", never "assume identity" —
    // markers drawn under a guessed transform land on the wrong shapes.
    expect(canvasView({ zoom: { value: 1 } })).toBeNull();
    expect(canvasView({ scrollX: 1, scrollY: 2, zoom: {} })).toBeNull();
  });
});
