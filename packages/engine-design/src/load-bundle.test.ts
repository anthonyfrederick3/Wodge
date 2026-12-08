import type { DesignBundle } from "./bundle.ts";
import { createPenpotBundleLoader, type ImportModule } from "./load-bundle.ts";

/**
 * The production loader, tested against modules that were never built.
 *
 * The real pair is a multi-megabyte ClojureScript build living in the fork, so
 * the only thing that can be checked here is the thing most likely to be wrong:
 * the ORDER. shadow-cljs emits the editor with its npm requires resolved through
 * `globalThis.shadow$bridge` at load time, so the libs file has to be evaluated
 * first — and getting it backwards fails deep inside compiled ClojureScript,
 * where the actual fault is invisible.
 */

const LIBS = "/penpot/index.js";
const BUNDLE = "/penpot/embed.js";

const exports_: DesignBundle = {
  mount: () => ({}),
  unmount: () => true,
};

/** The global the libs file installs, which the editor resolves everything through. */
const global_ = (): { shadow$bridge?: unknown } => globalThis as { shadow$bridge?: unknown };

afterEach(() => {
  delete global_().shadow$bridge;
});

/** A libs file that behaves: it installs the bridge when it is evaluated. */
const fakeImport = (loaded: string[]): ImportModule => {
  return (specifier) => {
    loaded.push(specifier);
    if (specifier === LIBS) {
      global_().shadow$bridge = {};
      return Promise.resolve({});
    }
    return Promise.resolve(exports_);
  };
};

describe("loading the Penpot editor bundle", () => {
  it("evaluates the libs file before the compiled editor", async () => {
    const loaded: string[] = [];
    const load = createPenpotBundleLoader({ libsUrl: LIBS, bundleUrl: BUNDLE }, fakeImport(loaded));
    await load();
    expect(loaded).toEqual([LIBS, BUNDLE]);
  });

  it("returns the bundle's own mount/unmount", async () => {
    const load = createPenpotBundleLoader({ libsUrl: LIBS, bundleUrl: BUNDLE }, fakeImport([]));
    const bundle = await load();
    expect(bundle.unmount("board-1")).toBe(true);
  });

  it("refuses when the libs file did not install the bridge", async () => {
    // A stale build, a 404 served as an HTML error page, or the two URLs
    // swapped. Named here because the alternative is a stack deep in compiled
    // ClojureScript naming a module nobody has heard of.
    const loaded: string[] = [];
    const load = createPenpotBundleLoader({ libsUrl: LIBS, bundleUrl: BUNDLE }, (specifier) => {
      loaded.push(specifier);
      return Promise.resolve({});
    });
    await expect(load()).rejects.toThrow(/shadow\$bridge/);
    // And it stops there: evaluating the editor without its requires is what
    // this check exists to prevent, not merely to report.
    expect(loaded).toEqual([LIBS]);
  });

  it("refuses a module that does not export mount and unmount", async () => {
    // The module arrives from a URL at runtime, so its shape is a claim.
    // Unchecked, the failure surfaces as `mount is not a function` inside a
    // promise the shell has already stopped watching.
    const load = createPenpotBundleLoader({ libsUrl: LIBS, bundleUrl: BUNDLE }, (specifier) => {
      if (specifier === LIBS) {
        global_().shadow$bridge = {};
        return Promise.resolve({});
      }
      return Promise.resolve({ mount: () => ({}) });
    });
    await expect(load()).rejects.toThrow(/mount\/unmount/);
  });

  it("fetches once however many boards are opened", async () => {
    // Megabytes, and an editor that registers globals and a worker when it
    // evaluates: a second evaluation would leave two of them.
    const loaded: string[] = [];
    const load = createPenpotBundleLoader({ libsUrl: LIBS, bundleUrl: BUNDLE }, fakeImport(loaded));
    await Promise.all([load(), load()]);
    await load();
    expect(loaded).toEqual([LIBS, BUNDLE]);
  });

  it("forgets a failed load so a retry can actually retry", async () => {
    // A memoised rejection turns one flaky fetch into a board that never opens
    // again for the lifetime of the tab.
    let online = false;
    const loaded: string[] = [];
    const load = createPenpotBundleLoader({ libsUrl: LIBS, bundleUrl: BUNDLE }, (specifier) => {
      if (!online) return Promise.reject(new Error("Failed to fetch"));
      return fakeImport(loaded)(specifier);
    });
    await expect(load()).rejects.toThrow(/Failed to fetch/);
    online = true;
    await expect(load()).resolves.toBeDefined();
    expect(loaded).toEqual([LIBS, BUNDLE]);
  });
});
