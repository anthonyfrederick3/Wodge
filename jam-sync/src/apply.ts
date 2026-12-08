import { reconcile, type SceneElement } from "./reconcile.js";
import { StaleRevisionError, type SceneStore } from "./store.js";

/**
 * The board was deleted while this update was in flight.
 *
 * Not retryable, and not contention: the caller's update is FOR a board that no
 * longer exists, and the connection handling it should close rather than write.
 */
export class BoardPurgedError extends Error {
  constructor(boardId: string) {
    super(`${boardId} was purged while an update to it was in flight`);
    this.name = "BoardPurgedError";
  }
}

/**
 * Read, reconcile, compare-and-swap — and go around again on a lost race.
 *
 * Separate from the store on purpose. `saveScene` refuses a stale write and does
 * nothing else; THIS is the only place that reacts to the refusal, and it reacts by
 * re-reading and re-merging rather than by forcing. Welding the retry into the
 * store would let a caller believe a plain save cannot lose data, and welding it
 * into `reconcile` would entangle a pure function two packages hold to shared
 * vectors with a persistence concern only the relay has.
 */

/**
 * More attempts than two writers can plausibly need.
 *
 * Each retry means another writer landed first, so N retries in a row means N
 * concurrent winners — with a handful of clients per board, hitting this bound
 * means something is looping, not racing, and going around again would loop with it.
 */
const MAX_ATTEMPTS = 5;

export const applyUpdate = async (
  store: SceneStore,
  boardId: string,
  incoming: readonly SceneElement[],
): Promise<readonly SceneElement[]> => {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const { elements, revision, purged } = await store.loadSceneAt(boardId);
    // The tombstone is what makes this exhaustive. A purge leaves the row in place
    // with `purged_at` set, so EVERY path an in-flight update can take ends here:
    // a CAS update that read before the purge loses to the flag, a first insert
    // loses to the row's existence, and the retry that follows either one reads
    // the tombstone and stops — rather than reading absence as revision 0 and
    // inserting the content back over a retention deletion.
    if (purged) throw new BoardPurgedError(boardId);
    const merged = reconcile(elements, incoming);
    try {
      await store.saveScene(boardId, merged, revision);
      return merged;
    } catch (error) {
      if (!(error instanceof StaleRevisionError)) throw error;
      // Someone else's write landed between our read and our save. Their scene is
      // now part of the truth, so the merge has to be redone FROM it — retrying the
      // same save would overwrite their update, which is the race the revision
      // column exists to lose safely.
    }
  }
  throw new Error(`Could not apply an update to ${boardId}: the scene kept changing`);
};
