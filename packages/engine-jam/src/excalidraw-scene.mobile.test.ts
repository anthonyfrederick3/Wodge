import type { Capability } from "@board-kit/contracts";
import { effectiveTools } from "@board-kit/contracts";
import {
  canvasTheme,
  mobilePalette,
  mobileToolOverride,
  uiOptionsFor,
} from "./excalidraw-scene.ts";

/**
 * Mobile minimal edit mode, as pure decisions.
 *
 * The plan named this file `mount.mobile.test.tsx`, mounting the real canvas and
 * querying its buttons — but jsdom has no layout and Excalidraw cannot render in
 * it, so those queries can only ever find nothing. The decisions the buttons are
 * rendered FROM live in `excalidraw-scene.ts`, and what is pinned here is the same
 * behaviour the plan pinned: a mobile profile offers exactly the tools
 * `effectiveTools` returns, and no native control reaches a tool it excluded.
 * The rendering itself is Playwright's to verify, in Task 18.
 */

const caps = (...capabilities: Capability[]): ReadonlySet<Capability> => new Set(capabilities);

describe("the mobile minimal edit palette", () => {
  it("offers sticky, text and draw on mobile", () => {
    const palette = mobilePalette("mobile", true) ?? [];
    for (const tool of [/sticky/i, /text/i, /draw/i]) {
      expect(palette.some((button) => tool.test(button.label))).toBe(true);
    }
  });

  it("omits shape tools on mobile", () => {
    const palette = mobilePalette("mobile", true) ?? [];
    expect(palette.some((button) => /shape/i.test(button.label))).toBe(false);
  });

  it("offers exactly the edit tools effectiveTools grants, in its order", () => {
    // The wiring this task exists for. A palette that restated the tool list by
    // hand would drift the first time the Stage 0 policy moves — a tool granted
    // there and absent here would be withheld from every mobile user, silently.
    const granted = effectiveTools(caps("edit"), "mobile", "jam");
    const buttons = (mobilePalette("mobile", true) ?? []).filter((b) => b.tool !== "select");
    expect(buttons.map((b) => b.tool)).toEqual(granted);
  });

  it("keeps a way back to selection", () => {
    // Not a granted tool — the way OUT of one. Freedraw does not return to
    // selection after a stroke, so a palette without this strands the user in the
    // last tool they picked, unable to move or delete anything again.
    const palette = mobilePalette("mobile", true) ?? [];
    expect(palette[0]?.activates).toBe("selection");
  });

  it("names a real canvas tool for every button", () => {
    // The labels speak jam ("sticky"); `setActiveTool` speaks Excalidraw. A button
    // whose `activates` is not one of Excalidraw's tool types would throw inside
    // the canvas on tap — on the device this palette exists for.
    const palette = mobilePalette("mobile", true) ?? [];
    expect(Object.fromEntries(palette.map((b) => [b.tool, b.activates]))).toEqual({
      select: "selection",
      sticky: "rectangle",
      text: "text",
      draw: "freedraw",
    });
  });

  it("offers a reader no palette at all", () => {
    // The engine re-checks before committing, but the buttons still should not
    // exist: a visible sticky button that silently does nothing reads as broken.
    expect(mobilePalette("mobile", false)).toEqual([]);
  });

  it("leaves web and desktop on the native toolbar, under the identical grant", () => {
    // The proof that the mobile constraint is a surface decision, not a permission
    // one: same capability, and only the profile decides whether the native
    // toolbar — shapes and all — is replaced.
    expect(mobilePalette("web", true)).toBeNull();
    expect(mobilePalette("desktop", true)).toBeNull();
  });
});

describe("the native image tool by profile", () => {
  it("withholds it on mobile and keeps it elsewhere", () => {
    // `tools.image` is the one per-tool toggle 0.18 exposes. The palette already
    // replaces the mobile toolbar wholesale, but insert-image is also reachable by
    // drag-drop and the command palette — and its file picker covers a phone
    // screen entirely.
    expect(uiOptionsFor("mobile", true).tools.image).toBe(false);
    expect(uiOptionsFor("web", true).tools.image).toBe(true);
    expect(uiOptionsFor("desktop", true).tools.image).toBe(true);
  });
});

describe("tools reached around the hidden toolbar", () => {
  // CSS hides the toolbar; it cannot see a keystroke. A hardware keyboard on a
  // tablet reaches every tool through shortcuts and the command palette, so the
  // active tool is checked on each state report and snapped back.
  it("snaps an excluded tool back to selection on a mobile editor", () => {
    for (const tool of ["ellipse", "diamond", "arrow", "line", "eraser", "embeddable"]) {
      expect(mobileToolOverride("mobile", true, tool)).toBe("selection");
    }
  });

  it("leaves the palette's own tools and the ways around the board alone", () => {
    // `hand` is how a phone pans — snapping it away makes the board unscrollable
    // the moment someone toggles it.
    for (const tool of ["selection", "hand", "freedraw", "text"]) {
      expect(mobileToolOverride("mobile", true, tool)).toBeNull();
    }
  });

  it("admits a borrowed tool only while a palette tap has armed it", () => {
    // Sticky borrows Excalidraw's rectangle, which the mobile policy excludes.
    // Admitted wholesale, every keyboard shortcut reopens the shape tool — the
    // exact hole hiding the toolbar was supposed to close.
    expect(mobileToolOverride("mobile", true, "rectangle", null)).toBe("selection");
    expect(mobileToolOverride("mobile", true, "rectangle", "rectangle")).toBeNull();
    // Arming one borrowed tool does not open any other excluded one.
    expect(mobileToolOverride("mobile", true, "ellipse", "rectangle")).toBe("selection");
  });

  it("reads the canvas theme, defaulting to light", () => {
    // The palette renders outside Excalidraw's root, so its theme--dark variables
    // never reach it; this is what the wrapper mirrors instead.
    expect(canvasTheme({ theme: "dark" })).toBe("dark");
    expect(canvasTheme({ theme: "light" })).toBe("light");
    expect(canvasTheme({})).toBe("light");
    expect(canvasTheme({ theme: 7 })).toBe("light");
  });

  it("never snaps on desktop or web", () => {
    expect(mobileToolOverride("desktop", true, "ellipse")).toBeNull();
    expect(mobileToolOverride("web", true, "ellipse")).toBeNull();
  });

  it("stays out of a read-only session's way", () => {
    // viewModeEnabled locks the tools already; a snap-back on top would fight
    // Excalidraw's own view mode.
    expect(mobileToolOverride("mobile", false, "ellipse")).toBeNull();
  });

  it("ignores a state report with no readable tool", () => {
    expect(mobileToolOverride("mobile", true, undefined)).toBeNull();
    expect(mobileToolOverride("mobile", true, { type: "ellipse" })).toBeNull();
  });
});
