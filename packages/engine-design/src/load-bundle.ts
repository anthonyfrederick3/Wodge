import { asDesignBundle, type DesignBundle, type LoadDesignBundle } from "./bundle.ts";

/**
 * Fetch the Penpot editor bundle, on first use.
 *
 * TWO modules, in order, which is not a preference — it is how the build is
 * shaped. shadow-cljs emits the compiled editor with `:js-provider :external`,
 * so its npm dependencies are not inside it: esbuild bundles those into a libs
 * file that defines `globalThis.shadow$bridge`, and the compiled code resolves
 * every one of its requires through that global at load time. Loaded in the
 * other order the editor throws while evaluating, before any of this engine's
 * error handling can reach it.
 *
 * The specifiers are URLs resolved at RUNTIME, not import specifiers the
 * bundler follows. Penpot is not an npm dependency of Chat: it is a separate
 * build, served as an asset, and versioned with the fork rather than with this
 * package. That is also what keeps it out of every bundle graph here — there is
 * no static edge to Penpot anywhere in this package, which is the invariant
 * `scripts/startup-bundle.mjs` gates in CI.
 *
 * Kept out of the package root's own module graph? It does not need to be: this
 * file names no Penpot module, so importing it costs a function.
 */

export interface PenpotBundleUrls {
  /** The esbuild libs file. Defines `shadow$bridge`, and must load FIRST. */
  readonly libsUrl: string;
  /** The compiled editor, exporting `mount`/`unmount`. */
  readonly bundleUrl: string;
  /**
   * The editor's scoped stylesheet, injected as a `<link>`. Penpot styles every
   * element through generated CSS-module class names, so without this the
   * workspace DOM mounts present-but-invisible — laid out with zero of its own
   * styling. Optional: tests and non-DOM callers omit it.
   */
  readonly cssUrl?: string;
}

/**
 * Inject the editor stylesheet once, before its DOM exists.
 *
 * The sheet is build-scoped (its global-reach rules are confined to
 * `.penpot-embed-root`), so it is safe to hang on the document. Idempotent: a
 * marker attribute means a second board open reuses the first link rather than
 * stacking another. A no-op without a DOM, so the loader stays unit-testable.
 */
const ensureStylesheet = (href: string): void => {
  if (typeof document === "undefined") return;
  if (document.querySelector("link[data-penpot-embed-css]") !== null) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.setAttribute("data-penpot-embed-css", "");
  document.head.appendChild(link);
};

/**
 * How a module is fetched. Injected so the ORDER — the one thing about this
 * loader that can be wrong in a way nothing else catches — can be asserted
 * without serving a multi-megabyte build to a test runner.
 */
export type ImportModule = (specifier: string) => Promise<unknown>;

const dynamicImport: ImportModule = async (specifier) =>
  // `@vite-ignore` because the specifier is a URL this package cannot know at
  // build time; without it Vite tries to resolve and pre-bundle a path that
  // only exists in a deployment.
  (await import(/* @vite-ignore */ specifier)) as unknown;

/** Whether the libs file actually installed the bridge the editor resolves through. */
const hasShadowBridge = (): boolean =>
  (globalThis as { shadow$bridge?: unknown }).shadow$bridge !== undefined;

export const createPenpotBundleLoader = (
  urls: PenpotBundleUrls,
  importModule: ImportModule = dynamicImport,
): LoadDesignBundle => {
  /**
   * ONE load per loader, shared by every board opened after it.
   *
   * Two boards opened in quick succession must not fetch megabytes twice, and —
   * more importantly — must not evaluate the editor twice: it registers its own
   * globals and a web worker, and a second evaluation would leave two of them.
   */
  let pending: Promise<DesignBundle> | undefined;

  const load = async (): Promise<DesignBundle> => {
    // Before the editor evaluates, so its first paint has styles rather than
    // flashing an unstyled tree. A no-op when no cssUrl is configured.
    if (urls.cssUrl !== undefined) ensureStylesheet(urls.cssUrl);
    await importModule(urls.libsUrl);
    if (!hasShadowBridge()) {
      // Named here rather than left to fail inside the editor. Without this the
      // symptom is a stack deep in compiled ClojureScript naming a module
      // nobody has heard of, and the actual fault — a libs file that is a stale
      // build, a 404 served as an HTML error page, or the two URLs swapped — is
      // invisible.
      throw new Error(
        `The Penpot libs bundle at ${urls.libsUrl} did not define shadow$bridge. ` +
          "It must be the esbuild output for the embed target, and it must load " +
          "before the compiled editor.",
      );
    }
    return asDesignBundle(await importModule(urls.bundleUrl));
  };

  return () => {
    pending ??= load().catch((cause: unknown) => {
      // Forgotten on failure, so a retry can actually retry. A memoised
      // rejection would turn one flaky fetch into a board that never opens
      // again for the lifetime of the tab.
      pending = undefined;
      throw cause instanceof Error ? cause : new Error(String(cause));
    });
    return pending;
  };
};
