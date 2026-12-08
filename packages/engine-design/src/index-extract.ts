import type { BoardNode, BoardNodeKind, Point } from "@board-kit/contracts";
import type { DesignObject } from "./document.ts";

/**
 * Penpot shapes projected onto board-kit's `BoardNode`.
 *
 * One shape serves six features: search, comment anchoring, deep links,
 * thumbnails, cross-links and AI context. A shape missing from here is invisible
 * to all six, and one carrying the wrong kind misdescribes the board to an agent
 * reading it back — a wall of text reported as a wall of rectangles.
 *
 * Deliberately not Penpot's own types. These values cross a ClojureScript
 * boundary and are written by another process, so `type` and `selrect` are
 * claims; a library type would assert a shape nobody validated.
 */

/**
 * Penpot's page root, which every top-level shape names as its parent.
 *
 * Excluded from the index, and never a `parentId`: it is the page itself, not
 * something on it. Left in, every board would carry a node the size of the
 * canvas that a user can neither see nor select, and a comment could be anchored
 * to it.
 */
export const ROOT_FRAME_ID = "00000000-0000-0000-0000-000000000000";

/**
 * What a SHAPE can project to — everything except `connector`.
 *
 * Narrowed at the type level rather than by convention: on a Penpot page a
 * connector is never a shape. The only relationships are prototype links, which
 * are carried BY shapes and become connector nodes of their own, so a shape that
 * projected to `connector` would owe endpoints it has no way to name.
 */
type ShapeKind = Exclude<BoardNodeKind, "connector">;

/**
 * Penpot's shape types, mapped onto the kinds board-kit knows.
 *
 * Anything unlisted becomes a `shape`: a file written by a newer Penpot must
 * still be searchable and anchorable, and a node dropped for an unrecognised
 * type would take its comments with it.
 */
const KINDS: Record<string, ShapeKind> = {
  frame: "frame",
  group: "group",
  text: "text",
  image: "image",
  component: "component",
};

/** How much of a shape's own text stands in for a name. */
const NAME_LIMIT = 40;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * A single-line, bounded stand-in for a name.
 *
 * The full content still lands in `text`, which is what search reads. This is
 * for the places a node is listed rather than searched — a comment's "on
 * <name>", a deep link's label — where a whole paragraph is not a name.
 */
const asName = (text: string): string => {
  const firstLine = text.split("\n", 1)[0]?.trim() ?? "";
  return firstLine.length > NAME_LIMIT ? `${firstLine.slice(0, NAME_LIMIT - 1)}…` : firstLine;
};

/**
 * The words in a text shape, out of Penpot's content tree.
 *
 * Penpot does not store a string. It stores `root` → `paragraph-set` →
 * `paragraph` → leaves, each leaf carrying its own typography, so a heading
 * split across three fills is three leaves of one paragraph. Walked rather than
 * pattern-matched on the known depth, because the tree is a document format that
 * has grown before: an unrecognised wrapper must not silently empty the text out
 * of search.
 *
 * Leaves join with nothing (they are one line, broken only by styling) and
 * paragraphs join with a newline (they are separate lines, and running them
 * together invents words that are not on the board).
 */
export const textOf = (content: unknown): string | undefined => {
  const walk = (node: unknown): string => {
    if (typeof node !== "object" || node === null) return "";
    const record = node as { type?: unknown; text?: unknown; children?: unknown };
    const own = str(record.text);
    if (own !== undefined) return own;
    if (!Array.isArray(record.children)) return "";
    const parts = (record.children as unknown[]).map(walk);
    return parts.join(record.type === "paragraph-set" ? "\n" : "");
  };
  const text = walk(content).trim();
  return text === "" ? undefined : text;
};

/**
 * Whether this shape can carry a box at all.
 *
 * Comment anchoring and thumbnails both need one. A NaN box anchors nowhere, and
 * a zero substituted for a missing coordinate puts a comment confidently in the
 * wrong place.
 */
const boxOf = (
  object: DesignObject,
): { x: number; y: number; w: number; h: number } | undefined => {
  const selrect = object.selrect;
  if (
    typeof selrect === "object" &&
    selrect !== null &&
    finite(selrect.x) &&
    finite(selrect.y) &&
    finite(selrect.width) &&
    finite(selrect.height)
  ) {
    return { x: selrect.x, y: selrect.y, w: selrect.width, h: selrect.height };
  }
  // The loose fields are the fallback, not the source: Penpot keeps a shape's
  // real bounds in `selrect` (it accounts for rotation and stroke), and x/y are
  // what a hand-written or older payload carries.
  if (finite(object.x) && finite(object.y) && finite(object.width) && finite(object.height)) {
    return { x: object.x, y: object.y, w: object.width, h: object.height };
  }
  return undefined;
};

