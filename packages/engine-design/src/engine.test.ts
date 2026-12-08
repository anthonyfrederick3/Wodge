import type { BoardEvent, CapabilitySet } from "@board-kit/contracts";
import type { DesignDocument, DesignObject } from "./document.ts";
import { createDesignEngine } from "./engine.ts";
import {
  createDeferredLoad,
  createFakeBundle,
  createMemoryDesignService,
  FIXTURE_OBJECTS,
} from "./test-doubles.ts";

/**
 * Engine behaviour board-kit's suite does not reach.
 *
 * The portable contract covers what every engine owes the shell. These are the
 * consequences specific to an engine whose editor is a multi-megabyte download
 * and whose document lives behind somebody else's service: what happens while
 * that download is in flight, what happens when it never arrives, and what the
 * engine refuses to pretend it can do without a service behind it.
 */

const caps = (...c: ("view" | "comment" | "edit")[]): CapabilitySet => new Set(c);
const BOARD = "board-1";

const settle = async (): Promise<void> => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * A document a test drives directly, and that IGNORES `close`.
 *
 * Deliberately rogue on that one point. The engine's silence after unmount rests
 * on two independent mechanisms — it detaches its subscriptions, and it drops
 * anything that still reaches it — and a well-behaved double can only ever
 * exercise the first. A live transport that has not finished closing is exactly
 * this shape.
 */
const rogueDocument = (): {
  document: DesignDocument;
  drive: {
    selection: (nodeIds: readonly string[]) => void;
    localChange: (objects: readonly DesignObject[]) => void;
    participants: () => void;
  };
  closed: () => boolean;
  /** Subscriptions handed out, and how many the engine gave back. */
  handed: () => number;
  released: () => number;
} => {
  let closed = false;
  let handed = 0;
  let released = 0;
  const selection = new Set<(ids: readonly string[]) => void>();
  const local = new Set<(objects: readonly DesignObject[]) => void>();
  const roster = new Set<() => void>();
  /**
   * An unsubscribe that is COUNTED but not honoured.
   *
   * Both halves matter. Not honouring it keeps the listeners live, which is what
   * lets a test prove the engine's own silence rather than the double's; counting
   * it is what lets a test prove the engine released them at all, which no
   * outside observation can show once the engine has gone quiet.
   */
  const handOut = (): (() => void) => {
    handed += 1;
    return () => {
      released += 1;
    };
  };
  return {
    closed: () => closed,
    handed: () => handed,
    released: () => released,
    drive: {
      selection: (nodeIds) => {
        for (const listener of selection) listener(nodeIds);
      },
      localChange: (objects) => {
        for (const listener of local) listener(objects);
      },
      participants: () => {
        for (const listener of roster) listener();
      },
    },
    document: {
      target: { fileId: "file-1", pageId: "page-1", teamId: "team-1" },
      objects: () => FIXTURE_OBJECTS,
      commit: () => Promise.resolve(),
      onObjects: () => handOut(),
      onLocalChange: (listener) => {
        local.add(listener);
        return handOut();
      },
      onSelection: (listener) => {
        selection.add(listener);
        return handOut();
      },
      onCommentRequest: () => handOut(),
      setEditable: () => undefined,
      participants: () => [],
      onParticipants: (listener) => {
        roster.add(() => {
          listener([]);
        });
        return handOut();
      },
      snapshot: () => Promise.resolve("snapshot-1"),
      close: () => {
        closed = true;
      },
    },
  };
};

const mountEngine = async (
  capabilities: CapabilitySet = caps("view", "comment", "edit"),
): Promise<{
  service: ReturnType<typeof createMemoryDesignService>;
  bundle: ReturnType<typeof createFakeBundle>;
  host: HTMLElement;
  events: BoardEvent[];
  session: Awaited<ReturnType<ReturnType<typeof createDesignEngine>["mount"]>>;
}> => {
  const service = createMemoryDesignService();
  const bundle = createFakeBundle();
  const engine = createDesignEngine({ loadBundle: bundle.load, connect: service.connect });
  const host = document.createElement("div");
  const events: BoardEvent[] = [];
  const session = await engine.mount(host, {
    boardId: BOARD,
    capabilities,
    profile: "desktop",
    onEvent: (event) => events.push(event),
  });
  await settle();
  return { service, bundle, host, events, session };
};

