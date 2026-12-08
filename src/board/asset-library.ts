import type { JamAssetLibrary } from "@chat/engine-jam";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";

/**
 * The user's board asset library, stored in Matrix.
 *
 * PERSONAL scope, deliberately: a library is the user's palette, so it follows
 * the ACCOUNT — across boards, rooms, devices and reloads — rather than
 * belonging to any one room. Two Matrix primitives split the job by size:
 * the items themselves upload as MEDIA (libraries routinely exceed the 64KiB
 * event ceiling), and a small global account-data event holds the pointer.
 * Account data syncs per user and is invisible to everyone else.
 *
 * The payload is server-readable, exactly like board content itself — the
 * same classification story the banner already tells. Media is immutable, so
 * every save uploads fresh and repoints; the orphaned previous upload stays
 * server-side, which is Matrix's media model, not a leak of anything the
 * server did not already hold.
 */

export const LIBRARY_EVENT_TYPE = "us.teambespin.chat.board.library";

export type AssetLibraryLayer = Pick<
  MatrixDataLayer,
  | "getGlobalAccountData"
  | "setGlobalAccountData"
  | "uploadMedia"
  | "resolveMedia"
  | "currentSession"
>;

/**
 * `Blob.text()` where the runtime has it; `FileReader` where it does not —
 * jsdom's Blob predates the read methods, and the adapter's tests run there.
 */
const textOf = async (blob: Blob): Promise<string> => {
  if (typeof blob.text === "function") return blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // readAsText yields a string result by contract; anything else is a
      // reader bug and reads as unparseable JSON downstream, which is right.
      resolve(typeof reader.result === "string" ? reader.result : "");
    };
    reader.onerror = () => {
      reject(new Error("could not read the library payload"));
    };
    reader.readAsText(blob);
  });
};

/**
 * An item's identity is its ELEMENTS, not its id: a v1 store pack gets fresh
 * ids on every normalisation, and two devices wrapping the same pack mint
 * different ids for the same asset. The elements are what the item draws;
 * items that draw the same thing are the same item.
 */
const keyOf = (item: unknown): string => {
  const { elements } = (item ?? {}) as { elements?: unknown };
  return JSON.stringify(elements ?? item);
};

