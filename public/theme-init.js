/*
 * Theme boot — runs before first paint (referenced as the first element in
 * <head>) so the .dark class and theme-color meta are right before any
 * stylesheet applies: zero theme flash on cold start. MUST stay an external
 * file: the app's CSP is script-src 'self', so inline scripts are blocked.
 * Keep in sync with src/hooks/useTheme.ts (same storage key + color mapping).
 */
(function () {
  var setting = "system";
  try {
    var stored = window.localStorage.getItem("chat:theme");
    if (stored === "light" || stored === "dark" || stored === "system") setting = stored;
  } catch {
    /* storage blocked (private mode etc.) — fall back to system */
  }
  var resolved = setting;
  if (setting === "system") {
    resolved =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  }
  document.documentElement.classList.toggle("dark", resolved === "dark");
  var meta = document.querySelector("meta[name='theme-color']");
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    document.head.appendChild(meta);
  }
  meta.setAttribute("content", resolved === "dark" ? "#1b1b1b" : "#fafafa");
})();
