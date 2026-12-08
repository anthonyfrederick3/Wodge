import { effectiveTools } from "@board-kit/contracts";
import type { SurfaceProfile, Tool } from "@board-kit/contracts";
import type { JamElement } from "./document.ts";

/**
 * Translation between Excalidraw's scene and the engine's own view of it.
 *
 * Separated from the React glue in `mount.tsx` on purpose. jsdom has no layout and
 * Excalidraw needs measurable dimensions, so anything left inside the component is
 * untestable here — and everything with a decision in it is in this file instead.
 * What remains over there is `createRoot` and one JSX element.
 */

/** The subset of an Excalidraw element the engine reads. Its own type is enormous. */
interface SceneElement {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly text?: unknown;
  readonly containerId?: unknown;
  readonly frameId?: unknown;
  readonly name?: unknown;
  readonly label?: unknown;
  readonly x?: unknown;
  readonly y?: unknown;
  readonly width?: unknown;
  readonly height?: unknown;
  readonly isDeleted?: unknown;
  readonly startBinding?: unknown;
  readonly endBinding?: unknown;
  /**
   * Everything else Excalidraw sends. Opaque here and carried through untouched — a
   * scene is not the engine's to edit down.
   */
  readonly [field: string]: unknown;
}

const bindingOf = (value: unknown): { readonly elementId: string } | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const { elementId } = value as { elementId?: unknown };
  return typeof elementId === "string" && elementId !== "" ? { elementId } : undefined;
};

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/**
 * Excalidraw's scene, reduced to `JamElement`s.
 *
 * DELETED elements are KEPT, flag and all. A delete propagates as a flag rather than
 * an absence, so a client that stripped them would send back a scene with the
 * element simply missing, and a peer that still holds it would read that as no
 * change — resurrecting what somebody deleted. `extractIndex` is what excludes them,
 * because the index is what search and anchoring read.
 *
 * Elements missing an id are dropped: the id is what a comment anchors to and what a
 * connector names, so an element that cannot be referred to cannot be one.
 */
export const toJamElements = (scene: readonly SceneElement[]): readonly JamElement[] => {
  const elements: JamElement[] = [];
  for (const element of scene) {
    // Tombstones are carried THROUGH here and dropped by the index projection. The
    // document is the whole scene, including what undo can restore; dropping them at
    // this layer would commit a scene other clients cannot undo from.
    if (typeof element.id !== "string" || element.id === "") continue;
    const startBinding = bindingOf(element.startBinding);
    const endBinding = bindingOf(element.endBinding);
    // SPREAD FIRST, then normalise the named fields over the top.
    //
    // Rebuilding an element from its named fields alone would commit a scene stripped
    // of every stroke colour, font, point list and seed the user drew with — each
    // edit silently flattening the board's appearance — and would drop the version
    // fields reconciliation decides by, so two clients could not merge at all.
    // What the engine does not name, it carries.
    elements.push({
      ...(element as Record<string, unknown>),
      id: element.id,
      type: typeof element.type === "string" ? element.type : "unknown",
      x: numberOr(element.x, 0),
      y: numberOr(element.y, 0),
      width: numberOr(element.width, 0),
      height: numberOr(element.height, 0),
      ...(startBinding === undefined ? {} : { startBinding }),
      ...(endBinding === undefined ? {} : { endBinding }),
    });
  }
  return elements;
};

/**
 * Whether one element differs from the copy the engine last saw.
 *
 * By Excalidraw's OWN change counter where there is one: `version` is incremented on
 * every change to an element and `versionNonce` regenerated with it, so comparing
 * them catches every edit — including the ones that touch a field this module never
 * names, like a stroke colour, a font size or a moved point.
 *
 * Comparing a fixed list of fields is what made this wrong twice: once when
 * tombstones moved into the document and a delete stopped registering, and again
 * when the document became a passthrough and every styling edit did. A list has to
 * be widened by hand each time the document carries more; a change counter does not.
 *
 * Without versions — a scene written by something that does not keep them — it falls
 * back to comparing the serialised element. That can report a change when only key
 * ORDER differs, which costs a redundant commit. The asymmetry is deliberate: a
 * false positive writes the same scene twice, a false negative loses the user's work.
 */
