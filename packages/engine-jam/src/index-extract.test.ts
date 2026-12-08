import type { JamElement } from "./document.ts";
import { extractIndex } from "./index-extract.ts";

/**
 * The board as everything except the canvas sees it.
 *
 * Search, comment anchoring, deep links, thumbnails, cross-links and AI context all
 * read this one projection, so a wrong kind is not a cosmetic error: it misdescribes
 * the board to an agent reading back what it drew.
 */

const el = (element: Partial<JamElement> & { id: string; type: string }): JamElement => ({
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  ...element,
});

const byId = (nodes: readonly { nodeId: string }[]): string[] => nodes.map((n) => n.nodeId);

describe("what stays out of the index", () => {
  it("omits deleted elements", () => {
    // Excalidraw tombstones rather than removing, so a deleted sticky left here is a
    // deletion the user watched fail — still searchable, still comment-anchorable,
    // invisible on the canvas.
    expect(
      byId(
        extractIndex([
          el({ id: "gone", type: "rectangle", isDeleted: true }),
          el({ id: "here", type: "rectangle" }),
        ]),
      ),
    ).toEqual(["here"]);
  });

  it("omits a deleted frame's children from its containment, not from the board", () => {
    // The child is still on the canvas; what is gone is the frame around it. A
    // parentId naming a frame that no longer exists describes a containment that is
    // not there, and a reader following it finds nothing.
    const [child] = extractIndex([
      el({ id: "frame", type: "frame", isDeleted: true }),
      el({ id: "child", type: "rectangle", frameId: "frame" }),
    ]);
    expect(child?.nodeId).toBe("child");
    expect(child?.parentId).toBeUndefined();
  });

  it("does not let a deleted caption label a live shape", () => {
    // The words are gone from the canvas, so they must be gone from search.
    const [shape] = extractIndex([
      el({ id: "box", type: "rectangle" }),
      el({ id: "cap", type: "text", text: "removed", containerId: "box", isDeleted: true }),
    ]);
    expect(shape?.text).toBeUndefined();
    expect(shape?.kind).toBe("shape");
  });

  it("keeps a caption whose container is unusable, not just deleted", () => {
    // The container is dropped for a box nothing can anchor to. Treated as present
    // anyway, it would absorb its own caption and take those words out of search
    // while they are still on the canvas.
    const nodes = extractIndex([
      el({ id: "box", type: "rectangle", width: Number.NaN }),
      el({ id: "cap", type: "text", text: "still here", containerId: "box" }),
    ]);
    expect(nodes).toMatchObject([{ nodeId: "cap", kind: "text", text: "still here" }]);
  });

  it("does not point a child at a frame that is not in the index", () => {
    // Same rule as a deleted frame: a parentId a reader cannot resolve describes a
    // containment that is not there.
    const [child] = extractIndex([
      el({ id: "f", type: "frame", height: Number.NaN }),
      el({ id: "child", type: "rectangle", frameId: "f" }),
    ]);
    expect(child?.nodeId).toBe("child");
    expect(child?.parentId).toBeUndefined();
  });

  it("omits an element with no id", () => {
    // The id is what a comment anchors to and what a connector names.
    expect(extractIndex([el({ id: "", type: "rectangle" })])).toEqual([]);
  });

  it("omits an element whose box cannot anchor anything", () => {
    // A NaN box anchors a comment nowhere, and a zero substituted for a missing
    // coordinate puts it confidently in the wrong place.
    expect(
      byId(
        extractIndex([
          el({ id: "nan", type: "rectangle", x: Number.NaN }),
          el({ id: "infinite", type: "rectangle", width: Number.POSITIVE_INFINITY }),
          el({ id: "fine", type: "rectangle" }),
        ]),
      ),
    ).toEqual(["fine"]);
  });
});

