import { describe, it, expect, vi } from "vitest";
import { DataLayerEmitter } from "./event-emitter";

describe("DataLayerEmitter", () => {
  it("dispatches an event only to handlers registered for its type", () => {
    const em = new DataLayerEmitter();
    const roomHandler = vi.fn();
    const sessionHandler = vi.fn();
    em.subscribe("room.updated", roomHandler);
    em.subscribe("session.state", sessionHandler);

    em.emit({ type: "room.updated", roomId: "!a:x" });

    expect(roomHandler).toHaveBeenCalledWith({ type: "room.updated", roomId: "!a:x" });
    expect(sessionHandler).not.toHaveBeenCalled();
  });

  it("stops calling a handler after its unsubscribe runs", () => {
    const em = new DataLayerEmitter();
    const handler = vi.fn();
    const off = em.subscribe("room.removed", handler);

    em.emit({ type: "room.removed", roomId: "!a:x" });
    off();
    em.emit({ type: "room.removed", roomId: "!b:x" });

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("supports multiple handlers for the same type", () => {
    const em = new DataLayerEmitter();
    const a = vi.fn();
    const b = vi.fn();
    em.subscribe("room.updated", a);
    em.subscribe("room.updated", b);
    em.emit({ type: "room.updated", roomId: "!a:x" });
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });
});

describe("DataLayerEmitter — one broken subscriber", () => {
  const ROOM = { type: "room.updated", roomId: "!r:x" } as const;

  it("does not stop the handlers registered after it", () => {
    const emitter = new DataLayerEmitter(() => undefined);
    const later = vi.fn();
    emitter.subscribe("room.updated", () => {
      throw new Error("this subscriber is broken");
    });
    emitter.subscribe("room.updated", later);

    emitter.emit(ROOM);

    // The same event carries `changed: "permissions"`. A broken sibling
    // suppressing it means an open board never hears about a demotion and does
    // not fail closed — which is why this is isolation, not politeness.
    expect(later).toHaveBeenCalledWith(ROOM);
  });

  it("reports the failure rather than swallowing it", () => {
    const onError = vi.fn();
    const emitter = new DataLayerEmitter(onError);
    const boom = new Error("this subscriber is broken");
    emitter.subscribe("room.updated", () => {
      throw boom;
    });

    emitter.emit(ROOM);

    // Isolation must not become silence: a broken consumer that vanishes is a
    // mystery to whoever debugs it next.
    expect(onError).toHaveBeenCalledWith(boom, ROOM);
  });

  it("survives a reporter that throws as well", () => {
    const emitter = new DataLayerEmitter(() => {
      throw new Error("the reporter is broken too");
    });
    const later = vi.fn();
    emitter.subscribe("room.updated", () => {
      throw new Error("this subscriber is broken");
    });
    emitter.subscribe("room.updated", later);

    emitter.emit(ROOM);

    // The reporter is supplied from outside, so it is a subscriber too. An
    // unguarded call to it undoes the isolation it exists to describe.
    expect(later).toHaveBeenCalledWith(ROOM);
  });

  it("keeps delivering on the next emit", () => {
    const emitter = new DataLayerEmitter(() => undefined);
    const later = vi.fn();
    emitter.subscribe("room.updated", () => {
      throw new Error("still broken");
    });
    emitter.subscribe("room.updated", later);

    emitter.emit(ROOM);
    emitter.emit(ROOM);

    expect(later).toHaveBeenCalledTimes(2);
  });
});

describe("DataLayerEmitter — changing subscribers during a dispatch", () => {
  const ROOM = { type: "room.updated", roomId: "!r:x" } as const;

  it("does not call a handler unsubscribed by an earlier one", () => {
    const emitter = new DataLayerEmitter();
    const second = vi.fn();
    const stopSecond = { current: (): void => undefined };
    emitter.subscribe("room.updated", () => {
      stopSecond.current();
    });
    stopSecond.current = emitter.subscribe("room.updated", second);

    emitter.emit(ROOM);

    // Calling it anyway would run a handler against state it has already torn
    // down — the classic unsubscribe-during-teardown crash.
    expect(second).not.toHaveBeenCalled();
  });

  it("does not call a handler subscribed during the same dispatch", () => {
    const emitter = new DataLayerEmitter();
    const late = vi.fn();
    emitter.subscribe("room.updated", () => {
      emitter.subscribe("room.updated", late);
    });

    emitter.emit(ROOM);
    expect(late).not.toHaveBeenCalled();

    // ...but it hears the next one. Iterating the live set instead would either
    // skip listeners or, here, never terminate.
    emitter.emit(ROOM);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("survives a stale unsubscribe called after a replacement subscribes", () => {
    const emitter = new DataLayerEmitter();
    const stopFirst = emitter.subscribe("room.updated", () => undefined);
    stopFirst();

    const replacement = vi.fn();
    emitter.subscribe("room.updated", replacement);
    // Calling an unsubscribe twice is ordinary — a cleanup that runs on both
    // unmount and teardown, say. Without an identity check the second call
    // deletes the REPLACEMENT's registry entry, which for this event type means
    // silently unregistering the listener that fails an open board closed.
    stopFirst();

    emitter.emit(ROOM);
    expect(replacement).toHaveBeenCalledWith(ROOM);
  });

  it("keeps no empty registry entry once the last handler leaves", () => {
    const emitter = new DataLayerEmitter();
    const internals = emitter as unknown as { listeners: Map<string, Set<unknown>> };

    const stop = emitter.subscribe("room.updated", () => undefined);
    expect(internals.listeners.has("room.updated")).toBe(true);
    stop();

    // One retained empty Set per event type ever subscribed to, for the life of
    // the layer. Small, but it never goes away.
    expect(internals.listeners.has("room.updated")).toBe(false);
  });
});
