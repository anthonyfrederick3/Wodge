/**
 * The relay's merge — the same rules as the client's, from the same vectors.
 *
 * A SEPARATE implementation on purpose. The client merges scenes it receives from
 * the relay; the relay merges updates it receives from clients. If the two ever
 * disagree, every round trip through the relay shifts the board a little, and the
 * shift is silent — each side believes it applied the rules. The defence is not
 * sharing code (the client is a browser bundle, this is a Node service) but sharing
 * VECTORS: `vectors/reconcile.json` is read by both test suites, with the same
 * asserted count, so a rule change that lands on one side fails loudly on the other.
 *
 * Two decisions, kept apart because only one is order-free:
 * - which copy of each element survives — commutative and idempotent;
 * - what order survivors sit in — z-order, decided by the elements' own fractional
 *   indices and never by their ids. An implementation that satisfied commutativity
 *   by sorting on id would converge on a board nobody drew.
 */

/** The fields the merge reads. Everything else rides along with the winner. */
export interface SceneElement {
  readonly id: string;
  readonly version?: number;
  readonly versionNonce?: number;
  readonly index?: string | null;
  readonly isDeleted?: boolean;
  readonly [field: string]: unknown;
}

const versionOf = (element: SceneElement): number =>
  typeof element.version === "number" && Number.isFinite(element.version) ? element.version : 0;

const nonceOf = (element: SceneElement): number =>
  typeof element.versionNonce === "number" && Number.isFinite(element.versionNonce)
    ? element.versionNonce
    : 0;

/**
 * Whether `candidate` replaces `held`.
 *
 * Excalidraw's documented rule: higher `version` — the count of changes made to the
 * element — wins; on a tie, the LOWER `versionNonce`. The tie is the only case two
 * clients can disagree about while both believing they are right, so it takes a rule
 * rather than a preference, and the rule must match the client's exactly.
 *
 * Tombstones get no special case. An element deleted at version 3 defeats a live
 * copy at version 2 (that is how a delete propagates through a peer that has not
 * seen it) and loses to a live copy at version 4 (that is how undo works). A merge
 * that treated deletion as final would make undo impossible; one that treated
 * liveness as preferred would resurrect everything anyone deleted.
 */
const replaces = (held: SceneElement, candidate: SceneElement): boolean => {
  if (versionOf(candidate) !== versionOf(held)) return versionOf(candidate) > versionOf(held);
  return nonceOf(candidate) < nonceOf(held);
};

/**
 * Merge `incoming` into `local`, returning whole winning elements in z-order.
 *
 * Every survivor is ONE of the inputs, never a blend: a merge that took newer
 * geometry and newer text from different copies would produce an element neither
 * client holds, most often during exactly the simultaneous editing this exists for.
 *
 * Winning tombstones are KEPT. Dropping them returns a scene where the element is
 * merely absent, and the next peer still holding a live copy reads that as "no
 * change" and brings it back.
 */
export const reconcile = (
  local: readonly SceneElement[],
  incoming: readonly SceneElement[],
): readonly SceneElement[] => {
  const winners = new Map<string, SceneElement>();
  for (const element of local) winners.set(element.id, element);
  for (const element of incoming) {
    const held = winners.get(element.id);
    if (held === undefined || replaces(held, element)) winners.set(element.id, element);
  }

  // Ordering, separately. Placed elements sort by their fractional index — the
  // field Excalidraw keeps in sync with array position, so both sides converge on
  // the user's stacking without either of them inventing one. Unplaced elements
  // (no index yet) go last in the order they were seen: there is nothing to order
  // them by, and inventing a position is how a merge quietly restacks a board.
  const placed: { readonly element: SceneElement; readonly index: string }[] = [];
  const unplaced: SceneElement[] = [];
  for (const element of winners.values()) {
    if (typeof element.index === "string" && element.index !== "") {
      placed.push({ element, index: element.index });
    } else {
      unplaced.push(element);
    }
  }
  placed.sort((a, b) => {
    if (a.index === b.index) {
      // Two elements claiming one slot: the document has failed to say which comes
      // first, so break by id — the one tiebreak both sides compute identically.
      return a.element.id < b.element.id ? -1 : a.element.id > b.element.id ? 1 : 0;
    }
    return a.index < b.index ? -1 : 1;
  });
  return [...placed.map((entry) => entry.element), ...unplaced];
};
