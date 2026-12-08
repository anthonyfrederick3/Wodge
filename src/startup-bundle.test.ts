import {
  LAZY_ONLY,
  eagerFiles,
  lazyFiles,
  offenders,
  presence,
  type Manifest,
} from "../scripts/startup-bundle.mjs";

/**
 * The startup-bundle check, tested against builds that never happened.
 *
 * Lives under `src/` because that and `packages/` are what Vitest collects. It is
 * here rather than beside the script for a reason worth keeping: a check that could
 * only be exercised after `npm run build` could not be shown to FAIL when it should,
 * and today Excalidraw is in no chunk at all — so the real build would pass this
 * check whether or not the check worked.
 */

const CANVAS = /excalidraw-container/i;
const subjects = [{ name: "Excalidraw", pattern: CANVAS }];

/** Entry → static chunk → dynamic chunk, which is the shape being enforced. */
const manifest: Manifest = {
  "index.html": {
    file: "assets/index.js",
    isEntry: true,
    imports: ["_shared.js"],
    dynamicImports: ["_canvas.js"],
    css: ["assets/index.css"],
  },
  "_shared.js": { file: "assets/shared.js" },
  "_canvas.js": { file: "assets/canvas.js", css: ["assets/canvas.css"] },
};

const contents: Record<string, string> = {
  "assets/index.js": "the app",
  "assets/index.css": ".app{}",
  "assets/shared.js": "react and friends",
  "assets/canvas.js": 'the editor: t.className="excalidraw-container"',
  "assets/canvas.css": ".excalidraw-container{}",
};
const read = (file: string): string | undefined => contents[file];

describe("what a cold start fetches", () => {
  it("follows static imports and stylesheets from the entry", () => {
    expect(eagerFiles(manifest).sort()).toEqual([
      "assets/index.css",
      "assets/index.js",
      "assets/shared.js",
    ]);
  });

  it("does not flag the accessor's property name in the eager chunk", () => {
    // The eager chunk necessarily contains `mountExcalidrawSurface` — the
    // property an accessor reads off the dynamically imported module — and a
    // word-level pattern flagged exactly that on the first real wiring. The
    // production pattern matches the library's own class-name literals instead.
    const eagerAccessor = (file: string): string | undefined =>
      file === "assets/index.js"
        ? "const s = (await import." + '("./mount")).mountExcalidrawSurface;'
        : read(file);
    expect(offenders(manifest, eagerAccessor, LAZY_ONLY)).toEqual([]);
  });

  it("does NOT follow dynamic imports", () => {
    // The whole point. Following them would make the check pass no matter how the
    // code was written, which is the failure mode a bundle guard is prone to.
    expect(eagerFiles(manifest)).not.toContain("assets/canvas.js");
    expect(lazyFiles(manifest).sort()).toEqual(["assets/canvas.css", "assets/canvas.js"]);
  });

  it("survives a manifest with no entry at all", () => {
    // A build that produced nothing must not report a clean startup path.
    expect(eagerFiles({ "_orphan.js": { file: "assets/orphan.js" } })).toEqual([]);
  });

  it("does not loop on chunks that import each other", () => {
    const circular: Manifest = {
      "index.html": { file: "a.js", isEntry: true, imports: ["b"] },
      b: { file: "b.js", imports: ["index.html"] },
    };
    expect(eagerFiles(circular).sort()).toEqual(["a.js", "b.js"]);
  });
});

