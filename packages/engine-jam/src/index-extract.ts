import type { BoardNode, BoardNodeKind } from "@board-kit/contracts";
import type { JamElement } from "./document.ts";

/**
 * Excalidraw elements projected onto board-kit's `BoardNode`.
 *
 * One shape serves six features: search, comment anchoring, deep links,
 * thumbnails, cross-links and AI context. An element missing from here is
 * invisible to all six, and one carrying the wrong kind misdescribes the board to
 * an agent reading it back — a diagram of captions reported as a wall of notes.
 *
 * Deliberately not Excalidraw's own types. The scene arrives over a socket written
 * by other clients, so every field is untrusted; a library type would assert a
 * shape nobody validated.
 */

/** Excalidraw's arrow and line types, the only ones that carry endpoint bindings. */
const CONNECTOR_TYPES = new Set(["arrow", "line"]);

/**
 * Excalidraw's element types, mapped onto the kinds board-kit knows.
 *
 * Anything unlisted becomes a `shape`: a board drawn by a newer Excalidraw must
 * still be searchable and anchorable, and a node dropped for an unrecognised type
 * would take its comments with it.
 */
const KINDS: Record<string, BoardNodeKind> = {
  text: "text",
  image: "image",
  frame: "frame",
  magicframe: "frame",
  embeddable: "image",
  iframe: "image",
};

/** How much of an element's own text stands in for a name. */
const NAME_LIMIT = 40;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * A single-line, bounded stand-in for a name.
 *
 * The full content still lands in `text`, which is what search reads. This is for
 * the places a node is listed rather than searched — a comment's "on <name>", a
 * deep link's label — where a whole sticky note is not a name.
 */
const asName = (text: string): string => {
  const firstLine = text.split("\n", 1)[0]?.trim() ?? "";
  return firstLine.length > NAME_LIMIT ? `${firstLine.slice(0, NAME_LIMIT - 1)}…` : firstLine;
};

const bindingId = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  return str((value as { elementId?: unknown }).elementId);
};

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * Whether this element can carry a box at all.
 *
 * Comment anchoring and thumbnails both need one. A NaN box anchors nowhere, and a
 * zero substituted for a missing coordinate puts a comment confidently in the wrong
 * place.
 */
const hasBox = (element: JamElement): boolean =>
  finite(element.x) && finite(element.y) && finite(element.width) && finite(element.height);

/**
 * Text bound INTO a container, by the id of the container it belongs to.
 *
 * Excalidraw stores a sticky's caption and an arrow's label the same way: as a
 * separate text element pointing at its container. Left as nodes of their own they
 * would double every labelled shape in the index — one entry for the shape, one for
 * its own words, at overlapping coordinates — and an agent reading that back would
 * see twice the board it drew.
 *
 * Tombstoned text is excluded by the caller before this runs, so a deleted caption
 * cannot label a live shape.
 */
const boundText = (elements: readonly JamElement[]): Map<string, string> => {
  const byContainer = new Map<string, string>();
  for (const element of elements) {
    if (element.type !== "text") continue;
    const container = str(element.containerId);
    const text = str(element.text);
    if (container === undefined || text === undefined) continue;
    const existing = byContainer.get(container);
    // Joined rather than replaced: Excalidraw binds one text per container today,
    // but a scene written by another client is not obliged to, and silently keeping
    // only the last would drop words from what search reads.
    byContainer.set(container, existing === undefined ? text : `${existing}\n${text}`);
  }
  return byContainer;
};

/**
 * The kind an element projects to.
 *
 * A container carrying text is a `sticky`; a standalone text element is `text`.
 * Both kinds exist for a reason: collapsing captions into stickies tells an agent
 * the board is covered in notes when it is covered in labels, and it would read
 * back a diagram it never drew.
 */
const kindOf = (element: JamElement, hasBoundText: boolean): BoardNodeKind => {
  const known = KINDS[element.type];
  if (known !== undefined) return known;
  if (CONNECTOR_TYPES.has(element.type)) return "shape";
  return hasBoundText ? "sticky" : "shape";
};

/**
 * The board's index.
 *
 * Order follows the scene, so a caller lists nodes in the order the document holds
 * them rather than an order this function invented.
 */
export const extractIndex = (elements: readonly JamElement[]): readonly BoardNode[] => {
  // Tombstones first, and for everything: Excalidraw deletes by flagging rather than
  // removing, so a deleted sticky left in the index is a deletion the user watched
  // fail — still searchable, still anchorable, invisible on the canvas.
  const live = elements.filter((element) => element.isDeleted !== true);
  const labels = boundText(live);

  /**
   * Ids of elements that will actually BE in the index — not merely the ones that
   * are not deleted.
   *
   * The difference matters twice. A caption is absorbed into its container only if
   * that container is here to absorb it, so a container dropped for an unusable box
   * would otherwise swallow its own words and take them out of search. And a child
   * points at its frame only if the frame is here, so a `parentId` cannot name
   * something a reader will not find.
   */
  const indexableIds = new Set<string>();
  for (const element of live) {
    const id = str(element.id);
    if (id !== undefined && hasBox(element)) indexableIds.add(id);
  }

  const nodes: BoardNode[] = [];
  for (const element of live) {
    const nodeId = str(element.id);
    // The id is what a comment anchors to and what a connector names. An element
    // that cannot be referred to cannot be a node.
    if (nodeId === undefined) continue;

    const container = str(element.containerId);
    // Absorbed into its container above — but only if that container is still here.
    // A caption whose container was deleted separately would otherwise vanish from
    // the index while remaining on the canvas.
    if (element.type === "text" && container !== undefined && indexableIds.has(container)) {
      continue;
    }

    if (!hasBox(element)) continue;
    const bbox = { x: element.x, y: element.y, w: element.width, h: element.height };

    const bound = labels.get(nodeId);
    const own = element.type === "text" ? str(element.text) : undefined;
    // `label` is what other clients and older scenes use for an edge caption.
    const label = str(element.label);
    const text = bound ?? own ?? label;

    // Frames name themselves; everything else borrows a name from its own words.
    const named = str(element.name) ?? (text === undefined ? undefined : asName(text));
    const parentId = str(element.frameId);

    const base = {
      nodeId,
      name: named === undefined || named === "" ? element.type : named,
      bbox,
      ...(text === undefined ? {} : { text }),
      // A frame's children point at it, so a reader can tell which region of a board
      // a node belongs to without doing geometry. Dangling parents are dropped: a
      // parentId naming a frame that is gone describes a containment that is not
      // there, and a reader following it finds nothing.
      ...(parentId === undefined || !indexableIds.has(parentId) ? {} : { parentId }),
    };

    if (CONNECTOR_TYPES.has(element.type)) {
      const from = bindingId(element.startBinding);
      const to = bindingId(element.endBinding);
      // BOTH endpoints, or it is not a connector. A connector carries the only
      // structural information on a board: without them an agent sees that a
      // relationship exists but not what it relates, so it could not reconstruct the
      // graph it had just drawn. An unbound arrow is reported as the drawn line it
      // actually is.
      if (from !== undefined && to !== undefined) {
        nodes.push({ ...base, kind: "connector", from, to });
        continue;
      }
      nodes.push({ ...base, kind: "shape" });
      continue;
    }

    const kind = kindOf(element, bound !== undefined);
    nodes.push({ ...base, kind: kind === "connector" ? "shape" : kind });
  }
  return nodes;
};