describe("what the engine refuses to pretend", () => {
  it("rejects buildIndex with a not-implemented error when no design service is wired", async () => {
    // The state of the world today: nothing can read a design board's page
    // headlessly. Returning `[]` would be worse than failing — search would stop
    // finding the board, an agent would describe it as empty, and neither
    // caller would have any way to tell that answer from a board that IS empty.
    const bundle = createFakeBundle();
    const service = createMemoryDesignService();
    const engine = createDesignEngine({ loadBundle: bundle.load, connect: service.connect });
    await expect(engine.buildIndex(BOARD)).rejects.toThrow(/not implemented yet/i);
    await expect(engine.buildIndex(BOARD)).rejects.toThrow(/deps\.index is unset/);
  });

  it("rejects renderThumbnail with a not-implemented error when nothing can rasterise", async () => {
    // `engine-jam` falls back to a wireframe SVG here, drawn from a scene it can
    // actually read. This engine can read neither the page nor a raster of it,
    // so the same fallback would be a picture of nothing — recorded over
    // whatever thumbnail the board already had.
    const bundle = createFakeBundle();
    const service = createMemoryDesignService();
    const engine = createDesignEngine({ loadBundle: bundle.load, connect: service.connect });
    await expect(engine.renderThumbnail(BOARD)).rejects.toThrow(/not implemented yet/i);
    await expect(engine.renderThumbnail(BOARD)).rejects.toThrow(/deps\.rasterize is unset/);
  });

  it("projects the service's own shapes rather than echoing whatever it was handed", async () => {
    // The headless port hands back PENPOT shapes and the engine projects them,
    // so the headless index and the mounted one cannot drift into two different
    // answers about the same board.
    const service = createMemoryDesignService();
    const bundle = createFakeBundle();
    const engine = createDesignEngine({
      loadBundle: bundle.load,
      connect: service.connect,
      index: (boardId) => Promise.resolve(service.objects(boardId)),
    });
    const nodes = await engine.buildIndex(BOARD);
    expect(nodes.map((n) => n.nodeId)).toContain("frame-home");
    expect(nodes.some((n) => n.kind === "connector")).toBe(true);
  });
});

