// The one bus live updates arrive on.

import type { ClientEvents, EventName } from './contract';

type Handler = (payload: never) => void;

export class EventBus {
  private handlers = new Map<EventName, Set<Handler>>();

  on<N extends EventName>(name: N, fn: (payload: ClientEvents[N]) => void): () => void {
    const set = this.handlers.get(name) ?? new Set<Handler>();
    this.handlers.set(name, set);
    set.add(fn);
    return () => void set.delete(fn);
  }

  emit<N extends EventName>(name: N, payload: ClientEvents[N]): void {
    for (const fn of this.handlers.get(name) ?? []) (fn as (p: ClientEvents[N]) => void)(payload);
  }
}
