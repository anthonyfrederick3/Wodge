import type { Point } from "@board-kit/contracts";
import type { JamElement } from "./document.ts";

/**
 * Comment anchors: binding a thread to an element, and finding that element again.
 *
 * A comment names a NODE, never coordinates. Elements move, and a thread stored
 * by position would stay pinned to where a sticky used to be — a review of empty
 * canvas. So the anchor carries a `nodeId`, and the point is recomputed from the
 * live scene every time someone asks where the thread belongs.
 *
 * Resolution failing is a result, not an error. Excalidraw deletes by flagging,
 * and the index already drops tombstones; an anchor whose element is flagged or
 * gone resolves to `undefined`, which is how a thread becomes ORPHANED. The shell
 * renders orphaned threads specially — this module only decides, it never draws.
 */

/** What a comment binds to: the element, and where it was when the user asked. */
export interface CommentAnchor {
  readonly nodeId: string;
  readonly point: Point;
}

/**
 * Guards against a scene written by another client, where `x` typed `number` can
 * arrive as anything. A NaN point places a thread nowhere, and Infinity places it
 * confidently off every screen.
 */
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * Where an anchored element is NOW — or `undefined`, which means the thread is
 * orphaned.
 *
 * The element's top-left corner, resolved against the scene the caller holds at
 * this moment. Deliberately laxer than the index's whole-box rule: only the
 * coordinates the point carries are checked, because an element whose WIDTH is
 * garbage is still on the canvas, and orphaning its thread would detach a comment
 * from a shape the user can see.
 */
export const resolveAnchor = (
  elements: readonly JamElement[],
  nodeId: string,
): Point | undefined => {
  const element = elements.find((candidate) => candidate.id === nodeId);
  // Missing and tombstoned are the same answer: nothing on the canvas holds this
  // thread. A remote client that strips tombstones removes elements outright, so
  // both paths are how a deletion actually arrives.
  if (element === undefined || element.isDeleted === true) return undefined;
  if (!finite(element.x) || !finite(element.y)) return undefined;
  return { x: element.x, y: element.y };
};

/**
 * The anchor a comment on the current selection should bind to.
 *
 * The FIRST selected id that still resolves, in the order the selection was
 * reported — the first thing the user put in the selection is what they meant to
 * comment on, and scene order would silently re-aim the comment at whichever
 * selected shape sits lowest in the stack.
 *
 * Unresolvable ids are skipped rather than fatal: a peer's delete can race the
 * user's comment click, and giving up because the first selected element just
 * died would swallow the request while a live selected element is still there.
 * Anchoring to the tombstone instead would create a thread orphaned from birth.
 *
 * `undefined` with no surviving selection — an anchor invented from nothing would
 * pin the comment at coordinates that mean nothing.
 */
export const anchorFromSelection = (
  elements: readonly JamElement[],
  selectedIds: readonly string[],
): CommentAnchor | undefined => {
  for (const nodeId of selectedIds) {
    const point = resolveAnchor(elements, nodeId);
    if (point !== undefined) return { nodeId, point };
  }
  return undefined;
};
