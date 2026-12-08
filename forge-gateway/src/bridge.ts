/**
 * The CHILD half of the app <-> forge postMessage bridge.
 *
 * Served by the gateway at `/forge/_gateway/bridge.js` (NOT proxied to Forgejo)
 * and referenced from Forgejo's `<head>` via the custom template. Serving it —
 * rather than injecting a static file — is how the child learns the EXACT
 * configured app origin: it is the gateway's pinned config value, JSON-encoded
 * into the script so it cannot break out of the string literal. An external
 * same-origin script also survives a future Forgejo `script-src 'self'` CSP.
 *
 * The contract is deliberately STATIC and NARROW:
 * - It posts ONLY `{type:"ready"}`, and ONLY to the exact app origin (never `*`).
 * - It acts ONLY on `{type:"back"}` / `{type:"theme", resolved}` messages that
 *   come from the EXACT app origin AND from `window.parent`.
 * - No wildcard targets, no URL/navigation payloads (Back is history.back(), not
 *   "go to X"), and no sensitive data travels in either direction.
 */
export const bridgeScript = (appOrigin: string): string => {
  const APP_ORIGIN = JSON.stringify(appOrigin);
  return `(function () {
"use strict";
var APP_ORIGIN = ${APP_ORIGIN};
function applyTheme(resolved) {
  if (resolved !== "dark" && resolved !== "light") return;
  var osDark = !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  var pinned = resolved !== (osDark ? "dark" : "light");
  var el = document.documentElement;
  el.classList.toggle("chat-force-dark", pinned && resolved === "dark");
  el.classList.toggle("chat-force-light", pinned && resolved === "light");
}
window.addEventListener("message", function (e) {
  if (e.origin !== APP_ORIGIN) return;          // exact configured app origin
  if (e.source !== window.parent) return;        // exact parent source
  var d = e.data;
  if (!d || typeof d !== "object") return;        // strict schema
  if (d.type === "back") { history.back(); return; }
  if (d.type === "theme") { applyTheme(d.resolved); return; }
});
function ready() {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: "ready" }, APP_ORIGIN);   // exact target, no data
  }
}
ready();
window.addEventListener("load", ready);
})();
`;
};