describe("text, and the difference between a caption and a note", () => {
  it("makes a standalone text element a text node carrying its content", () => {
    const [node] = extractIndex([el({ id: "t", type: "text", text: "Kickoff agenda" })]);
    expect(node).toMatchObject({ kind: "text", text: "Kickoff agenda" });
  });

  it("makes a shape with bound text a sticky carrying it", () => {
    // Both kinds exist for a reason: collapsing captions into stickies tells an
    // agent the board is covered in notes when it is covered in labels, and it
    // would read back a diagram it never drew.
    const nodes = extractIndex([
      el({ id: "box", type: "rectangle" }),
      el({ id: "cap", type: "text", text: "Ship it", containerId: "box" }),
    ]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ nodeId: "box", kind: "sticky", text: "Ship it" });
  });

  it("does not list bound text twice", () => {
    // One entry for the shape and one for its own words, at overlapping
    // coordinates, is twice the board an agent actually drew.
    expect(
      byId(
        extractIndex([
          el({ id: "box", type: "rectangle" }),
          el({ id: "cap", type: "text", text: "Ship it", containerId: "box" }),
        ]),
      ),
    ).toEqual(["box"]);
  });

  it("keeps a caption whose container is gone", () => {
    // It is still on the canvas. Absorbed into nothing, it would vanish from search
    // while remaining visible.
    const nodes = extractIndex([el({ id: "cap", type: "text", text: "orphan", containerId: "x" })]);
    expect(nodes).toMatchObject([{ nodeId: "cap", kind: "text", text: "orphan" }]);
  });

  it("puts an edge label in text, so it is searchable", () => {
    const [edge] = extractIndex([
      el({
        id: "e",
        type: "arrow",
        startBinding: { elementId: "a" },
        endBinding: { elementId: "b" },
        label: "depends on",
      }),
      el({ id: "a", type: "rectangle" }),
      el({ id: "b", type: "rectangle" }),
    ]);
    expect(edge).toMatchObject({ kind: "connector", text: "depends on" });
  });

  it("puts an arrow's bound caption in text too", () => {
    // Excalidraw stores an edge label the same way it stores a sticky's: as a text
    // element pointing at its container.
    const [edge] = extractIndex([
      el({
        id: "e",
        type: "arrow",
        startBinding: { elementId: "a" },
        endBinding: { elementId: "b" },
      }),
      el({ id: "cap", type: "text", text: "calls", containerId: "e" }),
      el({ id: "a", type: "rectangle" }),
      el({ id: "b", type: "rectangle" }),
    ]);
    expect(edge).toMatchObject({ kind: "connector", text: "calls" });
  });

  it("keeps every bound text when a container carries more than one", () => {
    // Excalidraw binds one today, but a scene written by another client is not
    // obliged to, and keeping only the last would drop words from search.
    const [node] = extractIndex([
      el({ id: "box", type: "rectangle" }),
      el({ id: "a", type: "text", text: "first", containerId: "box" }),
      el({ id: "b", type: "text", text: "second", containerId: "box" }),
    ]);
    expect(node?.text).toBe("first\nsecond");
  });

  it("names a node from its own words, on one line and bounded", () => {
    // The full content is still in `text`, which is what search reads. A name is for
    // where a node is listed — a comment's "on <name>" — and a whole sticky is not
    // one.
    const [node] = extractIndex([
      el({ id: "t", type: "text", text: `${"x".repeat(80)}\nsecond line` }),
    ]);
    expect(node?.name).toHaveLength(40);
    expect(node?.name.endsWith("…")).toBe(true);
    expect(node?.text).toContain("second line");
  });

  it("falls back to the element type when there are no words", () => {
    expect(extractIndex([el({ id: "r", type: "rectangle" })])[0]?.name).toBe("rectangle");
  });
});

