import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { DataLayerEvent } from "@chat/contracts/events";

/** The single Tauri event channel the Rust sync-forwarder emits our events on. */
export const MX_EVENT = "mx://event";

/**
 * Bridge the Rust backend's forwarded sync events onto the data layer's own bus.
 * The backend runs `matrix-sdk`'s sync loop, converts each delta to a
 * `DataLayerEvent`, and emits it as a single Tauri event ({@link MX_EVENT}) whose
 * payload IS that `DataLayerEvent`; this re-dispatches each to `emit` so the
 * central router upstream is unchanged — only the source of the emit differs from
 * the web layer. Returns the Tauri unlisten fn (call it on logout/teardown).
 */
export async function bridgeTauriEvents(emit: (e: DataLayerEvent) => void): Promise<UnlistenFn> {
  return listen<DataLayerEvent>(MX_EVENT, (evt) => {
    emit(evt.payload);
  });
}
