import { Excalidraw } from "@excalidraw/excalidraw";
// Excalidraw ships class-based markup and nothing else. Without its stylesheet the
// toolbar, panels and canvas are unstyled — not degraded, unusable. Imported from
// the browser-only entry, so the headless path still never touches it.
import "@excalidraw/excalidraw/index.css";
// AFTER Excalidraw's stylesheet, because it overrides it: the mobile profile hides
// the native toolbar, which only works if these rules win the cascade.
import "./jam-canvas.css";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  canvasTheme,
  canvasView,
  commentMarkers,
  type CanvasView,
  mobilePalette,
  mobileToolOverride,
  sameIds,
  sceneChanged,
  selectedIds,
  toJamElements,
  uiOptionsFor,
} from "./excalidraw-scene.ts";
import { CommentBubbleIcon } from "./icons.tsx";
import { MobileToolbar } from "./MobileToolbar.tsx";
import type { Store } from "./scene-store.ts";
import type { JamSurfaceOptions } from "./surface.ts";

/**
 * The Excalidraw element, and the store that feeds it.
 *
 * Its own file so `mount.tsx` exports a function and nothing else: a module that
 * exports both a component and a plain function breaks React fast refresh, which
 * this repo enforces rather than merely prefers.
 *
 * Nothing here can be tested in jsdom — Excalidraw needs measurable dimensions —
 * which is why every decision it makes lives in `excalidraw-scene.ts` instead.
 */

