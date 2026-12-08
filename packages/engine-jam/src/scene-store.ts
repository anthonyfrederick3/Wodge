import type { JamElement } from "./document.ts";

/**
 * The bridge between an imperative `update()` and React's render loop.
 *
 * Its own file because a module that exports both a component and a plain function
 * breaks React fast refresh, which this repo enforces with `--max-warnings=0`.
 */

export interface Store {
  subscribe: (onChange: () => void) => () => void;
  read: () => {
    readonly elements: readonly JamElement[];
    readonly canEdit: boolean;
    readonly canComment: boolean;
    readonly annotated: readonly string[];
  };
}

/**
 * A tiny store, because `update()` is imperative and React is not.
 *
 * `useSyncExternalStore` rather than a captured `setState`: the handle can be called
 * before the first render commits — the engine publishes its index during mount —
 * and a setter captured from a not-yet-rendered component would be undefined.
 */
export const createStore = (initial: {
  readonly elements: readonly JamElement[];
  readonly canEdit: boolean;
  readonly canComment: boolean;
  readonly annotated: readonly string[];
}): Store & { write: (next: typeof initial) => void } => {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    read: () => snapshot,
    write: (next) => {
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
};
