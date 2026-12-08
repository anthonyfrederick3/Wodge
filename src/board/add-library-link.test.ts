import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import { importLibraryFromLink, libraryItemsOf, parseAddLibraryHash } from "./add-library-link";
import { createMatrixAssetLibrary, mergeLibraryItems } from "./asset-library";

const SESSION = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const STORE_URL = "https://libraries.excalidraw.com/libraries/someone/pack.excalidrawlib";

describe("parsing the #addLibrary fragment", () => {
  it("extracts the pack URL the store linked, ignoring its token", () => {
    const hash = `#addLibrary=${encodeURIComponent(STORE_URL)}&token=axPSnJb`;
    expect(parseAddLibraryHash(hash)).toBe(STORE_URL);
  });

  it("is null for an ordinary or empty hash", () => {
    expect(parseAddLibraryHash("")).toBeNull();
    expect(parseAddLibraryHash("#section-2")).toBeNull();
    expect(parseAddLibraryHash("#token=only")).toBeNull();
  });

  it("refuses any host but the official store", () => {
    // The fragment arrives from OUTSIDE the app: any page can craft the link,
    // and an open fetch would let it plant a payload in the user's account.
    const evil = encodeURIComponent("https://evil.example/pack.excalidrawlib");
    expect(parseAddLibraryHash(`#addLibrary=${evil}`)).toBeNull();
  });

  it("refuses plain http and malformed URLs", () => {
    const http = encodeURIComponent("http://libraries.excalidraw.com/pack.excalidrawlib");
    expect(parseAddLibraryHash(`#addLibrary=${http}`)).toBeNull();
    expect(parseAddLibraryHash("#addLibrary=not-a-url")).toBeNull();
  });
});

describe("reading an .excalidrawlib payload", () => {
  it("takes version 2 items as they are", () => {
    const items = [{ id: "a", status: "published", elements: [{ type: "rectangle" }] }];
    expect(libraryItemsOf({ type: "excalidrawlib", version: 2, libraryItems: items })).toEqual(
      items,
    );
  });

  it("wraps version 1 element-arrays into items", () => {
    // Still what the store serves for many packs — including the one this
    // flow was built against.
    const wrapped = libraryItemsOf({
      type: "excalidrawlib",
      version: 1,
      library: [[{ type: "line" }], [{ type: "ellipse" }]],
    });
    expect(wrapped).toHaveLength(2);
    expect(wrapped?.[0]).toMatchObject({ status: "unpublished", elements: [{ type: "line" }] });
    expect(typeof (wrapped?.[0] as { id: unknown }).id).toBe("string");
  });

  it("is null for anything that is not a library", () => {
    expect(libraryItemsOf(null)).toBeNull();
    expect(libraryItemsOf({ type: "excalidraw", elements: [] })).toBeNull();
    expect(libraryItemsOf({ type: "excalidrawlib", version: 3 })).toBeNull();
  });
});

describe("merging into the existing library", () => {
  it("appends what is new and counts it", () => {
    const { merged, added } = mergeLibraryItems(
      [{ id: "old", elements: [{ type: "rectangle" }] }],
      [{ id: "new", elements: [{ type: "ellipse" }] }],
    );
    expect(added).toBe(1);
    expect(merged).toHaveLength(2);
  });

  it("dedupes by the item's ELEMENTS, so re-importing a v1 pack adds nothing", () => {
    // v1 items get fresh ids on every normalisation — an id-keyed dedupe
    // would duplicate the whole pack each time the same link is clicked.
    const first = libraryItemsOf({
      type: "excalidrawlib",
      version: 1,
      library: [[{ type: "line", id: "el-1" }]],
    });
    const again = libraryItemsOf({
      type: "excalidrawlib",
      version: 1,
      library: [[{ type: "line", id: "el-1" }]],
    });
    const { merged, added } = mergeLibraryItems(first ?? [], again ?? []);
    expect(added).toBe(0);
    expect(merged).toHaveLength(1);
  });
});

