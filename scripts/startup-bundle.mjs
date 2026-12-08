/**
 * What a cold start actually fetches, and what must not be in it.
 *
 * Excalidraw is the largest dependency this app has. It belongs in a chunk nobody
 * loads until they open a board, and "belongs in" is not something a comment can
 * enforce: one static import anywhere in the graph silently pulls it into the entry
 * and every user pays for it on every visit.
 *
 * The walk follows STATIC imports only. That is the whole point — a dynamic import
 * is the boundary being checked, so following it would make the check pass no matter
 * how the code was written.
 */

/** Anything whose presence in a startup chunk is a regression. */
// The pattern matches markers of the LIBRARY'S OWN CODE — its class-name string
// literals, which survive minification — never the bare word: the eager chunk
// legitimately contains `mountExcalidrawSurface`, the property name an accessor
// reads off the dynamically imported module, and a word-level pattern flagged
// exactly that on the first real wiring.
export const LAZY_ONLY = [
  {
    name: "Excalidraw",
    pattern: /excalidraw-container|excalidraw-wysiwyg|excalidraw-textEditorContainer/i,
  },
  {
    // Design-dossier layer 2: shaders are lazy-only (75.6 kB gzip), mounted only
    // while an AI presence surface is visible. Not installed yet — the gate waits
    // for the phase-3 orb so a future eager import fails CI instead of shipping.
    name: "@paper-design/shaders",
    pattern: /paper-design|neuro-noise|mesh-gradient/i,
  },
  {
    // The Penpot-derived design editor: 5.7 MB raw of compiled ClojureScript in
    // the fork's embed build, plus the esbuild libs file it resolves its npm
    // requires through. By an order of magnitude the largest thing this app
    // could ship, and it belongs in a chunk nobody fetches until they open a
    // DESIGN board — not merely any board.
    //
    // Not in the build yet: nothing imports @chat/engine-design, and the engine
    // takes its bundle through an injected loader whose specifiers are runtime
    // URLs (packages/engine-design/src/load-bundle.ts), so there is no static
    // edge for a bundler to follow. Named here for the reason the shaders entry
    // above is: the gate has to exist before the wiring, or the first eager
    // import ships instead of failing CI.
    //
    // Markers the BUILD owns — the editor's own namespace strings, which survive
    // minification because the CLJS module registry is keyed by them, and
    // shadow-cljs's export marker. Deliberately NOT `shadow$bridge`: the loader
    // reads that global by name, is cheap, and may legitimately sit in the eager
    // chunk — a pattern matching it would flag the very module whose job is to
    // keep Penpot out of startup, which is the mistake the Excalidraw entry
    // above records making once already.
    name: "Penpot",
    pattern: /app\.main\.ui\.workspace|shadow\$provide/,
  },
  {
    // ~280 kB gzip, and the rule it obeys is stated in src/main.tsx: the SDK
    // belongs in the chunk the data layer's dynamic import lands in. It got in
    // once already — ceremony modules in the eager graph importing `EventType`
    // and friends as VALUES, which put startup JS at 453 kB against a 200 kB
    // budget — and the budget alone reported that as an anonymous overage. Named
    // here so the next one says what leaked and where.
    //
    // Namespaced string literals the LIBRARY owns, per this file's rule: bare
    // words like `syncApi` or `matrix` would flag our own eager code, and the
    // protocol constants ceremony code legitimately restates
    // (`m.room.power_levels`, `RoomState.events` — see
    // src/board/ceremonies/sdk-constants.ts) are deliberately not among these.
    name: "matrix-js-sdk",
    pattern: /org\.matrix\.msc|io\.element\.|m\.megolm_backup/,
  },
];

/**
 * Startup byte budget (design-dossier phase 0, bundle governance).
 *
 * Measured 2026-07-31 on the phase-0 tree (tokens + tw-animate-css in):
 *   eager JS 557,035 B raw / 171,193 B gzip · eager CSS 42,205 B / 8,194 B gzip.
 * Headroom covers the dossier's full juice pass (roadmap caps: +5 kB gzip for
 * phase 1, +25 kB for phase 2 INCLUDING a motion library we deliberately did
 * not install — the pass is CSS-only). Exceeding the budget fails CI; raise it
 * only with a measured justification recorded here.
 */
export const STARTUP_BUDGET = {
  jsGzipBytes: 200_000,
  cssGzipBytes: 14_000,
};

/**
 * Every file a browser fetches before it has done anything.
 *
 * From the entry chunks outward through `imports` and `css`, never through
 * `dynamicImports`. Vite's manifest is the source rather than parsing the built
 * JavaScript, because it is what the bundler actually recorded.
 */
export const eagerFiles = (manifest) => {
  const seen = new Set();
  const queue = Object.keys(manifest).filter((key) => manifest[key]?.isEntry === true);

  while (queue.length > 0) {
    const key = queue.pop();
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    const chunk = manifest[key];
    if (chunk === undefined) continue;
    for (const next of chunk.imports ?? []) queue.push(next);
  }

  const files = [];
  for (const key of seen) {
    const chunk = manifest[key];
    if (chunk === undefined) continue;
    if (typeof chunk.file === "string") files.push(chunk.file);
    for (const css of chunk.css ?? []) files.push(css);
  }
  return files;
};

/** Files a browser fetches only after something asks for them. */
export const lazyFiles = (manifest) => {
  const eager = new Set(eagerFiles(manifest));
  const files = [];
  for (const chunk of Object.values(manifest)) {
    if (typeof chunk.file === "string" && !eager.has(chunk.file)) files.push(chunk.file);
    for (const css of chunk.css ?? []) {
      if (!eager.has(css)) files.push(css);
    }
  }
  return files;
};

/**
 * Which startup files carry something that should have been lazy.
 *
 * `read` is injected so the walk can be tested against a manifest and contents that
 * were never built — a check that could only run after a real build could not be
 * shown to fail when it should.
 */
export const offenders = (manifest, read, subjects = LAZY_ONLY) => {
  const found = [];
  for (const file of eagerFiles(manifest)) {
    const content = read(file);
    if (content === undefined) continue;
    for (const subject of subjects) {
      if (subject.pattern.test(content)) found.push({ file, name: subject.name });
    }
  }
  return found;
};

/** Whether a subject is present in the build at all, so a pass cannot be vacuous. */
export const presence = (manifest, read, subjects = LAZY_ONLY) =>
  subjects.map((subject) => ({
    name: subject.name,
    inBuild: [...eagerFiles(manifest), ...lazyFiles(manifest)].some((file) => {
      const content = read(file);
      return content !== undefined && subject.pattern.test(content);
    }),
  }));