describe("structure: connectors and frames", () => {
  it("makes a bound arrow a connector carrying both endpoints", () => {
    // A connector carries the only structural information on a board. Mapped to a
    // shape, an agent sees a line but not what it joins, so it could not reconstruct
    // the graph it just drew.
    const [edge] = extractIndex([
      el({
        id: "e",
        type: "arrow",
        startBinding: { elementId: "a" },
        endBinding: { elementId: "b" },
      }),
      el({ id: "a", type: "rectangle" }),
      el({ id: "b", type: "rectangle" }),
    ]);
    expect(edge).toMatchObject({ kind: "connector", from: "a", to: "b" });
  });

  it("makes an arrow bound at one end a shape", () => {
    // The union requires both endpoints, and a connector without them says a
    // relationship exists without saying what it relates.
    for (const partial of [
      { startBinding: { elementId: "a" } },
      { endBinding: { elementId: "b" } },
      {},
      { startBinding: null, endBinding: null },
    ]) {
      const [node] = extractIndex([el({ id: "e", type: "arrow", ...partial })]);
      expect(node?.kind).toBe("shape");
    }
  });

  it("treats a bound line as a connector too", () => {
    const [node] = extractIndex([
      el({
        id: "l",
        type: "line",
        startBinding: { elementId: "a" },
        endBinding: { elementId: "b" },
      }),
    ]);
    expect(node?.kind).toBe("connector");
  });

  it("makes a frame a frame, and points its children at it", () => {
    const nodes = extractIndex([
      el({ id: "f", type: "frame", name: "Sprint 12" }),
      el({ id: "inside", type: "rectangle", frameId: "f" }),
      el({ id: "outside", type: "rectangle" }),
    ]);
    expect(nodes[0]).toMatchObject({ kind: "frame", name: "Sprint 12" });
    expect(nodes[1]?.parentId).toBe("f");
    // Told without doing geometry: a reader should not have to intersect boxes to
    // learn which region of a board a node belongs to.
    expect(nodes[2]?.parentId).toBeUndefined();
  });

  it("keeps a frame's own name over its contents", () => {
    expect(extractIndex([el({ id: "f", type: "frame", name: "Retro" })])[0]?.name).toBe("Retro");
  });
});

describe("kinds", () => {
  it("maps the element types board-kit knows about", () => {
    const nodes = extractIndex([
      el({ id: "img", type: "image" }),
      el({ id: "frame", type: "frame" }),
      el({ id: "magic", type: "magicframe" }),
      el({ id: "rect", type: "rectangle" }),
      el({ id: "ellipse", type: "ellipse" }),
      el({ id: "embed", type: "embeddable" }),
    ]);
    expect(nodes.map((n) => n.kind)).toEqual([
      "image",
      "frame",
      "frame",
      "shape",
      "shape",
      "image",
    ]);
  });

  it("keeps an element of an unrecognised type as a shape", () => {
    // A board drawn by a newer Excalidraw must stay searchable and anchorable. A
    // node dropped for an unknown type takes its comments with it.
    const [node] = extractIndex([el({ id: "new", type: "somethingNewer" })]);
    expect(node).toMatchObject({ nodeId: "new", kind: "shape", name: "somethingNewer" });
  });

  it("gives every node a box", () => {
    // Comment anchoring and thumbnails both need one; a node without it is
    // unanchorable.
    for (const node of extractIndex([
      el({ id: "a", type: "rectangle", x: 1, y: 2, width: 3, height: 4 }),
      el({ id: "b", type: "text", text: "hi" }),
      el({ id: "c", type: "frame" }),
    ])) {
      // Field by field rather than `expect.any` in an object literal: those are
      // typed `any`, and this repo forbids unsafe assignment — a matcher that
      // launders types is a poor fit for a test whose job is policing a shape.
      expect(typeof node.bbox.x).toBe("number");
      expect(typeof node.bbox.y).toBe("number");
      expect(typeof node.bbox.w).toBe("number");
      expect(typeof node.bbox.h).toBe("number");
    }
  });

  it("lists nodes in the order the scene holds them", () => {
    expect(
      byId(
        extractIndex([
          el({ id: "first", type: "rectangle" }),
          el({ id: "second", type: "ellipse" }),
          el({ id: "third", type: "text", text: "x" }),
        ]),
      ),
    ).toEqual(["first", "second", "third"]);
  });
});