describe("while the editor bundle is still downloading", () => {
  it("hands back a live session before the bundle has landed", async () => {
    // The whole reason `mount` does not await the download: the shell gets a
    // board it can render — index, roster, comments — while several megabytes of
    // ClojureScript are still in flight.
    const service = createMemoryDesignService();
    const bundle = createFakeBundle();
    const deferred = createDeferredLoad(bundle.bundle);
    const engine = createDesignEngine({ loadBundle: deferred.load, connect: service.connect });
    const host = document.createElement("div");
    const events: BoardEvent[] = [];
    const session = await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });

    expect(events.some((e) => e.type === "index")).toBe(true);
    expect(events.some((e) => e.type === "roster")).toBe(true);
    expect(bundle.mounts()).toHaveLength(0);
    expect(host.childElementCount).toBeGreaterThan(0);

    await deferred.settle();
    expect(bundle.mounts()).toMatchObject([
      { boardId: BOARD, fileId: "file-board-1", pageId: "page-board-1", teamId: "team-board-1" },
    ]);
    session.unmount();
  });

  it("waits for the document's target to resolve before mounting (whenReady)", async () => {
    // A Penpot-backed document resolves its file/page/team over the network. The
    // engine must not read `target` and mount until that lands, or it mounts
    // undefined — even after the bundle itself is ready.
    const service = createMemoryDesignService();
    const bundle = createFakeBundle();
    let releaseTarget!: () => void;
    const ready = new Promise<void>((resolve) => {
      releaseTarget = resolve;
    });
    const connect = (boardId: string) => ({ ...service.connect(boardId), whenReady: () => ready });
    const engine = createDesignEngine({ loadBundle: bundle.load, connect });
    const host = document.createElement("div");
    const session = await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view", "edit"),
      profile: "desktop",
      onEvent: () => undefined,
    });

    // Bundle is ready, but the target is not — nothing may mount yet.
    await new Promise((r) => setTimeout(r, 0));
    expect(bundle.mounts()).toHaveLength(0);

    releaseTarget();
    await new Promise((r) => setTimeout(r, 0));
    expect(bundle.mounts()).toMatchObject([
      { boardId: BOARD, fileId: "file-board-1", pageId: "page-board-1", teamId: "team-board-1" },
    ]);
    session.unmount();
  });

  it("pushes live editability to the mounted editor so a demotion narrows its chrome", async () => {
    // The gateway refuses a demoted user's write regardless; this is the UI in
    // front of that — the editor stops SHOWING editable controls at once, rather
    // than only when a commit is rejected.
    const { bundle, session } = await mountEngine(caps("view", "comment", "edit"));
    const mounted = bundle.mounts()[0] as unknown as {
      editable: { get: () => boolean; subscribe: (cb: (v: boolean) => void) => () => void };
    };
    expect(mounted.editable.get()).toBe(true);

    const seen: boolean[] = [];
    mounted.editable.subscribe((v) => seen.push(v));
    session.setCapabilities(caps("view", "comment")); // edit revoked

    expect(seen).toContain(false);
    expect(mounted.editable.get()).toBe(false);
    session.unmount();
  });

  it("accepts a capability change and applies the LATEST one when the editor arrives", async () => {
    // Buffering, and the reason for it: a revocation issued during the download
    // must not be overtaken by the grant the mount started with. The editor is
    // told once, with what the grant says at the moment it exists.
    const service = createMemoryDesignService();
    const bundle = createFakeBundle();
    const deferred = createDeferredLoad(bundle.bundle);
    const engine = createDesignEngine({ loadBundle: deferred.load, connect: service.connect });
    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: () => undefined,
    });

    expect(() => {
      session.setCapabilities(caps("view", "comment"));
    }).not.toThrow();
    // Nothing to apply it to yet — and nothing pretending otherwise.
    expect(service.editableCalls()).toEqual([]);

    await deferred.settle();
    // Never told `true`: the revocation was issued first and it is the one that
    // reaches the editor.
    expect(service.editableCalls()).toEqual([false]);
    session.unmount();
  });

  it("does not mount the editor when unmount wins the race", async () => {
    // A board switch during the download. Mounting here would paint an editor
    // into a detached wrapper, keep Penpot's listeners alive, and hold the board
    // id in the bundle's root registry against the NEXT session for that board.
    const service = createMemoryDesignService();
    const bundle = createFakeBundle();
    const deferred = createDeferredLoad(bundle.bundle);
    const engine = createDesignEngine({ loadBundle: deferred.load, connect: service.connect });
    const host = document.createElement("div");
    const events: BoardEvent[] = [];
    const session = await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });
    const before = events.length;

    session.unmount();
    await deferred.settle();

    expect(bundle.mounts()).toHaveLength(0);
    expect(bundle.live()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
    // And the port's silence rule holds across the race: the load resolving is
    // itself a chance to emit, and nothing may.
    expect(events).toHaveLength(before);
  });

  it("keeps the session alive when the bundle never arrives", async () => {
    // Offline, or an asset path that 404s. The document is still live —
    // comments, presence and the index all still work — so tearing the session
    // down would lose more than it saves. The port has no event for it, so the
    // failure is logged rather than invented into one.
    const failure = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const service = createMemoryDesignService();
    const bundle = createFakeBundle();
    const deferred = createDeferredLoad(bundle.bundle);
    const engine = createDesignEngine({ loadBundle: deferred.load, connect: service.connect });
    const events: BoardEvent[] = [];
    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });

    await deferred.fail(new Error("Failed to fetch"));
    expect(failure).toHaveBeenCalledWith(
      "[engine-design] the design editor bundle failed to load:",
      expect.any(Error),
    );

    const before = events.filter((e) => e.type === "index").length;
    service.remoteChange([...FIXTURE_OBJECTS]);
    await settle();
    expect(events.filter((e) => e.type === "index").length).toBeGreaterThan(before);
    session.unmount();
    failure.mockRestore();
  });
});

