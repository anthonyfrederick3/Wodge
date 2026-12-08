import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import {
  createMatrixAssetLibrary,
  LIBRARY_EVENT_TYPE,
  notifyExternalLibraryChange,
} from "./asset-library";

/**
 * The Matrix adapter over the REAL in-memory layer: media and account data
 * behave as the contract says, so what these cases prove is the adapter's own
 * choices — pointer shape, ordering, and what counts as "no library".
 */

const SESSION = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const layerWith = () => new InMemoryDataLayer({ session: SESSION });

describe("the Matrix asset library", () => {
  it("answers null before anything was ever saved", async () => {
    await expect(createMatrixAssetLibrary(layerWith(), SESSION.userId).load()).resolves.toBeNull();
  });

  it("round-trips items through media and the account-data pointer", async () => {
    const layer = layerWith();
    const library = createMatrixAssetLibrary(layer, SESSION.userId);
    const items = [{ id: "lib-1", elements: [{ type: "rectangle" }] }, { id: "lib-2" }];

    await library.save(items);

    await expect(library.load()).resolves.toEqual(items);
    // The pointer carries enough for another device to fetch and for a human
    // to audit — never the payload itself, which exceeds event limits.
    const pointer = await layer.getGlobalAccountData(LIBRARY_EVENT_TYPE);
    expect(pointer).toMatchObject({ itemCount: 2 });
    expect(typeof (pointer as { mxc: unknown }).mxc).toBe("string");
  });

  it("a later save replaces what an earlier one stored", async () => {
    const library = createMatrixAssetLibrary(layerWith(), SESSION.userId);
    await library.save([{ id: "old" }]);
    await library.save([{ id: "new-1" }, { id: "new-2" }]);
    await expect(library.load()).resolves.toEqual([{ id: "new-1" }, { id: "new-2" }]);
  });

  it("treats a malformed pointer as no library, not a crash", async () => {
    const layer = layerWith();
    await layer.setGlobalAccountData(LIBRARY_EVENT_TYPE, { mxc: 42 });
    await expect(createMatrixAssetLibrary(layer, SESSION.userId).load()).resolves.toBeNull();
  });

  it("treats a non-array payload as no library", async () => {
    const layer = layerWith();
    const mxc = await layer.uploadMedia(
      new Blob([JSON.stringify({ not: "an array" })], { type: "application/json" }),
    );
    await layer.setGlobalAccountData(LIBRARY_EVENT_TYPE, { mxc });
    await expect(createMatrixAssetLibrary(layer, SESSION.userId).load()).resolves.toBeNull();
  });

  it("rejects on an unreadable payload rather than reporting emptiness", async () => {
    // The engine's persistence turns this rejection into an open-anyway with
    // a console warning; what matters HERE is that garbage is loud, never a
    // quiet "you have no library" that invites an overwriting first save.
    const layer = layerWith();
    const mxc = await layer.uploadMedia(new Blob(["{not json"], { type: "application/json" }));
    await layer.setGlobalAccountData(LIBRARY_EVENT_TYPE, { mxc });
    await expect(createMatrixAssetLibrary(layer, SESSION.userId).load()).rejects.toThrow();
  });
});