export function JamCanvas({ store, options }: { store: Store; options: JamSurfaceOptions }) {
  const { elements, canEdit, canComment, annotated } = useSyncExternalStore(
    store.subscribe,
    store.read,
    store.read,
  );

  /**
   * What was last forwarded upward, so an `onChange` that changed neither is not
   * reported as anything.
   *
   * Excalidraw calls `onChange` for pointer movement, scrolling and zoom as well as
   * for edits, and both of these callbacks reach the shell — a scene change marks
   * the board dirty and commits, a selection re-renders whatever the shell draws
   * around a selection. Unfiltered, ordinary panning would do both continuously.
   *
   * Refs rather than state: comparing against state would re-render on every
   * callback, which is the flood being filtered out. Rather than plain locals, which
   * a render that React discards would reset.
   */
  const lastScene = useRef(elements);
  const lastSelection = useRef<readonly string[]>([]);

  /**
   * Excalidraw's imperative handle, for the mobile palette's `setActiveTool`.
   *
   * A ref rather than state: nothing renders FROM it — the buttons read it on
   * tap — and holding it in state would re-render the canvas once just to store a
   * handle. `?.` covers the gap before Excalidraw reports in: a tap there is
   * dropped, which on a canvas that has not finished mounting is the truth.
   */
  const api = useRef<ExcalidrawImperativeAPI | null>(null);

  /**
   * The latest store scene for the API-ready callback.
   *
   * `initialData` is consumed only once by Excalidraw. A relay update can land
   * before its imperative API is ready, and the callback itself may still be
   * the closure from the first render; this ref makes that ordering irrelevant.
   */
  const latestElements = useRef(elements);
  latestElements.current = elements;

  useEffect(() => {
    const ready = api.current;
    if (ready === null || !sceneChanged(lastScene.current, elements)) return;
    // Advance the echo guard BEFORE updateScene: Excalidraw reports an
    // imperative scene update through onChange, and forwarding that report as
    // a local edit would send every remote reveal back to the relay.
    lastScene.current = elements;
    ready.updateScene({ elements: elements as never });
  }, [elements]);

  /**
   * Re-measure the canvas whenever ANY ancestor scrolls.
   *
   * Excalidraw caches the container's page offsets and refreshes them on its
   * own only for the nearest scrollable ancestor found AT MOUNT
   * (`detectScroll`). Every other scrolling ancestor — the room's scroll
   * pane, the ceremony stage, the window itself — moves the canvas without
   * telling it, and the pointer maths then runs against stale offsets: the
   * cursor lands somewhere other than where it is, by exactly the distance
   * scrolled. Live testing hit it scrolling the page under a board.
   *
   * CAPTURE phase, because scroll events do not bubble: a listener on the
   * window hears an inner container's scroll only on the way down. One rAF
   * coalesces a scroll burst into a single re-measure.
   */
  useEffect(() => {
    let frame = 0;
    const resync = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        api.current?.refresh();
      });
    };
    window.addEventListener("scroll", resync, true);
    return () => {
      window.removeEventListener("scroll", resync, true);
      cancelAnimationFrame(frame);
    };
  }, []);

  /**
   * Recomputed every render on purpose: `canEdit` is live — a capability
   * revocation flows through the store — and a palette captured once would keep
   * offering edit tools to a user whose grant was just withdrawn.
   */
  const palette = mobilePalette(options.profile, canEdit);

  /**
   * The borrowed canvas tool a palette tap has opened, or `null`.
   *
   * Sticky borrows Excalidraw's rectangle, which the mobile policy otherwise
   * excludes — so the snap-back admits it only while this says a palette tap asked
   * for it. A ref, because nothing renders from it: it is read inside `onChange`,
   * and disarmed there the moment the canvas reports any other tool, so a
   * keyboard shortcut pressed after the sticky flow ends is snapped like any
   * other.
   */
  const armed = useRef<string | null>(null);

  /**
   * Whether the user touched the library before its seed resolved. A slow
   * load races the user's own imports; the seed yields to the human — it
   * replaces an UNTOUCHED library only, or a pack imported during the load
   * window would vanish and the stale seed could save back over it.
   */
  const libraryTouched = useRef(false);

  /**
   * Whether THIS canvas is still mounted. The api-identity check cannot say:
   * nothing clears `api.current` on unmount, so a seed resolving after the
   * board closed would still pass it and write into the module-scoped
   * library under whatever board — or account — opened next.
   */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /**
   * The store changing OUTSIDE this canvas — a deep-link import landing
   * while the board is open. MERGED into the palette, never replacing it:
   * the user may hold unsaved edits, and the merge triggers the ordinary
   * `onLibraryChange` → persistence path, which converges the store.
   */
  useEffect(() => {
    const subscribe = options.library?.external;
    if (subscribe === undefined) return;
    return subscribe((items) => {
      if (!alive.current) return;
      void api.current?.updateLibrary({ libraryItems: items as never, merge: true });
    });
  }, [options.library]);

  /**
   * Mirrored from Excalidraw's state report because the palette renders OUTSIDE
   * its root: the theme--dark variables its stylesheet scopes there never reach a
   * sibling, and an unread theme leaves a white palette over a dark board. State,
   * not a ref — the class has to re-render — but written only when it actually
   * flips, which is as rare as the user touching the theme toggle.
   */
  const [theme, setTheme] = useState<"dark" | "light">("light");

  /**
   * The canvas's own scene→viewport transform, mirrored from its state report
   * so the comment markers ride the shapes through every pan and zoom. `null`
   * until the canvas has said — markers drawn under a guessed transform land
   * on the wrong shapes, so none are drawn at all.
   */
  const [view, setView] = useState<CanvasView | null>(null);

  return (
    // The class is what hides the NATIVE toolbar (jam-canvas.css): 0.18 has no
    // per-tool UIOptions to trim it with, so on mobile it is hidden wholesale and
    // the palette below stands in.
    <div
      className={[
        "jam-canvas",
        ...(palette === null ? [] : ["jam-canvas--mobile"]),
        ...(theme === "dark" ? ["jam-canvas--dark"] : []),
      ].join(" ")}
    >
      <Excalidraw
        excalidrawAPI={(ready) => {
          api.current = ready;
          const current = latestElements.current;
          if (sceneChanged(lastScene.current, current)) {
            lastScene.current = current;
            ready.updateScene({ elements: current as never });
          }
          // Seed the asset library HERE, where readiness is a fact rather
          // than a race: the seed resolves through the host's storage, and
          // the api arrives whenever the canvas finishes mounting — awaiting
          // the seed inside the ready callback covers both orders.
          const seed = options.library?.initial;
          if (seed !== undefined) {
            void seed.then((items) => {
              // Applied even when EMPTY: the canvas's library store is
              // module-scoped and outlives boards and accounts in this tab —
              // an empty authoritative answer must clear a previous
              // account's leftovers, or they linger and get saved back. But
              // never over the user's OWN mid-load edits: the seed yields to
              // the human.
              if (!alive.current || api.current !== ready || libraryTouched.current) return;
              void ready.updateLibrary({ libraryItems: items as never });
            });
          }
        }}
        onLibraryChange={(items) => {
          libraryTouched.current = true;
          // Every change, including the echo of our own seed — the
          // persistence layer dedupes by value, so echoes cost nothing.
          options.library?.changed(items);
        }}
        // Excalidraw's own read-only switch. The engine re-checks before committing:
        // this stops the tools appearing, which is a different guarantee.
        viewModeEnabled={!canEdit}
        initialData={{ elements: elements as never, scrollToContent: true }}
        UIOptions={uiOptionsFor(options.profile, canEdit)}
        onChange={(next, appState) => {
          // The toolbar is hidden, but a hardware keyboard still reaches every
          // tool through shortcuts; the state report is where that surfaces, and
          // the snap-back is what makes the mobile tool set a policy rather than
          // a layout.
          const activeTool = (appState as { activeTool?: { type?: unknown } }).activeTool?.type;
          // Disarm the moment the canvas reports anything but the armed tool:
          // Excalidraw returns to selection after a shape is drawn, so the armed
          // window is one sticky long, and a shortcut pressed afterwards is
          // snapped like any other.
          if (armed.current !== null && activeTool !== armed.current) armed.current = null;
          const override = mobileToolOverride(options.profile, canEdit, activeTool, armed.current);
          if (override !== null) api.current?.setActiveTool({ type: override });

          const reported = canvasTheme(appState);
          if (reported !== theme) setTheme(reported);

          const nextView = canvasView(appState);
          if (
            nextView !== null &&
            (view?.scrollX !== nextView.scrollX ||
              view.scrollY !== nextView.scrollY ||
              view.zoom !== nextView.zoom)
          ) {
            setView(nextView);
          }

          const selection = selectedIds(appState);
          if (!sameIds(lastSelection.current, selection)) {
            lastSelection.current = selection;
            options.onSelect(selection);
          }

          const asJam = toJamElements(next);
          if (!sceneChanged(lastScene.current, asJam)) return;
          lastScene.current = asJam;
          options.onChange(asJam);
        }}
      />
      {/*
        Comment markers, riding their shapes. Pointer events stay off the
        LAYER so the canvas underneath keeps every drag; only the markers
        themselves are clickable — and a click is the comment request the
        surface never had a control for.
      */}
      {view !== null && canComment && (
        <div className="jam-comment-markers" aria-hidden={annotated.length === 0}>
          {commentMarkers(elements, annotated, view).map((spot) => (
            <button
              key={spot.nodeId}
              type="button"
              className="jam-comment-marker"
              style={{ left: spot.left, top: spot.top }}
              aria-label="Open comments on this shape"
              onClick={() => {
                options.onCommentRequest(spot.nodeId);
              }}
            >
              {/* A stroke glyph, matching the app's icon language — an emoji
                  marker read as foreign the moment it appeared. */}
              <CommentBubbleIcon />
            </button>
          ))}
        </div>
      )}
      {palette === null ? null : (
        <MobileToolbar
          palette={palette}
          onActivate={(tool) => {
            // Arm BEFORE activating: the state report the activation triggers is
            // what checks the armed tool, and arming after would snap back the
            // very tap that armed it.
            armed.current = tool;
            api.current?.setActiveTool({ type: tool });
          }}
        />
      )}
    </div>
  );
}