describe("catching a canvas that crept into startup", () => {
  it("passes when it is only reachable dynamically", () => {
    expect(offenders(manifest, read, subjects)).toEqual([]);
  });

  it("fails when a static import pulls it in", () => {
    // The regression this exists for: one `import` instead of `await import` and
    // every user fetches the editor on every visit.
    const eagerCanvas: Manifest = {
      ...manifest,
      "index.html": { ...manifest["index.html"]!, imports: ["_shared.js", "_canvas.js"] },
    };
    // Its stylesheet comes with it: a chunk pulled into startup drags everything it
    // owns, which is the cost being guarded against.
    expect(offenders(eagerCanvas, read, subjects)).toEqual([
      { file: "assets/canvas.js", name: "Excalidraw" },
      { file: "assets/canvas.css", name: "Excalidraw" },
    ]);
  });

  it("fails when only its stylesheet crept in", () => {
    // Excalidraw's CSS is imported from the same module as its component, so a
    // stylesheet in the startup path means the component followed it.
    const eagerCss: Manifest = {
      "index.html": {
        file: "assets/index.js",
        isEntry: true,
        css: ["assets/index.css", "assets/canvas.css"],
      },
    };
    expect(offenders(eagerCss, read, subjects)).toEqual([
      { file: "assets/canvas.css", name: "Excalidraw" },
    ]);
  });

  it("reports whether it is in the build at all", () => {
    // So a pass that became vacuous — because nothing imports it any more — is
    // visible rather than silent.
    expect(presence(manifest, read, subjects)).toEqual([{ name: "Excalidraw", inBuild: true }]);
    expect(presence(manifest, () => "nothing to see", subjects)).toEqual([
      { name: "Excalidraw", inBuild: false },
    ]);
  });

  it("ignores a file the manifest names but the build did not write", () => {
    expect(offenders(manifest, () => undefined, subjects)).toEqual([]);
  });
});

describe("catching the design editor that crept into startup", () => {
  /** What the fork's embed build actually contains: its own namespace strings. */
  const PENPOT_CHUNK = 'var a="app.main.ui.workspace.sidebar";export const shadow$provide = {};';

  it("flags the compiled editor when a static import pulls it in", () => {
    // 5.7 MB raw of ClojureScript. It belongs in a chunk nobody fetches until
    // they open a DESIGN board, and one static import anywhere in the graph
    // silently makes every visitor pay for it.
    const eager: Manifest = {
      "index.html": { file: "assets/index.js", isEntry: true, imports: ["_penpot.js"] },
      "_penpot.js": { file: "assets/penpot.js" },
    };
    const read = (file: string): string | undefined =>
      file === "assets/penpot.js" ? PENPOT_CHUNK : "the app";
    expect(offenders(eager, read, LAZY_ONLY)).toEqual([
      { file: "assets/penpot.js", name: "Penpot" },
    ]);
  });

  it("passes when the editor is only reachable through the loader's runtime URLs", () => {
    // The loader names two URLs and reads `globalThis.shadow$bridge` — it is
    // cheap and may sit in the eager chunk. A pattern matching those strings
    // would flag the one module whose whole job is keeping Penpot out of
    // startup, which is exactly how the Excalidraw entry was got wrong once.
    const loader =
      'const u="/penpot/index.js",b="/penpot/embed.js";' +
      "if(globalThis.shadow$bridge===undefined)throw Error();await import(u);";
    const eagerLoader = (file: string): string | undefined =>
      file === "assets/index.js" ? loader : read(file);
    expect(offenders(manifest, eagerLoader, LAZY_ONLY)).toEqual([]);
  });
});

describe("a second entry document is not the app's startup", () => {
  /**
   * `workspace-host.html` is its own document, fetched into an iframe only once
   * someone opens a workspace doc. Summing every `isEntry` chunk charged its
   * weight to the app's cold start — which is not a thing any visitor pays for —
   * and the budget failed on bytes no one downloads.
   */
  const twoEntries: Manifest = {
    "index.html": { file: "assets/index.js", isEntry: true, imports: ["_shared.js"] },
    "workspace-host.html": {
      file: "assets/workspace-host.js",
      isEntry: true,
      imports: ["_shared.js"],
    },
    "_shared.js": { file: "assets/shared.js" },
  };

  it("charges the app's budget only for the app entry's graph", () => {
    expect(eagerFiles(twoEntries, "index.html").sort()).toEqual([
      "assets/index.js",
      "assets/shared.js",
    ]);
  });

  it("still walks every entry when none is named", () => {
    // The offender walk must keep covering all documents: a lazy-only subject
    // must not be able to hide in the second entry just because the byte budget
    // stopped counting it.
    expect(eagerFiles(twoEntries).sort()).toEqual([
      "assets/index.js",
      "assets/shared.js",
      "assets/workspace-host.js",
    ]);
  });

  it("reports an entry that does not exist as fetching nothing", () => {
    expect(eagerFiles(twoEntries, "absent.html")).toEqual([]);
  });
});
