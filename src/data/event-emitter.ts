import type { Unsubscribe } from "@chat/contracts/data-layer";
import type { DataLayerEvent, EventByType } from "@chat/contracts/events";

/**
 * The one per-event-type subscriber registry shared by every `MatrixDataLayer`
 * implementation (Web, InMemory, Tauri) — the reusable half of the event
 * contract. Each layer owns one and delegates its `subscribe`/`emit` to it, so
 * the three can't drift.
 *
 * The `handler as (e: DataLayerEvent) => void` cast is the single type-safety
 * pinch point: `subscribe`'s handler is narrowed by `T`, storage erases that back
 * to the union, and `emit` only ever calls handlers from the matching per-type
 * set — so the narrowed event really does match the handler.
 */

/** Where a subscriber's thrown error goes. */
export type EmitterErrorReporter = (error: unknown, event: DataLayerEvent) => void;

export class DataLayerEmitter {
  private readonly listeners = new Map<string, Set<(e: DataLayerEvent) => void>>();

  /**
   * Isolation must not become silence: a handler that throws is stopped from
   * breaking its siblings, but dropping the error would turn a broken consumer
   * into a mystery. Defaults to `console.error`; a host can route it elsewhere.
   */
  private readonly onError: EmitterErrorReporter;

  constructor(onError: EmitterErrorReporter = defaultReporter) {
    this.onError = onError;
  }

  subscribe<T extends DataLayerEvent["type"]>(
    type: T,
    handler: (e: EventByType<T>) => void,
  ): Unsubscribe {
    const set = this.listeners.get(type) ?? new Set<(e: DataLayerEvent) => void>();
    const erased = handler as (e: DataLayerEvent) => void;
    set.add(erased);
    this.listeners.set(type, set);
    return () => {
      set.delete(erased);
      // Otherwise one empty Set is retained for every event type ever
      // subscribed to, for the life of the layer.
      //
      // The identity check is what makes calling a stale handle twice safe. An
      // unsubscribe captures ITS set; once that set is empty and dropped, a new
      // subscriber installs a different one under the same key. A second call
      // to the old handle still sees its own empty set and would delete the
      // replacement — silently unregistering, among other things, the listener
      // that fails an open board closed on demotion.
      if (set.size === 0 && this.listeners.get(type) === set) {
        this.listeners.delete(type);
      }
    };
  }

  /**
   * Reports a subscriber's failure, and cannot itself break the dispatch.
   *
   * `onError` is supplied from outside, so it is a subscriber too. Calling it
   * unguarded would let a faulty logger do precisely what the per-handler
   * `catch` exists to prevent — and on `room.updated` that means a demotion
   * never reaching the listeners that fail an open board closed. The second
   * failure is swallowed rather than reported, because the only channel for
   * reporting it is the one that just failed.
   */
  private report(error: unknown, event: DataLayerEvent): void {
    try {
      this.onError(error, event);
    } catch {
      // Nothing left to tell.
    }
  }

  /**
   * Dispatch to the handlers registered for this event's `type`.
   *
   * Every handler runs, whatever its siblings do. Before this, one throwing
   * subscriber ended the whole dispatch: the boards catalogue never heard that
   * its room changed, and — far worse, since the same event carries
   * `changed: "permissions"` — an open board never heard that the viewer had
   * been demoted, so it did not fail closed.
   */
  emit(event: DataLayerEvent): void {
    const set = this.listeners.get(event.type);
    if (set === undefined) return;
    // Snapshot the list, then re-check membership before each call. The two
    // rules together make delivery well-defined when a handler mutates the set
    // while being called:
    //
    //  - subscribed during this emit  → NOT called until the next one
    //    (it is absent from the snapshot)
    //  - unsubscribed during this emit → NOT called
    //    (the liveness check below catches it)
    //
    // Iterating the live Set instead would either skip a listener or, for a
    // handler that subscribes, loop forever. Skipping the liveness check would
    // call a handler that has already torn down the state it reads.
    for (const handler of [...set]) {
      if (!set.has(handler)) continue;
      try {
        handler(event);
      } catch (error) {
        this.report(error, event);
      }
    }
  }
}

const defaultReporter: EmitterErrorReporter = (error, event) => {
  console.error(`[chat] ${event.type} subscriber threw`, error);
};