describe("two devices editing the same library", () => {
  // Each device is its own adapter instance over the SAME account store.
  it("a save that finds the pointer moved keeps the other device's additions", async () => {
    const layer = layerWith();
    const deviceA = createMatrixAssetLibrary(layer, SESSION.userId);
    const deviceB = createMatrixAssetLibrary(layer, SESSION.userId);
    await deviceA.save([{ id: "x", elements: [{ type: "rectangle" }] }]);

    // Both load [x]; each adds its own item and saves a full snapshot.
    await deviceA.load();
    await deviceB.load();
    await deviceA.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "a", elements: [{ type: "ellipse" }] },
    ]);
    await deviceB.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "b", elements: [{ type: "diamond" }] },
    ]);

    // B's blind snapshot would have discarded "a"; the moved pointer told it
    // to merge instead.
    const stored = await deviceA.load();
    expect(stored?.map((i) => (i as { id: string }).id).sort()).toEqual(["a", "b", "x"]);
  });

  it("keeps an adopted item through this device's NEXT saves, until a load", async () => {
    // The canvas that triggered the merge never saw the other device's item;
    // its next snapshot still lacks it, and a wholesale replace would delete
    // what was merged one save earlier.
    const layer = layerWith();
    const deviceA = createMatrixAssetLibrary(layer, SESSION.userId);
    const deviceB = createMatrixAssetLibrary(layer, SESSION.userId);
    await deviceA.save([{ id: "x", elements: [{ type: "rectangle" }] }]);

    await deviceA.load();
    await deviceB.load();
    await deviceA.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "a", elements: [{ type: "ellipse" }] },
    ]);
    // B's save adopts "a"; B's canvas still shows only x and b.
    await deviceB.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "b", elements: [{ type: "diamond" }] },
    ]);
    // B edits again — the snapshot STILL lacks "a", and the pointer has not
    // moved since B's own save. "a" must ride along regardless.
    await deviceB.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "b", elements: [{ type: "diamond" }] },
      { id: "c", elements: [{ type: "line" }] },
    ]);

    const stored = await deviceA.load();
    expect(stored?.map((i) => (i as { id: string }).id).sort()).toEqual(["a", "b", "c", "x"]);
  });

  it("lets another device DELETE an adopted item — the deletion holds", async () => {
    const layer = layerWith();
    const deviceA = createMatrixAssetLibrary(layer, SESSION.userId);
    const deviceB = createMatrixAssetLibrary(layer, SESSION.userId);
    await deviceA.save([{ id: "x", elements: [{ type: "rectangle" }] }]);

    await deviceA.load();
    await deviceB.load();
    await deviceA.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "a", elements: [{ type: "ellipse" }] },
    ]);
    // B adopts "a" while saving b…
    await deviceB.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "b", elements: [{ type: "diamond" }] },
    ]);
    // …then A loads the merged store and deletes "a" — its own item.
    await deviceA.load();
    await deviceA.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "b", elements: [{ type: "diamond" }] },
    ]);
    // B saves again: "a" is gone from theirs, so B stops carrying it.
    await deviceB.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "b", elements: [{ type: "diamond" }] },
      { id: "d", elements: [{ type: "arrow" }] },
    ]);

    const stored = await deviceB.load();
    expect(stored?.map((i) => (i as { id: string }).id).sort()).toEqual(["b", "d", "x"]);
  });

  it("a deletion on one device holds against the other's concurrent save", async () => {
    // A deletes y while B, still holding y in its stale canvas, saves an
    // addition. B writing y back would resurrect what A deliberately removed.
    const layer = layerWith();
    const deviceA = createMatrixAssetLibrary(layer, SESSION.userId);
    const deviceB = createMatrixAssetLibrary(layer, SESSION.userId);
    await deviceA.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "y", elements: [{ type: "arrow" }] },
    ]);

    await deviceA.load();
    await deviceB.load();
    await deviceA.save([{ id: "x", elements: [{ type: "rectangle" }] }]);
    await deviceB.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "y", elements: [{ type: "arrow" }] },
      { id: "b", elements: [{ type: "diamond" }] },
    ]);

    const stored = await deviceA.load();
    expect(stored?.map((i) => (i as { id: string }).id).sort()).toEqual(["b", "x"]);
  });

  it("does not resurrect what this device deliberately deleted", async () => {
    const layer = layerWith();
    const deviceA = createMatrixAssetLibrary(layer, SESSION.userId);
    const deviceB = createMatrixAssetLibrary(layer, SESSION.userId);
    await deviceA.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "y", elements: [{ type: "arrow" }] },
    ]);

    await deviceA.load();
    await deviceB.load();
    // A adds "z"; B deletes "y". Both were in B's basis, so B knows "y" is
    // its own deletion and "z" is A's addition.
    await deviceA.save([
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "y", elements: [{ type: "arrow" }] },
      { id: "z", elements: [{ type: "line" }] },
    ]);
    await deviceB.save([{ id: "x", elements: [{ type: "rectangle" }] }]);

    const stored = await deviceA.load();
    expect(stored?.map((i) => (i as { id: string }).id).sort()).toEqual(["x", "z"]);
  });
});

describe("an external import into an open session", () => {
  it("lets the user delete a just-imported item before the debounce saves", async () => {
    // The deep-link import repoints the store and notifies the open canvas.
    // The session adapter must count the delivered items as SEEN — a user
    // deleting one straight away is a deletion, not an unseen concurrent
    // addition to adopt back.
    const layer = layerWith();
    const session = createMatrixAssetLibrary(layer, SESSION.userId);
    const importer = createMatrixAssetLibrary(layer, SESSION.userId);
    await session.save([{ id: "x", elements: [{ type: "rectangle" }] }]);
    await session.load();
    const off = session.changes?.(() => undefined);

    // The import lands while the board is open…
    await importer.load();
    const merged = [
      { id: "x", elements: [{ type: "rectangle" }] },
      { id: "p", elements: [{ type: "star" }] },
    ];
    await importer.save(merged);
    notifyExternalLibraryChange(merged);

    // …and the user deletes the new item before the debounce fires.
    await session.save([{ id: "x", elements: [{ type: "rectangle" }] }]);

    const stored = await importer.load();
    expect(stored?.map((i) => (i as { id: string }).id)).toEqual(["x"]);
    off?.();
  });
});

describe("a save that straddles a sign-out", () => {
  it("refuses to repoint once signed out", async () => {
    // close() cannot stop an upload already in flight — the guard is at the
    // pointer write, which must land only under the account that started
    // the save.
    const layer = layerWith();
    let release!: () => void;
    // The held upload RESOLVES after the sign-out — as a real one would, the
    // request having left before the session ended — so the refusal under
    // test is the pointer guard's, not the upload's.
    layer.uploadMedia = () =>
      new Promise((resolve) => {
        release = () => {
          resolve("mxc://mock/held-upload");
        };
      });
    const library = createMatrixAssetLibrary(layer, SESSION.userId);

    const saving = library.save([{ id: "a" }]);
    await new Promise((r) => setTimeout(r, 0));
    await layer.logout();
    release();

    await expect(saving).rejects.toThrow(/account changed|not signed in/i);
  });

  it("refuses to repoint under a DIFFERENT account signed in meanwhile", async () => {
    // The sharper race: sign-out AND back-in-as-someone-else completes while
    // the upload is in flight. A caller-side session check could pass or fail
    // by timing; the refusal under test is the WRITE's own — expectedUserId,
    // verified by the layer inside the single set operation.
    const layer = layerWith();
    let release!: () => void;
    layer.uploadMedia = () =>
      new Promise((resolve) => {
        release = () => {
          resolve("mxc://mock/held-upload");
        };
      });
    const library = createMatrixAssetLibrary(layer, SESSION.userId);

    const saving = library.save([{ id: "alice-private" }]);
    await new Promise((r) => setTimeout(r, 0));
    await layer.logout();
    await layer.loginPassword("https://chat.agency.gov", "mallory", "hunter2");
    release();

    await expect(saving).rejects.toThrow(/account changed/i);
    // Mallory's account data never received Alice's pointer.
    await expect(layer.getGlobalAccountData(LIBRARY_EVENT_TYPE)).resolves.toBeNull();
  });
});
