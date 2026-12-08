import "@testing-library/jest-dom/vitest";

// jsdom doesn't implement scrollIntoView; the timeline's scroll-to-bottom calls
// it. Provide a no-op so components can call it (tests spy on it as needed).
// Guarded on `Element` so this setup is safe under the `node` environment too
// (the real-homeserver integration suite runs there — no DOM).
if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = function scrollIntoView() {
    // no-op in jsdom (no layout)
  };
}
