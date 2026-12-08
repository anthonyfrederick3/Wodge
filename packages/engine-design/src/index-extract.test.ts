import type { DesignObject } from "./document.ts";
import { projectIndex, resolveAnchor, ROOT_FRAME_ID, textOf } from "./index-extract.ts";
import { FIXTURE_OBJECTS } from "./test-doubles.ts";

/**
 * The projection, which is where a design board becomes readable.
 *
 * Six features read these nodes — search, comment anchoring, deep links,
 * thumbnails, cross-links and AI context — and all six fail quietly when it is
 * wrong: the board still renders, and only the index lies.
 */

const box = { x: 0, y: 0, width: 10, height: 10 };

describe("what reaches the index", () => {
  it("leaves the page root frame out", () => {
    // Every top-level shape names it as a parent, and it is the page itself
    // rather than something on it. Left in, every board carries a node the size
    // of the canvas that a user can neither see nor select — and a comment could
    // be anchored to it.
    const nodes = projectIndex(FIXTURE_OBJECTS);
    expect(nodes.map((n) => n.nodeId)).not.toContain(ROOT_FRAME_ID);
    expect(nodes.length).toBeGreaterThan(0);
  });

  it("never reports the page root as a parent", () => {
    // Containment in the page is true of everything and therefore says nothing.
    const nodes = projectIndex(FIXTURE_OBJECTS);
    const home = nodes.find((n) => n.nodeId === "frame-home");
    expect(home).toBeDefined();
    expect(home).not.toHaveProperty("parentId");
  });

  it("keeps a parent that is actually in the index", () => {
    const nodes = projectIndex(FIXTURE_OBJECTS);
    expect(nodes.find((n) => n.nodeId === "rect-cta")?.parentId).toBe("frame-home");
  });

  it("drops a shape with no usable box, and the parent link naming it", () => {
    // A NaN box anchors nowhere, and a zero substituted for a missing coordinate
    // puts a comment confidently in the wrong place. The child stays — it is
    // still on the canvas — but its `parentId` would name something no reader
    // can find.
    const objects: DesignObject[] = [
      { id: "ghost", type: "frame", name: "Ghost" },
      { id: "child", type: "rect", name: "Child", parentId: "ghost", selrect: box },
    ];
    const nodes = projectIndex(objects);
    expect(nodes.map((n) => n.nodeId)).toEqual(["child"]);
    expect(nodes[0]).not.toHaveProperty("parentId");
  });

  it("prefers Penpot's own selrect over loose coordinates", () => {
    // `selrect` is the real bounds — it accounts for rotation and stroke — and
    // the loose fields are what a hand-written or older payload carries.
    const nodes = projectIndex([
      {
        id: "s",
        type: "rect",
        selrect: { x: 5, y: 6, width: 7, height: 8 },
        x: 0,
        y: 0,
        width: 1,
        height: 1,
      },
    ]);
    expect(nodes[0]?.bbox).toEqual({ x: 5, y: 6, w: 7, h: 8 });
  });

  it("falls back to loose coordinates when there is no selrect", () => {
    const nodes = projectIndex([{ id: "s", type: "rect", x: 1, y: 2, width: 3, height: 4 }]);
    expect(nodes[0]?.bbox).toEqual({ x: 1, y: 2, w: 3, h: 4 });
  });
});

describe("what a node is called and what it says", () => {
  it("reads a text shape's words out of Penpot's content tree", () => {
    // Penpot stores no string: leaves carry their own typography, so a heading
    // split across two fills is two leaves of one paragraph. Joining them with
    // anything would invent words the board does not have.
    const nodes = projectIndex(FIXTURE_OBJECTS);
    expect(nodes.find((n) => n.nodeId === "text-title")?.text).toBe("Sign in");
  });

  it("keeps paragraphs on separate lines", () => {
    expect(
      textOf({
        type: "root",
        children: [
          {
            type: "paragraph-set",
            children: [
              { type: "paragraph", children: [{ text: "one" }] },
              { type: "paragraph", children: [{ text: "two" }] },
            ],
          },
        ],
      }),
    ).toBe("one\ntwo");
  });

  it("survives a content tree it does not recognise", () => {
    // The tree is a document format that has grown before. An unrecognised
    // wrapper must not silently empty the text out of search.
    expect(
      textOf({ type: "root", children: [{ type: "future-block", children: [{ text: "hi" }] }] }),
    ).toBe("hi");
    expect(textOf(undefined)).toBeUndefined();
    expect(textOf({ type: "root", children: [] })).toBeUndefined();
  });

  it("borrows a name from its own words when the payload has none", () => {
    const nodes = projectIndex([
      {
        id: "t",
        type: "text",
        selrect: box,
        content: {
          type: "root",
          children: [{ type: "paragraph", children: [{ text: "Untitled note" }] }],
        },
      },
    ]);
    expect(nodes[0]?.name).toBe("Untitled note");
  });

  it("falls back to the shape's type when there is neither a name nor words", () => {
    expect(projectIndex([{ id: "r", type: "rect", selrect: box }])[0]?.name).toBe("rect");
  });

  it("reports a component instance as a component, whatever it is made of", () => {
    // Penpot stores instances as frames or groups carrying a component id.
    // Reporting one as a plain frame tells a reader the board holds a copy of a
    // layout when it holds a USE of a component.
    const nodes = projectIndex([
      { id: "i", type: "frame", name: "Header", selrect: box, componentId: "component-9" },
    ]);
    expect(nodes[0]?.kind).toBe("component");
  });
});

describe("prototype links", () => {
  it("projects a link as a connector carrying both ends", () => {
    // The only relationship a Penpot page holds. Without it an agent reading the
    // board sees screens and no flow between them.
    const nodes = projectIndex(FIXTURE_OBJECTS);
    const connector = nodes.find((n) => n.kind === "connector");
    expect(connector).toBeDefined();
    expect(connector).toMatchObject({ from: "rect-cta", to: "frame-detail" });
  });

  it("drops a link whose destination is not in the index", () => {
    // A relationship whose other end cannot be found tells a reader that
    // something is related to something, which is worse than silence.
    const nodes = projectIndex([
      {
        id: "cta",
        type: "rect",
        selrect: box,
        interactions: [{ actionType: "navigate", destination: "deleted-frame" }],
      },
    ]);
    expect(nodes.some((n) => n.kind === "connector")).toBe(false);
  });

  it("gives a link a stable id derived from its source", () => {
    // A comment or a cross-link anchored to a prototype link has to survive a
    // reload; an invented id would orphan it on the next load.
    const first = projectIndex(FIXTURE_OBJECTS).find((n) => n.kind === "connector");
    const second = projectIndex(FIXTURE_OBJECTS).find((n) => n.kind === "connector");
    expect(first?.nodeId).toBe(second?.nodeId);
    expect(first?.nodeId).toContain("rect-cta");
  });
});

describe("anchoring", () => {
  it("resolves a node's current top-left corner", () => {
    const nodes = projectIndex(FIXTURE_OBJECTS);
    expect(resolveAnchor(nodes, "rect-cta")).toEqual({ x: 24, y: 220 });
  });

  it("resolves nothing for a node that is no longer on the board", () => {
    // Orphaning is a result, not an error: the shell renders orphaned threads
    // specially, and an invented point would pin one to empty canvas.
    expect(resolveAnchor(projectIndex(FIXTURE_OBJECTS), "gone")).toBeUndefined();
  });
});
