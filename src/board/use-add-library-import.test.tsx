import { waitFor } from "@testing-library/react";
import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import { getToasts } from "../lib/toast";
import { renderWithProviders } from "../test-utils/render";
import { createMatrixAssetLibrary, LIBRARY_EVENT_TYPE } from "./asset-library";
import { useAddLibraryImport } from "./use-add-library-import";

/**
 * The deep-link completion end to end minus the network: the fragment set the
 * way the asset store sets it, a signed-in session, and a fetch stub — what
 * must come out is items in the ACCOUNT library and a consumed fragment.
 */

const SESSION = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const STORE_URL = "https://libraries.excalidraw.com/libraries/someone/pack.excalidrawlib";

function Host({ signedIn }: { signedIn: boolean }) {
  useAddLibraryImport(signedIn);
  return null;
}

const setHash = (hash: string): void => {
  window.location.hash = hash;
};

describe("completing an #addLibrary link after sign-in", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    history.replaceState(null, "", window.location.pathname);
  });

  it("imports the linked pack into the account library and clears the fragment", async () => {
    setHash(`#addLibrary=${encodeURIComponent(STORE_URL)}&token=abc`);
    globalThis.fetch = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({ type: "excalidrawlib", version: 1, library: [[{ type: "line" }]] }),
          ),
      } as Response);

    const layer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<Host signedIn={true} />, { dataLayer: layer });

    await waitFor(async () => {
      const stored = await createMatrixAssetLibrary(layer, SESSION.userId).load();
      expect(stored).toHaveLength(1);
    });
    expect(window.location.hash).toBe("");
    expect(getToasts().some((t) => /added 1 item/i.test(t.message))).toBe(true);
  });

  it("imports a pack whose link arrives in an ALREADY signed-in tab", async () => {
    // A reused tab gets a new hash and nothing else: no remount, no state
    // change. `hashchange` is the only wake-up there is.
    globalThis.fetch = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              type: "excalidrawlib",
              version: 2,
              libraryItems: [{ id: "late", elements: [{ type: "ellipse" }] }],
            }),
          ),
      } as Response);

    const layer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<Host signedIn={true} />, { dataLayer: layer });
    await new Promise((resolve) => setTimeout(resolve, 0));

    setHash(`#addLibrary=${encodeURIComponent(STORE_URL)}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    await waitFor(async () => {
      const stored = await createMatrixAssetLibrary(layer, SESSION.userId).load();
      expect(stored).toHaveLength(1);
    });
  });

  it("queues a second link behind a running import — the hash is the queue", async () => {
    // Two concurrent imports would race their read-merge-write saves; the
    // later link waits in the URL and the settling import picks it up.
    const PACK_B = "https://libraries.excalidraw.com/libraries/someone/other.excalidrawlib";
    let releaseA!: () => void;
    const bodyFor = (url: string): string =>
      JSON.stringify({
        type: "excalidrawlib",
        version: 2,
        libraryItems: [
          url.includes("other")
            ? { id: "b", elements: [{ type: "diamond" }] }
            : { id: "a", elements: [{ type: "ellipse" }] },
        ],
      });
    globalThis.fetch = ((input: string) => {
      const respond = (): Response =>
        ({ ok: true, status: 200, text: () => Promise.resolve(bodyFor(input)) }) as Response;
      if (input.includes("other")) return Promise.resolve(respond());
      return new Promise<Response>((resolve) => {
        releaseA = () => {
          resolve(respond());
        };
      });
    }) as typeof fetch;

    setHash(`#addLibrary=${encodeURIComponent(STORE_URL)}`);
    const layer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<Host signedIn={true} />, { dataLayer: layer });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Link B arrives while A's fetch is held.
    setHash(`#addLibrary=${encodeURIComponent(PACK_B)}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseA();

    await waitFor(async () => {
      const stored = await createMatrixAssetLibrary(layer, SESSION.userId).load();
      expect(stored?.map((i) => (i as { id: string }).id).sort()).toEqual(["a", "b"]);
    });
    expect(window.location.hash).toBe("");
  });

  it("does nothing while signed out — the fragment waits for the session", async () => {
    setHash(`#addLibrary=${encodeURIComponent(STORE_URL)}`);
    let fetched = 0;
    globalThis.fetch = () => {
      fetched += 1;
      return Promise.reject(new Error("must not be called"));
    };

    const layer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<Host signedIn={false} />, { dataLayer: layer });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetched).toBe(0);
    expect(window.location.hash).toContain("addLibrary");
    await expect(layer.getGlobalAccountData(LIBRARY_EVENT_TYPE)).resolves.toBeNull();
  });

  it("keeps the fragment when the fetch fails, so a reload retries", async () => {
    setHash(`#addLibrary=${encodeURIComponent(STORE_URL)}`);
    globalThis.fetch = () => Promise.reject(new Error("store unreachable"));

    const layer = new InMemoryDataLayer({ session: SESSION });
    renderWithProviders(<Host signedIn={true} />, { dataLayer: layer });

    await waitFor(() => {
      expect(getToasts().some((t) => /couldn't add the asset library/i.test(t.message))).toBe(true);
    });
    expect(window.location.hash).toContain("addLibrary");
  });
});