/**
 * The kind a shape projects to.
 *
 * A component INSTANCE wins over its own type: Penpot stores instances as frames
 * or groups carrying a `componentId`, and reporting one as a plain frame tells a
 * reader the board contains a copy of a layout when it contains a use of a
 * component — the difference between "somebody duplicated the header" and
 * "somebody used the header".
 */
const kindOf = (object: DesignObject): ShapeKind => {
  if (str(object.componentId) !== undefined) return "component";
  return KINDS[object.type] ?? "shape";
};

/**
 * The board's index.
 *
 * Shapes in document order, then the prototype links between them. Links come
 * last because they are not shapes and have no place in the stacking order — an
 * arbitrary position among the shapes would be a claim about the document that
 * the document does not make.
 */
export const projectIndex = (objects: readonly DesignObject[]): readonly BoardNode[] => {
  /**
   * Boxes FIRST, for the shapes that will actually be in the index — not merely
   * the ones present in the payload.
   *
   * A child points at its parent only if that parent is here, and a link is only
   * a link if both its ends are, so both questions need the whole set before any
   * node is built. Otherwise a shape dropped for an unusable box leaves children
   * naming a container no reader can find.
   */
  const boxes = new Map<string, { x: number; y: number; w: number; h: number }>();
  for (const object of objects) {
    const id = str(object.id);
    if (id === undefined || id === ROOT_FRAME_ID) continue;
    const bbox = boxOf(object);
    if (bbox !== undefined) boxes.set(id, bbox);
  }

  const names = new Map<string, string>();
  const nodes: BoardNode[] = [];
  for (const object of objects) {
    // The id is what a comment anchors to and what a link names. A shape that
    // cannot be referred to, or that has no usable box, cannot be a node.
    const nodeId = str(object.id);
    if (nodeId === undefined) continue;
    const bbox = boxes.get(nodeId);
    if (bbox === undefined) continue;

    const text = object.type === "text" ? textOf(object.content) : undefined;
    // Penpot names every shape ("Rectangle", "Board"), so the name is normally
    // its own. The text fallback is for a payload written without one.
    const name = str(object.name) ?? (text === undefined ? undefined : asName(text)) ?? object.type;
    names.set(nodeId, name);

    const parentId = str(object.parentId) ?? str(object.frameId);
    // Dangling and root parents are both dropped: a `parentId` naming the page
    // root describes containment in the page, which is true of everything and
    // therefore says nothing, and one naming a shape that is not in the index
    // describes a containment a reader cannot follow.
    const contained = parentId !== undefined && parentId !== ROOT_FRAME_ID && boxes.has(parentId);
    nodes.push({
      nodeId,
      name,
      kind: kindOf(object),
      bbox,
      ...(text === undefined ? {} : { text }),
      ...(contained ? { parentId } : {}),
    });
  }

  for (const object of objects) {
    const from = str(object.id);
    if (from === undefined) continue;
    const box = boxes.get(from);
    const interactions = object.interactions;
    if (box === undefined || !Array.isArray(interactions)) continue;
    interactions.forEach((interaction: unknown, position: number) => {
      if (typeof interaction !== "object" || interaction === null) return;
      const link = interaction as { actionType?: unknown; destination?: unknown };
      const to = str(link.destination);
      // BOTH ends, or it is not a connector — the rule board-kit's own suite
      // checks. A link to a frame that is not in the index (deleted, or on
      // another page) tells a reader that a relationship exists without saying
      // what it relates, so it is dropped rather than reported half-formed.
      if (to === undefined || !boxes.has(to)) return;
      const action = str(link.actionType);
      nodes.push({
        // Derived from its source and its position on that shape, so the same
        // document always projects the same id: a comment or a cross-link
        // anchored to a prototype link must survive a reload.
        nodeId: `${from}:link:${String(position)}`,
        name: `${names.get(from) ?? from} → ${names.get(to) ?? to}`,
        kind: "connector",
        // The link lives where the user clicks it: on the source shape.
        bbox: box,
        from,
        to,
        ...(action === undefined ? {} : { text: action }),
      });
    });
  }

  return nodes;
};

/**
 * Where an anchored node is NOW — or `undefined`, which means the thread is
 * orphaned.
 *
 * The node's top-left corner, resolved against the index the caller holds at
 * this moment, never a stored coordinate: shapes move, and a thread pinned to a
 * position would stay where the shape used to be — a review of empty canvas.
 */
export const resolveAnchor = (nodes: readonly BoardNode[], nodeId: string): Point | undefined => {
  const node = nodes.find((candidate) => candidate.nodeId === nodeId);
  if (node === undefined) return undefined;
  return { x: node.bbox.x, y: node.bbox.y };
};
