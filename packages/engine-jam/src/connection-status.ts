/**
 * Engine-internal transport state, and the surface it is read through.
 *
 * ENGINE-internal on purpose: `BoardEvent` has no connection variant, because
 * the port is shared with an engine that has no transport at all — and a board
 * that has quietly stopped syncing looks identical to one that is working, so
 * the state has to be observable SOMEWHERE. This is that somewhere: the session
 * exposes `status()`/`onStatus()`, and whatever mounted the session renders it.
 */

export type ConnectionStatus = "connecting" | "live" | "reconnecting" | "closed";

export interface ConnectionTracker {
  // Function properties, not methods: they are handed out detached — the
  // session exposes `get`/`onChange` directly as `status`/`onStatus` — and a
  // method type would let a `this`-dependent implementation slip in and break
  // exactly there.
  readonly get: () => ConnectionStatus;
  readonly set: (next: ConnectionStatus) => void;
  readonly onChange: (listener: (status: ConnectionStatus) => void) => () => void;
}

/**
 * The one holder of the current status.
 *
 * Deduplicated at the point of change, not at every caller: every failed
 * reconnect attempt re-asserts "reconnecting", and a listener told the same
 * thing five times cannot tell the repeats from transitions.
 *
 * `closed` is TERMINAL. A session is closed by its owner or by giving up, and
 * both are final — a stale timer or a straggling frame that flipped the status
 * back would revive a board the shell has already torn down.
 */
export const createConnectionTracker = (): ConnectionTracker => {
  let current: ConnectionStatus = "connecting";
  const listeners = new Set<(status: ConnectionStatus) => void>();
  return {
    get: () => current,
    set: (next) => {
      if (next === current || current === "closed") return;
      current = next;
      for (const listener of listeners) listener(next);
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};
