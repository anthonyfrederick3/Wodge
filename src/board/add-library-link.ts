import {
  createMatrixAssetLibrary,
  mergeLibraryItems,
  notifyExternalLibraryChange,
  type AssetLibraryLayer,
} from "./asset-library";

/**
 * The excalidraw.com asset store's "Add to Excalidraw" deep link.
 *
 * The store opens the referring app's URL with a fragment naming the pack:
 * `#addLibrary=<encoded .excalidrawlib URL>&token=<store analytics>`. Nothing
 * in the app consumed that fragment, so the link opened a cold tab and the
 * pack silently went nowhere. The flow now: the fragment survives sign-in
 * untouched (the app never navigates), and once a session exists the pack is
 * fetched, normalised, merged into the MATRIX-stored library — the same store
 * every board seeds from — and the fragment is cleared.
 */

/** The one host the app will fetch a linked pack from — the official store. */
export const ADD_LIBRARY_HOST = "libraries.excalidraw.com";

/**
 * The pack URL carried by an `#addLibrary` fragment, or `null`.
 *
 * Strict on purpose: the fragment arrives from OUTSIDE the app — any page can
 * link `chat/#addLibrary=<anywhere>` — and this is what stops a crafted link
 * from making the app fetch an attacker's URL and plant its payload in the
 * user's account. https and the store's own host, or it is not a link.
 */
export const parseAddLibraryHash = (hash: string): string | null => {
  if (!hash.startsWith("#")) return null;
  const raw = new URLSearchParams(hash.slice(1)).get("addLibrary");
  if (raw === null) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== ADD_LIBRARY_HOST) return null;
  return url.href;
};

/**
 * The items inside an `.excalidrawlib` payload, normalised to the v2 shape
 * the canvas emits and the store holds.
 *
 * Version 2 carries `libraryItems` ready-made. Version 1 — still what the
 * store serves for many packs — carries `library`: bare element-arrays, which
 * v2-era Excalidraw only accepts wrapped. `null` for anything else: the
 * caller treats that as a bad pack, never as an empty one.
 */
export const libraryItemsOf = (payload: unknown): readonly unknown[] | null => {
  if (typeof payload !== "object" || payload === null) return null;
  const { type, libraryItems, library } = payload as {
    type?: unknown;
    libraryItems?: unknown;
    library?: unknown;
  };
  if (type !== "excalidrawlib") return null;
  if (Array.isArray(libraryItems)) return libraryItems as readonly unknown[];
  if (!Array.isArray(library)) return null;
  return library
    .filter((elements): elements is unknown[] => Array.isArray(elements))
    .map((elements, index) => ({
      status: "unpublished",
      id: itemId(index),
      created: Date.now(),
      elements,
    }));
};

const itemId = (index: number): string =>
  typeof crypto === "object" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `imported-${String(Date.now())}-${String(index)}`;

/**
 * Fetch the linked pack and merge it into the account's library. Resolves the
 * number of items actually added — `0` means the pack was already there,
 * which the caller can say in as many words. Rejects loudly on anything
 * else: an unreachable store, a payload that is not a library.
 */
export const importLibraryFromLink = async (
  layer: AssetLibraryLayer,
  packUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<number> => {
  // The owner is the account signed in at the CLICK — captured before the
  // first await, because a slow pack fetch leaves time to sign out and back
  // in as someone else, and an owner resolved after it would bless landing
  // the pack in the wrong account. It rides every write below; the adapter
  // refuses under anyone else.
  const session = await layer.currentSession();
  if (session === null) throw new Error("Not signed in");
  const response = await fetchFn(packUrl);
  if (!response.ok) {
    throw new Error(`The asset store answered ${String(response.status)}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(await response.text());
  } catch {
    // Malformed JSON is the same terminal verdict as a wrong shape — the
    // caller consumes the link on this message, because no retry fixes it.
    throw new Error("The linked file is not an Excalidraw library");
  }
  const items = libraryItemsOf(payload);
  if (items === null) throw new Error("The linked file is not an Excalidraw library");
  const library = createMatrixAssetLibrary(layer, session.userId);
  const existing = (await library.load()) ?? [];
  const { merged, added } = mergeLibraryItems(existing, items);
  if (added > 0) {
    await library.save(merged);
    // An open board's canvas seeds once at mount; this is how it hears.
    notifyExternalLibraryChange(merged);
  }
  return added;
};