const elementChanged = (before: JamElement, after: JamElement): boolean => {
  if (before.id !== after.id || before.type !== after.type) return true;
  if (typeof before.version === "number" && typeof after.version === "number") {
    return before.version !== after.version || before.versionNonce !== after.versionNonce;
  }
  return JSON.stringify(before) !== JSON.stringify(after);
};

/**
 * Whether a scene differs from the one the engine last saw.
 *
 * Excalidraw calls `onChange` for pointer moves, selection, scroll and zoom — none of
 * which change the document. Forwarding those would mark the board dirty and commit
 * on every mouse move, so the engine would be writing continuously while a user
 * merely looked at a board.
 *
 * Compared element by element rather than by reference: Excalidraw returns a fresh
 * array on every call, so a reference check would report every event as a change and
 * an identity check none of them.
 */
export const sceneChanged = (
  before: readonly JamElement[],
  after: readonly JamElement[],
): boolean => {
  if (before.length !== after.length) return true;
  for (const [index, element] of before.entries()) {
    const next = after[index];
    if (next === undefined) return true;
    if (elementChanged(element, next)) return true;
  }
  return false;
};

/** Excalidraw's selected-element ids, from its app state. */
export const selectedIds = (appState: {
  readonly selectedElementIds?: unknown;
}): readonly string[] => {
  const selected = appState.selectedElementIds;
  if (typeof selected !== "object" || selected === null) return [];
  return Object.entries(selected as Record<string, unknown>)
    .filter(([, isSelected]) => isSelected === true)
    .map(([id]) => id);
};

/**
 * Whether two selections name the same elements, in the same order.
 *
 * Order counts because `selectedIds` derives it from Excalidraw's own key order, so
 * a reorder without a change of membership does not happen — and comparing as sets
 * would cost a pass over both to catch a case that cannot occur.
 */
export const sameIds = (before: readonly string[], after: readonly string[]): boolean =>
  before.length === after.length && before.every((id, index) => id === after[index]);

/**
 * Which parts of Excalidraw's own UI to show.
 *
 * A read-only board still shows the canvas and its zoom controls; what it withholds
 * is everything that writes. `viewModeEnabled` is Excalidraw's own read-only switch
 * and does that wholesale, so this is about the actions that survive it.
 *
 * The mobile profile withholds image and library actions: both open a picker over
 * the canvas, which on a phone covers the board entirely. Jam's full mobile tool
 * policy is Task 15 — this is the shape it will fill in.
 */
export const uiOptionsFor = (
  profile: SurfaceProfile,
  canEdit: boolean,
): {
  readonly canvasActions: Record<string, boolean>;
  readonly tools: { readonly image: boolean };
} => ({
  canvasActions: {
    // Never: the board's title and lifecycle live in Matrix room state, and
    // Excalidraw's own load/save would write a local file nobody else can see.
    loadScene: false,
    saveToActiveFile: false,
    export: false,
    changeViewBackgroundColor: canEdit,
    clearCanvas: canEdit,
    toggleTheme: true,
    saveAsImage: profile === "desktop",
  },
  tools: {
    // The ONE per-tool toggle 0.18 exposes. Off on mobile: the palette already
    // replaces the toolbar wholesale, but insert-image is also reachable by
    // drag-drop and the command palette, and its file picker covers a phone
    // screen entirely.
    image: profile !== "mobile",
  },
});

