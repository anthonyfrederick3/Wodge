import type { MatrixClient } from "matrix-js-sdk";

/**
 * How ceremony code gets at a Matrix client, and how the rest of the app asks
 * whether ceremonies are possible at all.
 *
 * Ceremonies talk to Matrix through the SDK client directly — room state for
 * the session, per-user room account data for drafts — which the
 * cross-platform `MatrixDataLayer` contract deliberately does not model. The
 * seam is therefore a NARROW accessor on the web layer plus the runtime probe
 * below, so the contract stays clean and nothing outside the web layer names
 * `WebDataLayer`. Layers that lack the accessor (Tauri, InMemory) simply have
 * no ceremonies, which is honest: the desktop build has no SDK client to hand
 * out, and when it needs ceremonies the layer-mediated design replaces this.
 *
 * **Its own module, away from `wiring.ts`.** The probe is what the EAGER
 * surfaces ask — `useRetroLive` on every room-list row, `RoomView` to decide
 * whether "Start retro" exists at all — while `wiring.ts` builds the ceremony
 * itself and pulls the store, the retro flows, the jam engine and board-kit's
 * ceremonies package in behind it. Sharing a module made every visitor fetch
 * that whole stack to answer two questions that are four lines of type
 * checks. The startup budget in `scripts/startup-bundle.mjs` is what noticed.
 */
export interface CeremonyCapableLayer {
  /** The live SDK client when signed in, `null` otherwise. */
  ceremonyClient(): MatrixClient | null;
}

/**
 * The probe: the layer's ceremony client when it implements the accessor and
 * is signed in, `null` otherwise. A runtime `in` check rather than a type
 * cast, because the whole point is that most layers do NOT implement it.
 *
 * The `in` line changes no BEHAVIOUR — the `typeof` line below already rejects
 * a layer that lacks the method, and mutation testing confirms the tests do
 * not notice its removal. It is load-bearing anyway: it is what narrows
 * `object` so the next line may name the property at all, so `tsc` is the gate
 * that keeps it, not the suite.
 */
export const ceremonyClientOf = (layer: unknown): MatrixClient | null => {
  if (typeof layer !== "object" || layer === null) return null;
  if (!("ceremonyClient" in layer)) return null;
  if (typeof layer.ceremonyClient !== "function") return null;
  return (layer as CeremonyCapableLayer).ceremonyClient();
};