describe("teardown", () => {
  it("goes silent even when the document keeps talking after close", async () => {
    // The second of the two mechanisms behind the port's silence rule. A
    // well-behaved document detaches on close and would let an engine pass this
    // by accident; a transport still closing does not, and the shell has already
    // dropped the state a late event would land in.
    const rogue = rogueDocument();
    const bundle = createFakeBundle();
    const engine = createDesignEngine({ loadBundle: bundle.load, connect: () => rogue.document });
    const events: BoardEvent[] = [];
    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });
    await settle();

    session.unmount();
    expect(rogue.closed()).toBe(true);
    const count = events.length;

    rogue.drive.selection(["frame-home"]);
    rogue.drive.localChange(FIXTURE_OBJECTS);
    rogue.drive.participants();
    await settle();

    expect(events).toHaveLength(count);
  });

  it("gives back every subscription it took", async () => {
    // Silence is not the whole of teardown. A listener left registered still
    // RUNS — projecting an index, starting a commit — for a session the shell
    // has already forgotten, and it holds that session's closure alive with it.
    // Nothing outside can observe that once the engine has stopped emitting, so
    // the double counts what it handed out against what it got back.
    const rogue = rogueDocument();
    const bundle = createFakeBundle();
    const engine = createDesignEngine({ loadBundle: bundle.load, connect: () => rogue.document });
    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: () => undefined,
    });
    await settle();
    expect(rogue.handed()).toBeGreaterThan(0);
    expect(rogue.released()).toBe(0);

    session.unmount();
    expect(rogue.released()).toBe(rogue.handed());
  });

  it("takes the editor down through the bundle, by board id", async () => {
    const { bundle, host, session } = await mountEngine();
    expect(bundle.live()).toEqual([BOARD]);
    session.unmount();
    expect(bundle.unmounts()).toEqual([BOARD]);
    expect(bundle.live()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
  });

  it("does not let a stale session unmount the editor a newer one owns", async () => {
    // The embed bundle keys its roots by BOARD id, not by session. Two mounts of
    // one board overlap during a fast switch (and under React's strict-mode
    // double invoke), and the older session's teardown arriving second would
    // otherwise pull the live editor out from under the newer one — a connected
    // session over an empty rectangle, with nothing in the log.
    const service = createMemoryDesignService();
    const bundle = createFakeBundle();
    const engine = createDesignEngine({ loadBundle: bundle.load, connect: service.connect });
    const open = async () => {
      const session = await engine.mount(document.createElement("div"), {
        boardId: BOARD,
        capabilities: caps("view"),
        profile: "desktop",
        onEvent: () => undefined,
      });
      await settle();
      return session;
    };
    const first = await open();
    const second = await open();

    first.unmount();
    expect(bundle.unmounts()).toHaveLength(0);
    expect(bundle.live()).toEqual([BOARD]);

    second.unmount();
    expect(bundle.unmounts()).toEqual([BOARD]);
  });

  it("is idempotent", async () => {
    const { bundle, session } = await mountEngine();
    session.unmount();
    session.unmount();
    expect(bundle.unmounts()).toEqual([BOARD]);
  });
});

describe("what the service's own authority does", () => {
  it("withholds editing when the service revokes it, even though the host granted it", async () => {
    // board-kit's suite checks the report is EMITTED. It does not check the
    // engine APPLIES it, and an engine that only reported would keep committing
    // edits its own service refuses — the user drawing into a void.
    const { service, events, session } = await mountEngine();
    expect(service.editableCalls().at(-1)).toBe(true);

    service.reportCapabilities(caps("view"));
    await settle();
    expect(service.editableCalls().at(-1)).toBe(false);

    service.edit();
    await settle();
    expect(events.some((e) => e.type === "dirty")).toBe(false);
    expect(service.commits()).toHaveLength(0);
    session.unmount();
  });

  it("does not let the service widen what the host granted", async () => {
    // Neither side may widen the other. A service that says "edit" for a user
    // the host grants only "view" must not produce an editable board: the host
    // is what refuses the write, and the refusal arrives after drawing.
    const { service, events, session } = await mountEngine(caps("view"));
    service.reportCapabilities(caps("view", "comment", "edit"));
    await settle();
    expect(service.editableCalls().at(-1)).toBe(false);
    service.edit();
    await settle();
    expect(events.some((e) => e.type === "dirty")).toBe(false);
    session.unmount();
  });
});

describe("when a commit fails", () => {
  it("reports save-failed rather than saved", async () => {
    // `saved` tells the user their work is safe. Emitted for a refused commit it
    // is a lie the user acts on by closing the tab.
    const rogue = rogueDocument();
    const bundle = createFakeBundle();
    const engine = createDesignEngine({
      loadBundle: bundle.load,
      connect: () => ({
        ...rogue.document,
        commit: () => Promise.reject(new Error("the service refused")),
      }),
    });
    const events: BoardEvent[] = [];
    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });
    await settle();

    rogue.drive.localChange([...FIXTURE_OBJECTS]);
    await settle();

    expect(events.some((e) => e.type === "dirty")).toBe(true);
    expect(events.some((e) => e.type === "saved")).toBe(false);
    expect(events.some((e) => e.type === "save-failed")).toBe(true);
    session.unmount();
  });
});
