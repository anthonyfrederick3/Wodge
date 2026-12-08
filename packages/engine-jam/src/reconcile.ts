import type { JamElement } from "./document.ts";

/**
 * Merging two copies of a scene.
 *
 * Two clients edit the same board and each ends up holding a version of it. Neither
 * is authoritative and neither can ask the other to wait, so the merge has to be a
 * FUNCTION of the two inputs — one that both sides compute independently and agree
 * on, or the boards silently drift apart and nobody finds out until somebody says
 * "that's not what I drew".
 *
 * Split deliberately into two decisions, because they are different questions and
 * only one of them is order-free:
 *
 * - **Which copy of each element survives.** Commutative and idempotent, and the
 *   property two clients receiving updates in different orders depend on.
 * - **What order the surviving elements sit in.** Z-order, which the user chose by
 *   stacking things. It is decided by the elements' own fractional indices, never
 *   by their ids — an implementation that satisfied "commutative" by sorting on id
 *   would converge beautifully on a board nobody drew.
 */

/** The fields the merge reads. Everything else travels with the winner untouched. */
interface Versioned {
  readonly id: string;
  readonly version?: number;
  readonly versionNonce?: number;
  readonly index?: string | null;
}

const versionOf = (element: Versioned): number =>
  typeof element.version === "number" && Number.isFinite(element.version) ? element.version : 0;

const nonceOf = (element: Versioned): number =>
  typeof element.versionNonce === "number" && Number.isFinite(element.versionNonce)
    ? element.versionNonce
    : 0;

/**
 * Which of two copies of one element wins.
 *
 * Excalidraw's own documented rule: the higher `version` — the count of changes made
 * to that element — and, when both clients have changed it the same number of times,
 * the lower `versionNonce`. The nonce case is the only one two clients can disagree
 * about while both believe they are right, which is exactly why it needs a rule
 * rather than a preference.
 *
 * Returns ONE of the two, never a blend. A merge that took the newer geometry and
 * the newer text from different copies would produce an element neither client has
 * and neither user drew — and it would do so most often during the simultaneous
 * editing this whole mechanism exists to support.
 */
export const winner = <T extends Versioned>(a: T, b: T): T => {
  const versions = versionOf(a) - versionOf(b);
  if (versions !== 0) return versions > 0 ? a : b;
  const nonces = nonceOf(a) - nonceOf(b);
  if (nonces !== 0) return nonces < 0 ? a : b;
  // Same version, same nonce: the same change. Either answer is correct, and
  // returning `a` keeps the choice deterministic rather than arbitrary.
  return a;
};

/**
 * The surviving copy of every element either side knows about.
 *
 * A Map, not an array, because this step has NO opinion about order — expressing it
 * as an ordered result would invite a caller to trust an order this function never
 * reasoned about.
 *
 * Tombstones take part like anything else. An element flagged deleted at a higher
 * version defeats a live copy at a lower one, which is how a delete propagates; a
 * live copy at a higher version defeats a tombstone, which is how an undo does. And
 * the winning tombstone is KEPT in the result, because a merge that dropped it would
 * hand back a scene in which the element is merely absent — and the next peer to
 * merge, still holding a live copy, would bring it back.
 */
export const selectWinners = <T extends Versioned>(
  local: readonly T[],
  incoming: readonly T[],
): Map<string, T> => {
  const winners = new Map<string, T>();
  for (const element of [...local, ...incoming]) {
    const held = winners.get(element.id);
    winners.set(element.id, held === undefined ? element : winner(held, element));
  }
  return winners;
};

/**
 * Put the surviving elements in the order a board should stack them.
 *
 * By fractional `index`, which is the field Excalidraw defines for exactly this and
 * keeps in sync with array position. Comparing those strings is a total order that
 * both clients compute identically, so stacking converges without either of them
 * reordering anything the user did.
 *
 * Elements with NO index — new, not yet placed in a scene — go last, in the order
 * they were seen. They have nothing to be ordered by, and inventing a position for
 * them (by id, by insertion, by geometry) is how a merge quietly restacks a board.
 *
 * Ordering is separated from winner selection precisely so that "the merge is
 * commutative" can never be used to justify sorting the scene: this function is
 * commutative too, but only because it reads a field the document already carries.
 */
export const orderElements = <T extends Versioned>(elements: readonly T[]): readonly T[] => {
  // Paired with the index rather than re-read from the element, so the narrowing
  // survives into the comparator. Reaching back for `element.index` there would need
  // an assertion to say what the partition already established.
  const placed: { readonly element: T; readonly index: string }[] = [];
  const unplaced: T[] = [];
  for (const element of elements) {
    if (typeof element.index === "string" && element.index !== "") {
      placed.push({ element, index: element.index });
    } else {
      unplaced.push(element);
    }
  }
  placed.sort((a, b) => {
    if (a.index === b.index) {
      // Two elements claiming one slot. Broken by id so both clients agree, and only
      // here — where the document has already failed to say which comes first.
      return a.element.id < b.element.id ? -1 : a.element.id > b.element.id ? 1 : 0;
    }
    return a.index < b.index ? -1 : 1;
  });
  return [...placed.map((entry) => entry.element), ...unplaced];
};

/**
 * Merge an incoming scene into the local one.
 *
 * `reconcile(a, b)` and `reconcile(b, a)` keep the same version of every element.
 * Their arrays are equal too whenever the scene carries indices — but that is a
 * consequence of the ordering rule, not something the merge is entitled to assume,
 * and it is asserted per element rather than per array so an implementation cannot
 * satisfy it by sorting.
 */
export const reconcile = (
  local: readonly JamElement[],
  incoming: readonly JamElement[],
): readonly JamElement[] => orderElements([...selectWinners(local, incoming).values()]);