/** One button of the mobile palette, in jam's vocabulary and Excalidraw's. */
export interface MobileToolButton {
  /** board-kit's name for the tool, and the button's stable key. */
  readonly tool: Tool | "select";
  readonly label: string;
  /** What the button hands `setActiveTool` — Excalidraw's name, not jam's. */
  readonly activates: "selection" | "rectangle" | "freedraw" | "text";
  /**
   * The canvas tool is BORROWED from one the mobile policy excludes. Sticky
   * borrows rectangle, and an allow-list that admitted rectangle wholesale would
   * reopen the shape tool to every keyboard shortcut — so a borrowed tool is
   * allowed only while a palette tap has ARMED it.
   */
  readonly borrowed?: true;
}

/**
 * How each granted edit tool reaches the canvas.
 *
 * `Partial` on purpose: a granted tool with no entry here is a SHELL tool —
 * comment opens a thread, export downloads a file — with nothing for
 * `setActiveTool` to reach. It is skipped rather than thrown on, because the
 * palette renders on every mobile mount and a throw over a widened policy would
 * brick the board; the exactness test against `effectiveTools` is what turns a
 * missing mapping into a red build instead.
 */
const MOBILE_BUTTONS: Partial<Record<Tool, MobileToolButton>> = {
  // Excalidraw has no sticky-note tool. A drawn rectangle is what a sticky IS on
  // this canvas until something richer exists; mapping it to nothing would ship a
  // mobile profile whose first-listed tool does not work.
  // Excalidraw has no sticky-note tool; the button starts Excalidraw's own sticky
  // FLOW — draw a rectangle, double-tap to bind text into it, at which point the
  // index classifies it as a sticky. Borrowed, so only a palette tap opens it.
  sticky: { tool: "sticky", label: "Sticky note", activates: "rectangle", borrowed: true },
  text: { tool: "text", label: "Text", activates: "text" },
  draw: { tool: "draw", label: "Draw", activates: "freedraw" },
};

/**
 * The palette that REPLACES Excalidraw's toolbar on mobile, or `null` where the
 * native toolbar serves.
 *
 * Replacement rather than trimming, because trimming is not available: 0.18's
 * `UIOptions.tools` toggles exactly one tool (`image`), so `effectiveTools`
 * cannot be mapped into it and the native toolbar cannot be narrowed to the
 * mobile set. The surface hides it wholesale (see jam-canvas.css) and renders
 * these buttons instead — driven by the same Stage 0 policy, so "mobile offers
 * less" stays one decision, not two that can disagree.
 *
 * Called with a capability set of `edit` alone: the surface is told `canEdit`
 * and nothing else, deliberately (see surface.ts), and the palette is the EDIT
 * palette — comment, export and inspect are the shell's to offer.
 */
/**
 * The tool a mobile session must SNAP BACK from, or `null` where the active tool
 * is fine.
 *
 * The hidden toolbar is not the only route to a tool: a hardware keyboard on a
 * tablet reaches every one of them through shortcuts and the command palette, and
 * CSS cannot see a keystroke. So the canvas reports each tool change, and one that
 * is not in the mobile set is put back to selection.
 *
 * The allowed set is DERIVED from the palette's own buttons — the policy stays in
 * one place — plus two tools that edit nothing: `selection`, which every snap-back
 * lands on, and `hand`, which is how a phone pans. Snapping the pan tool away
 * would make the board unscrollable the moment someone toggled it.
 *
 * Honest limit, recorded: the snap-back runs on the NEXT state report, so a fast
 * gesture can land one element of an excluded type before it fires. That element
 * commits — it is capability-legal, merely off-palette — and the claim here is
 * that excluded tools do not stay usable, not that they can never touch the scene
 * once.
 */