describe("importing from the link", () => {
  const fetchOf =
    (body: unknown, ok = true): typeof fetch =>
    () =>
      Promise.resolve({
        ok,
        status: ok ? 200 : 502,
        text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
      } as Response);

  it("lands the pack in the account's library, where boards seed from", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const added = await importLibraryFromLink(
      layer,
      STORE_URL,
      fetchOf({ type: "excalidrawlib", version: 1, library: [[{ type: "line" }]] }),
    );
    expect(added).toBe(1);
    const stored = await createMatrixAssetLibrary(layer, SESSION.userId).load();
    expect(stored).toHaveLength(1);
    expect(stored?.[0]).toMatchObject({ elements: [{ type: "line" }] });
  });

  it("keeps what the library already held", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await createMatrixAssetLibrary(layer, SESSION.userId).save([
      { id: "mine", elements: [{ type: "diamond" }] },
    ]);

    await importLibraryFromLink(
      layer,
      STORE_URL,
      fetchOf({ type: "excalidrawlib", version: 2, libraryItems: [{ id: "p", elements: [] }] }),
    );
    const stored = await createMatrixAssetLibrary(layer, SESSION.userId).load();
    expect(stored).toHaveLength(2);
    expect(stored?.[0]).toMatchObject({ id: "mine" });
  });

  it("answers 0 and writes nothing when the pack is already there", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const pack = { type: "excalidrawlib", version: 1, library: [[{ type: "line" }]] };
    await importLibraryFromLink(layer, STORE_URL, fetchOf(pack));
    const pointerAfterFirst = await layer.getGlobalAccountData("us.teambespin.chat.board.library");

    await expect(importLibraryFromLink(layer, STORE_URL, fetchOf(pack))).resolves.toBe(0);
    // No second save: the pointer is byte-for-byte the first one.
    await expect(layer.getGlobalAccountData("us.teambespin.chat.board.library")).resolves.toEqual(
      pointerAfterFirst,
    );
  });

  it("tells subscribed canvases about the import, so open boards hear it", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const seen: (readonly unknown[])[] = [];
    const off = createMatrixAssetLibrary(layer, SESSION.userId).changes?.((items) => {
      seen.push(items);
    });

    await importLibraryFromLink(
      layer,
      STORE_URL,
      fetchOf({ type: "excalidrawlib", version: 2, libraryItems: [{ id: "p", elements: [] }] }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    off?.();
  });

  it("rejects on a store error rather than pretending emptiness", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await expect(importLibraryFromLink(layer, STORE_URL, fetchOf({}, false))).rejects.toThrow(
      /502/,
    );
  });

  it("refuses to land a pack under an account signed in DURING the fetch", async () => {
    // The owner is the account at the click. A slow fetch leaves time for a
    // sign-out-and-back-in; the import must reject, not fill the new
    // account's library.
    const layer = new InMemoryDataLayer({ session: SESSION });
    let release!: () => void;
    const heldFetch = (() =>
      new Promise<Response>((resolve) => {
        release = () => {
          resolve({
            ok: true,
            status: 200,
            text: () =>
              Promise.resolve(
                JSON.stringify({
                  type: "excalidrawlib",
                  version: 1,
                  library: [[{ type: "line" }]],
                }),
              ),
          } as Response);
        };
      })) as typeof fetch;

    const importing = importLibraryFromLink(layer, STORE_URL, heldFetch);
    await new Promise((r) => setTimeout(r, 0));
    await layer.logout();
    await layer.loginPassword("https://chat.agency.gov", "mallory", "hunter2");
    release();

    await expect(importing).rejects.toThrow(/account changed/i);
    await expect(
      layer.getGlobalAccountData("us.teambespin.chat.board.library"),
    ).resolves.toBeNull();
  });

  it("classifies malformed JSON as not-a-library, so the link is consumed", async () => {
    // A SyntaxError's own message would slip past the caller's check and
    // leave the hopeless link retrying on every reload.
    const layer = new InMemoryDataLayer({ session: SESSION });
    await expect(importLibraryFromLink(layer, STORE_URL, fetchOf("{not json"))).rejects.toThrow(
      /not an excalidraw library/i,
    );
  });

  it("rejects on a payload that is not a library", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    await expect(
      importLibraryFromLink(layer, STORE_URL, fetchOf({ type: "something-else" })),
    ).rejects.toThrow(/not an excalidraw library/i);
  });
});
