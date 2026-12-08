import { useEffect, useRef } from "react";
import { useDataLayer } from "../data/data-layer-context";
import { pushToast } from "../lib/toast";
import { importLibraryFromLink, parseAddLibraryHash } from "./add-library-link";

/**
 * Completes an `#addLibrary` deep link once the user is signed in.
 *
 * The link lands in a fresh tab, which by policy starts signed out (IL-4:
 * nothing durable holds a token), so the import cannot run at load — but the
 * app never navigates through sign-in, so the fragment simply WAITS in the
 * URL until `signedIn` flips. And a link can also land in a tab that is
 * ALREADY signed in — the browser reusing a tab, or a second pack added from
 * the same store visit — where only the hash changes and no effect re-runs;
 * `hashchange` is the wake-up for that.
 *
 * Imports run ONE at a time, and the hash is the queue: a link arriving while
 * another is importing just sits in the URL — two concurrent imports would
 * race their read-merge-write saves over a store with no compare-and-swap —
 * and the settling import re-attempts, which picks the waiting link up. The
 * fragment is consumed only by the import it belongs to, and only on a
 * settled verdict: success and a hopeless pack both consume it; a fetch that
 * failed leaves it for a reload (or the next link) to retry.
 *
 * This hook OWNS the fragment, even with a canvas mounted: Excalidraw's own
 * `#addLibrary` handling lives in its `useHandleLibrary` hook, which nothing
 * here calls — verified against the installed 0.18.1 bundle, whose only
 * `hashchange` listener is registered inside that hook. The canvas never
 * races this one for the fragment.
 */
export function useAddLibraryImport(signedIn: boolean): void {
  const layer = useDataLayer();
  /** The link importing NOW. One at a time; doubles as the reentry guard for
   *  re-renders, StrictMode's double mount, and repeated `hashchange`s. */
  const inFlight = useRef<string | null>(null);
  /**
   * The LATEST effect's attempt. A settle handler belongs to the closure that
   * started the import, which a re-run effect (auth or layer change) has
   * already deactivated — calling its own `attempt` would no-op and strand a
   * retained fragment until the next hash event. Through this ref, the settle
   * always wakes the closure that is actually live.
   */
  const attemptRef = useRef<(skipUrl?: string) => void>(() => undefined);

  useEffect(() => {
    if (!signedIn) return;
    let active = true;

    // `skipUrl`: the link that just failed non-terminally. It stays in the
    // hash for a RELOAD to retry — re-attempting it here would spin an
    // immediate retry loop against a store that just refused it.
    const attempt = (skipUrl?: string): void => {
      if (!active || inFlight.current !== null) return;
      const packUrl = parseAddLibraryHash(window.location.hash);
      if (packUrl === null || packUrl === skipUrl) return;
      inFlight.current = packUrl;

      // Only OUR link: a newer link may have replaced the hash while this
      // import ran, and clearing that would silently drop its pack.
      const consumeFragment = (): void => {
        if (parseAddLibraryHash(window.location.hash) !== packUrl) return;
        history.replaceState(null, "", window.location.pathname + window.location.search);
      };
      importLibraryFromLink(layer, packUrl).then(
        (added) => {
          consumeFragment();
          inFlight.current = null;
          pushToast(
            added > 0
              ? `Added ${String(added)} item${added === 1 ? "" : "s"} to your board library`
              : "Those assets are already in your board library",
            "info",
          );
          attemptRef.current();
        },
        (cause: unknown) => {
          const hopeless =
            cause instanceof Error && /not an excalidraw library/i.test(cause.message);
          if (hopeless) consumeFragment();
          inFlight.current = null;
          pushToast(
            `Couldn't add the asset library${cause instanceof Error ? `: ${cause.message}` : ""}`,
          );
          attemptRef.current(hopeless ? undefined : packUrl);
        },
      );
    };

    attemptRef.current = attempt;
    const onHashChange = (): void => {
      attempt();
    };
    attempt();
    window.addEventListener("hashchange", onHashChange);
    return () => {
      active = false;
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [signedIn, layer]);
}
