/**
 * Whether we're running inside the Tauri native shell rather than a plain
 * browser. Tauri v2 injects `__TAURI_INTERNALS__` on `window`; v1 used
 * `__TAURI__`. Checked in `selectDataLayer` to pick `TauriDataLayer` over
 * `WebDataLayer` — the same runtime-branch pattern as the E2E seam.
 */
export function isTauri(): boolean {
  return (
    typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}