export const mergeLibraryItems = (
  existing: readonly unknown[],
  incoming: readonly unknown[],
): { merged: readonly unknown[]; added: number } => {
  const seen = new Set(existing.map(keyOf));
  const fresh = incoming.filter((item) => {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { merged: [...existing, ...fresh], added: fresh.length };
};

/**
 * External-writer signal: the deep-link import saves to the store while a
 * board may be open, and the open canvas has no other way to hear about it.
 * Module-scoped on purpose — the importer and the adapters are separate
 * objects wired at different times, and this file is the one thing both
 * already depend on. Listeners are per-adapter and die with their session.
 */
const externalListeners = new Set<(items: readonly unknown[]) => void>();

/** Report a store write made OUTSIDE any canvas (the deep-link import). */
export const notifyExternalLibraryChange = (items: readonly unknown[]): void => {
  for (const listener of externalListeners) listener(items);
};

/** The pointer's shape in account data; anything else is repairable garbage. */
const mxcOf = (pointer: Record<string, unknown> | null): string | null => {
  if (pointer === null) return null;
  const { mxc } = pointer as { mxc?: unknown };
  return typeof mxc === "string" && mxc !== "" ? mxc : null;
};

/**
 * `owner` is bound at CREATION, by the caller who knows whose engine this is —
 * never resolved per save. The engine QUEUES saves behind in-flight uploads,
 * so by the time a queued save runs, `currentSession()` answers for whoever
 * is signed in NOW; an owner captured there would bless writing the previous
 * account's items into the new one. The fixed owner rides every pointer write
 * as `expectedUserId`, which the layer verifies inside the single operation.
 */
export const createMatrixAssetLibrary = (
  layer: AssetLibraryLayer,
  owner: string,
): JamAssetLibrary => {
  /**
   * The store as LAST SEEN here: the pointer's mxc and the items behind it.
   * What makes cross-device saves merge instead of clobber — a snapshot save
   * that finds the pointer moved knows another device wrote meanwhile, and
   * knows which incoming items are that device's ADDITIONS (in theirs, not in
   * the basis) as opposed to this device's deletions (in the basis, dropped
   * from ours). Matrix account data has no compare-and-swap, so the window
   * between the fresh read and the write below remains — this narrows the
   * race from session-long to one round-trip; it cannot close it.
   */
  let basisMxc: string | null = null;
  let basisItems: readonly unknown[] = [];
  /**
   * Items ADOPTED from another device's concurrent write that no canvas here
   * has been seeded with yet. They must ride along on every later save — the
   * canvas keeps reporting snapshots without them, and a snapshot that
   * replaced the store wholesale would delete them the save after the merge.
   * Cleared on load: from there the canvas holds them and speaks for them.
   */
  let adopted: readonly unknown[] = [];

  const itemsBehind = async (mxc: string): Promise<readonly unknown[] | null> => {
    const blob = await layer.resolveMedia(mxc);
    const parsed: unknown = JSON.parse(await textOf(blob));
    return Array.isArray(parsed) ? (parsed as readonly unknown[]) : null;
  };

  return {
    load: async () => {
      // A stale engine must not seed one account's canvas from another's
      // store. Bound INSIDE the read, mirroring the write: a session check
      // here followed by the read would leave a gap for a
      // sign-out-and-back-in, and the read would answer for the new account.
      const mxc = mxcOf(await layer.getGlobalAccountData(LIBRARY_EVENT_TYPE, owner));
      // A malformed or absent pointer is "no library", not a crash: whatever
      // wrote it is not this code, and the first save from here repairs it.
      if (mxc === null) {
        basisMxc = null;
        basisItems = [];
        return null;
      }
      const items = await itemsBehind(mxc);
      // A payload that is not an item array is the same repairable garbage.
      basisMxc = mxc;
      basisItems = items ?? [];
      adopted = [];
      return items;
    },

    save: async (items) => {
      // A pointer that MOVED since this device last looked means another
      // device wrote. Replacing wholesale would discard its additions, so
      // merge: ours as written (this device's deletions hold — a basis item
      // dropped from ours stays dropped), plus whatever theirs holds that the
      // basis never did.
      // Owner-bound like every other store access: a queued save resuming
      // after a sign-out-and-back-in must abort HERE, before it can read the
      // successor's pointer or upload through their account.
      const currentMxc = mxcOf(await layer.getGlobalAccountData(LIBRARY_EVENT_TYPE, owner));
      let ours = items;
      if (currentMxc !== basisMxc && currentMxc !== null) {
        try {
          const theirs = (await itemsBehind(currentMxc)) ?? [];
          const theirKeys = new Set(theirs.map(keyOf));
          const basisKeys = new Set(basisItems.map(keyOf));
          // Deletions travel BOTH ways. A basis item missing from theirs was
          // deleted over there; this canvas's stale snapshot still carries
          // it, and writing it back would resurrect it. Adopted items theirs
          // no longer holds fall the same way. What theirs holds beyond our
          // basis is newly adopted.
          ours = items.filter(
            (item) => !(basisKeys.has(keyOf(item)) && !theirKeys.has(keyOf(item))),
          );
          adopted = [
            ...adopted.filter((item) => theirKeys.has(keyOf(item))),
            ...theirs.filter((item) => !basisKeys.has(keyOf(item))),
          ];
        } catch (cause) {
          // An unreadable concurrent payload cannot be merged, and refusing
          // to save would leave a broken store permanently in charge; replace
          // it — the documented recovery — and say so.
          console.warn("[board] concurrent library payload unreadable; replacing:", cause);
        }
      }
      const toStore = mergeLibraryItems(ours, adopted).merged;
      // Media FIRST, pointer second: a crash between the two leaves the old
      // pointer intact and the new upload orphaned — the safe side. The other
      // order would point at media that never arrived.
      const mxc = await layer.uploadMedia(
        new Blob([JSON.stringify(toStore)], { type: "application/json" }),
      );
      await layer.setGlobalAccountData(
        LIBRARY_EVENT_TYPE,
        {
          mxc,
          itemCount: toStore.length,
          updatedAt: Date.now(),
        },
        owner,
      );
      basisMxc = mxc;
      basisItems = toStore;
    },

    changes: (listener) => {
      // Delivery IS canvas knowledge: these items are being merged into this
      // session's palette the moment the listener runs, so they join the
      // basis. Left out, a user deleting one of them before the next save
      // would see it classified as an addition this canvas never saw — and
      // adopted straight back.
      const wrapped = (items: readonly unknown[]): void => {
        basisItems = mergeLibraryItems(basisItems, items).merged;
        listener(items);
      };
      externalListeners.add(wrapped);
      return () => {
        externalListeners.delete(wrapped);
      };
    },
  };
};