export const mobileToolOverride = (
  profile: SurfaceProfile,
  canEdit: boolean,
  activeTool: unknown,
  armed: string | null = null,
): "selection" | null => {
  if (profile !== "mobile") return null;
  // Read-only sessions are viewModeEnabled: Excalidraw itself locks the tools,
  // and a snap-back on top would fight its own view mode.
  if (!canEdit) return null;
  if (typeof activeTool !== "string") return null;
  const allowed = new Set<string>(["selection", "hand"]);
  for (const button of mobilePalette(profile, canEdit) ?? []) {
    // A BORROWED canvas tool is admitted only while a palette tap has armed it.
    // Sticky borrows rectangle, and admitting rectangle wholesale would reopen
    // the shape tool to every keyboard shortcut — the exact hole hiding the
    // toolbar was supposed to close.
    if (button.borrowed === true) {
      if (armed === button.activates) allowed.add(button.activates);
    } else {
      allowed.add(button.activates);
    }
  }
  return allowed.has(activeTool) ? null : "selection";
};

/**
 * Excalidraw's current theme, read from its own state report.
 *
 * The mobile palette renders OUTSIDE Excalidraw's root, so the `theme--dark`
 * variables its stylesheet scopes there never reach it — left unread, the palette
 * stays white over a dark board. The wrapper mirrors this onto a class of its own.
 */
export const canvasTheme = (appState: { readonly theme?: unknown }): "dark" | "light" =>
  appState.theme === "dark" ? "dark" : "light";

export const mobilePalette = (
  profile: SurfaceProfile,
  canEdit: boolean,
): readonly MobileToolButton[] | null => {
  if (profile !== "mobile") return null;
  if (!canEdit) return [];
  const buttons: MobileToolButton[] = [
    // Not a granted tool — the way OUT of one. Freedraw does not return to
    // selection after a stroke, so a palette without this strands the user in
    // the last tool they picked, unable to move or delete anything again.
    { tool: "select", label: "Select", activates: "selection" },
  ];
  for (const tool of effectiveTools(new Set<"edit">(["edit"]), "mobile", "jam")) {
    const button = MOBILE_BUTTONS[tool];
    if (button) buttons.push(button);
  }
  return buttons;
};

/** Where a comment marker sits, in VIEWPORT pixels over the canvas. */
export interface MarkerSpot {
  readonly nodeId: string;
  readonly left: number;
  readonly top: number;
}

/**
 * The canvas's own scene→viewport transform, read off the state report it
 * already sends: `screen = (scene + scroll) * zoom`.
 */
export interface CanvasView {
  readonly scrollX: number;
  readonly scrollY: number;
  readonly zoom: number;
}

const viewOf = (appState: {
  readonly scrollX?: unknown;
  readonly scrollY?: unknown;
  readonly zoom?: unknown;
}): CanvasView | null => {
  const zoom = (appState.zoom as { readonly value?: unknown } | undefined)?.value;
  if (
    typeof appState.scrollX !== "number" ||
    typeof appState.scrollY !== "number" ||
    typeof zoom !== "number"
  ) {
    return null;
  }
  return { scrollX: appState.scrollX, scrollY: appState.scrollY, zoom };
};

/** `viewOf`, exported for the canvas's state report; `null` until it says. */
export const canvasView = viewOf;

/**
 * Comment markers for the shapes the shell says carry threads.
 *
 * Pure geometry, tested headlessly — the canvas only places what this
 * computes. Each marker rides its shape's TOP-RIGHT corner. A deleted shape's
 * thread still exists (the panel calls it unanchored); its marker does not,
 * because there is nothing on the canvas to mark. An id the scene has never
 * held is skipped for the same reason.
 */
export const commentMarkers = (
  elements: readonly JamElement[],
  annotated: readonly string[],
  view: CanvasView,
): readonly MarkerSpot[] => {
  const wanted = new Set(annotated);
  return elements
    .filter(
      (element) =>
        wanted.has(element.id) &&
        element.isDeleted !== true &&
        Number.isFinite(element.x) &&
        Number.isFinite(element.y) &&
        Number.isFinite(element.width),
    )
    .map((element) => ({
      nodeId: element.id,
      left: (element.x + element.width + view.scrollX) * view.zoom,
      top: (element.y + view.scrollY) * view.zoom,
    }));
};
