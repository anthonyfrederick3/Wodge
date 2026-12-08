import type { JamElement } from "./document.ts";
import { toJamElements } from "./excalidraw-scene.ts";
import { winner } from "./reconcile.ts";

/**
 * `.excalidraw` files, in and out.
 *
 * Pure on purpose: no import of `@excalidraw/excalidraw`, so this module can sit on
 * the root entry next to `buildIndex` — the path that exists to run without a canvas,
 * and that Excalidraw's JSON module import would stop from loading in Node at all.
 *
 * A file is the least trusted scene the engine sees. A socket peer at least runs the
 * same code; a file arrives from disk, written by any Excalidraw version, possibly
 * hand-edited, possibly truncated. The importer refuses what it cannot read as a
 * board, drops what cannot be an element, and carries everything else through
 * untouched — the same passthrough rule the document itself lives by.
 */

export type NonceGenerator = () => number;

/**
 * A collision-resistant `versionNonce` source.
 *
 * From `crypto.getRandomValues`, never from a counter: a module-level counter starts
 * at the same value in every browser context, so two people importing the same file
 * would mint identical `version`/`versionNonce` pairs — recreating exactly the
 * collision the tie-break rule exists to resolve, and deterministically rather than
 * rarely. Tests wanting determinism inject a stub; determinism must come from the
 * injection point, because a generator made predictable for a test is predictable
 * across every client too.
 */
export const createNonces = (): NonceGenerator => () => {
  const draw = new Uint32Array(1);
  crypto.getRandomValues(draw);
  // Masked to 31 bits, the range Excalidraw's own generator uses. Ties break toward
  // the LOWER nonce, so a wider range would make imported elements systematically
  // lose ties to app-edited copies — a bias no single merge would ever surface.
  return (draw[0] ?? 0) & 0x7fffffff;
};

export interface ImportOptions {
  /** Injected so tests can be deterministic without production being predictable. */
  readonly nonces?: NonceGenerator;
}

/** The two top-level fields import reads. Everything else in a file is unvalidated. */
interface ExcalidrawFile {
  readonly type?: unknown;
  readonly elements?: unknown;
}

// `Array.isArray` alone narrows `unknown` to `any[]`, and every read off that is an
// unchecked one. This guard is the same check with an honest result type.
const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseFile = (json: string): ExcalidrawFile => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    // JSON.parse's own message names a character offset in a file the user never
    // wrote by hand. "Could not be read" is what actually happened to them.
    throw new Error("The file could not be read: it is not valid JSON.");
  }
  if (!isRecord(parsed) || parsed.type !== "excalidraw") {
    // The `type` field is the format's identity; the `version` field is deliberately
    // NOT checked. A file from a newer Excalidraw is still a board, and refusing it
    // over a number would strand users' own drawings — the passthrough document can
    // carry fields it does not understand, so the importer can too.
    throw new Error("Not an excalidraw file.");
  }
  return parsed;
};

/**
 * Read a `.excalidraw` file into the document's elements.
 *
 * Refuses the file when it cannot be a board at all; drops, per element, what cannot
 * be an element — the same rule the socket path applies — so one stray entry in a
 * hand-edited file does not take the rest of the board with it.
 */
export const importExcalidraw = (json: string, options?: ImportOptions): readonly JamElement[] => {
  const nonces = options?.nonces ?? createNonces();
  const file = parseFile(json);
  if (!isArray(file.elements)) {
    // Missing elements is a truncated or hand-edited file, not an empty board — an
    // empty board says `elements: []`. Importing nothing from it would look exactly
    // like success while losing everything the file was supposed to hold.
    throw new Error("The excalidraw file has no elements array.");
  }

  // Non-object entries are dropped rather than refused over: a stray null in a
  // hand-edited file should not cost the user every other element in it, and passed
  // through it would crash whatever reads `.id` off it later. `toJamElements` then
  // normalises the named fields and carries the rest — stroke colours, fonts, point
  // lists, `version`, `index` — untouched, because a rebuilt element would look
  // imported (id and geometry survive) while everything the user drew with is gone.
  const scene = toJamElements(file.elements.filter(isRecord));

  // Two entries claiming one id are two copies of one element, and both cannot come
  // aboard: a comment would have two anchors, and the first merge would keep
  // whichever copy a Map iterated last — array position deciding what the file's own
  // versions should. `winner` is the rule every later merge applies anyway, and it
  // must run BEFORE the fresh nonces below, while the tie-break still reads the
  // file's own evidence instead of numbers minted a moment ago.
  const slots = new Map<string, number>();
  const merged: JamElement[] = [];
  for (const element of scene) {
    const slot = slots.get(element.id);
    if (slot === undefined) {
      slots.set(element.id, merged.length);
      merged.push(element);
      continue;
    }
    const held = merged[slot];
    if (held !== undefined) merged[slot] = winner(held, element);
  }

  return (
    merged
      // Peer sync carries tombstones because a peer may hold a live copy the flag
      // has to defeat. A file lands in boards that never held the element: there a
      // tombstone is an instruction, not content — it deletes whatever live element
      // shares its id, and where nothing does, it squats the id so the real element
      // can never win a merge. Filtered AFTER the duplicate merge, so a file whose
      // last word on an element is its tombstone imports nothing, rather than
      // undeleting a stale live copy.
      .filter((element) => element.isDeleted !== true)
      // Every element gets a nonce minted HERE. The file's own nonces are shared by
      // every copy of the file, so keeping them hands two importing clients — or one
      // client importing twice — identical `version`/`versionNonce` pairs, and the
      // reconciliation tie-break stops being deterministic exactly when it is needed.
      .map((element) => ({ ...element, versionNonce: nonces() }))
  );
};

/**
 * Write the document's elements as a `.excalidraw` file.
 *
 * Tombstones stay out, as Excalidraw's own export leaves them out: a file is a
 * snapshot of what the board shows, shared into boards that never held the element —
 * where a deletion flag is a delete instruction aimed at whatever shares its id.
 * Everything else is written whole; the document is a passthrough and the file is
 * the document.
 */
export const exportExcalidraw = (elements: readonly JamElement[]): string =>
  JSON.stringify(
    {
      type: "excalidraw",
      // The FORMAT's version, which readers dispatch on — not this app's.
      version: 2,
      // Provenance, which is all readers use it for. An honest name, not a URL
      // pretending the file came from excalidraw.com.
      source: "@chat/engine-jam",
      elements: elements.filter((element) => element.isDeleted !== true),
      // View state — scroll, zoom, selection — is per-user, not document. The
      // importer ignores it for the same reason.
      appState: {},
    },
    null,
    2,
  );
