import type { BoardEvent, CapabilitySet } from "@board-kit/contracts";
import type { JamDocument, JamElement } from "./document.ts";
import { createJamEngine, thumbnailSvg } from "./engine.ts";
import { extractIndex } from "./index-extract.ts";
import { createFakeSurface, createMemoryBoard, FIXTURE_ELEMENTS } from "./test-doubles.ts";

/**
 * Engine behaviour board-kit's suite does not reach.
 *
 * The portable contract covers what every engine owes the shell. These are the
 * consequences specific to a document held by a service: what happens when that
 * service narrows the grant, and what happens when a commit fails.
 */

const caps = (...c: ("view" | "comment" | "edit")[]): CapabilitySet => new Set(c);
const BOARD = "board-1";

const mounted = async (
  capabilities = caps("view", "comment", "edit"),
  connect?: (boardId: string) => JamDocument,
) => {
  const board = createMemoryBoard();
  const surface = createFakeSurface();
  const engine = createJamEngine({
    connect: connect ?? board.connect,
    surface: () => surface.mountSurface,
  });
  const host = document.createElement("div");
  const events: BoardEvent[] = [];
  const session = await engine.mount(host, {
    boardId: BOARD,
    capabilities,
    profile: "desktop",
    onEvent: (event) => events.push(event),
  });
  return { board, surface, engine, host, events, session };
};

const settle = async (): Promise<void> => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("what the document's own authority does", () => {
  it("withholds editing when the document revokes it, even though the host granted it", async () => {
    // board-kit's suite checks the report is EMITTED. It does not check the engine
    // APPLIES it, and an engine that only reported would keep committing edits its
    // own service refuses — the user drawing into a void.
    const { board, surface, events, session } = await mounted(caps("view", "comment", "edit"));
    expect(surface.canEdit()).toBe(true);
    board.reportCapabilities(caps("view"));
    await settle();
    // Applied to the live surface, not merely reported upward.
    expect(surface.canEdit()).toBe(false);

    surface.edit();
    await settle();
    expect(events.some((e) => e.type === "dirty")).toBe(false);
    session.unmount();
  });

  it("does not let the document widen what the host granted", async () => {
    // Neither side may widen the other. A document whose service says "edit" for a
    // user the host grants only "view" must not produce an editable canvas: the
    // homeserver is what refuses the write, and the refusal arrives after drawing.
    const { board, surface, events, session } = await mounted(caps("view"));
    board.reportCapabilities(caps("view", "comment", "edit"));
    await settle();
    expect(surface.canEdit()).toBe(false);
    surface.edit();
    await settle();
    expect(events.some((e) => e.type === "dirty")).toBe(false);
    session.unmount();
  });

  it("restores editing when the document grants it back", async () => {
    // Replaced, not accumulated: an intersection that only ever narrowed would
    // leave a user read-only until they remounted, which they have no reason to do.
    const { board, surface, events, session } = await mounted();
    board.reportCapabilities(caps("view"));
    await settle();
    board.reportCapabilities(caps("view", "comment", "edit"));
    await settle();
    expect(surface.canEdit()).toBe(true);
    surface.edit();
    await settle();
    expect(events.some((e) => e.type === "dirty")).toBe(true);
    session.unmount();
  });
});

describe("when a commit fails", () => {
  const failingDocument = (): ((boardId: string) => JamDocument) => {
    return () => ({
      elements: () => FIXTURE_ELEMENTS,
      commit: () => Promise.reject(new Error("the relay refused")),
      onElements: () => () => undefined,
      participants: () => [],
      onParticipants: () => () => undefined,
      snapshot: () => Promise.resolve("s1"),
      close: () => undefined,
    });
  };

  it("does not report saved for an edit the document refused", async () => {
    // `saved` tells the user their work is safe. Emitted on a failed commit it is a
    // lie the user acts on by closing the tab.
    const { surface, events, session } = await mounted(
      caps("view", "comment", "edit"),
      failingDocument(),
    );
    surface.edit();
    await settle();
    expect(events.some((e) => e.type === "dirty")).toBe(true);
    expect(events.some((e) => e.type === "saved")).toBe(false);
    session.unmount();
  });

  it("does not tear the session down over a failed commit", async () => {
    // A rejected commit is a retry, not a fatal error: the surface stays live so the
    // user can keep working and the next commit can succeed.
    const { surface, events, session } = await mounted(
      caps("view", "comment", "edit"),
      failingDocument(),
    );
    surface.edit();
    await settle();
    surface.select(["rect-1"]);
    await settle();
    expect(events.some((e) => e.type === "selection")).toBe(true);
    session.unmount();
  });
});

describe("saved means quiescence", () => {
  const heldBoard = () => {
    const settles: { resolve: () => void; reject: (e: Error) => void }[] = [];
    const connect = (): JamDocument => ({
      elements: () => [...FIXTURE_ELEMENTS],
      commit: () =>
        new Promise<void>((resolve, reject) => {
          settles.push({
            resolve,
            reject: (e) => {
              reject(e);
            },
          });
        }),
      onElements: () => () => undefined,
      participants: () => [],
      onParticipants: () => () => undefined,
      snapshot: () => Promise.resolve("s1"),
      close: () => undefined,
    });
    return { connect, settles };
  };

  it("emits saved once, when the LAST overlapping commit lands", async () => {
    // Per-commit saved says "clean" while later edits are still in flight —
    // a consumer gating capture on it would record a stale scene.
    const { connect, settles } = heldBoard();
    const surface = createFakeSurface();
    const engine = createJamEngine({ connect, surface: () => surface.mountSurface });
    const host = document.createElement("div");
    const events: BoardEvent[] = [];
    await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });

    surface.edit();
    surface.edit();
    const savedCount = () => events.filter((e) => e.type === "saved").length;

    settles[0]?.resolve();
    await settle();
    expect(savedCount()).toBe(0);

    settles[1]?.resolve();
    await settle();
    expect(savedCount()).toBe(1);
  });

  it("a failed commit covered by a later success still reaches saved", async () => {
    // Every commit carries the whole scene, and commits settle in start
    // order — the later success covers the earlier failure's content.
    const { connect, settles } = heldBoard();
    const surface = createFakeSurface();
    const engine = createJamEngine({ connect, surface: () => surface.mountSurface });
    const host = document.createElement("div");
    const events: BoardEvent[] = [];
    await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });

    surface.edit();
    surface.edit();
    settles[0]?.reject(new Error("relay hiccup"));
    await settle();
    settles[1]?.resolve();
    await settle();

    expect(events.filter((e) => e.type === "saved")).toHaveLength(1);
  });

  it("reaches saved when the NEWER commit lands first and the older fails late", async () => {
    // Settlement order is not a document guarantee. The newest commit
    // carries the whole scene: once it persisted, an older one failing
    // afterwards subtracts nothing — staying stuck on "Saving…" would be
    // wrong forever.
    const { connect, settles } = heldBoard();
    const surface = createFakeSurface();
    const engine = createJamEngine({ connect, surface: () => surface.mountSurface });
    const host = document.createElement("div");
    const events: BoardEvent[] = [];
    await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });

    surface.edit();
    surface.edit();
    settles[1]?.resolve();
    await settle();
    settles[0]?.reject(new Error("late refusal"));
    await settle();

    expect(events.filter((e) => e.type === "saved")).toHaveLength(1);
  });

  it("reports save-failed once, never saved, when the LAST commit is the one that failed", async () => {
    const { connect, settles } = heldBoard();
    const surface = createFakeSurface();
    const engine = createJamEngine({ connect, surface: () => surface.mountSurface });
    const host = document.createElement("div");
    const events: BoardEvent[] = [];
    await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });

    surface.edit();
    surface.edit();
    settles[0]?.resolve();
    await settle();
    settles[1]?.reject(new Error("refused"));
    await settle();

    // The document does not hold the second edit; saying saved would tell
    // the user their work is safe when nothing holds it. But quiescence is
    // still reported — as the failure it is — so a shell control gated on
    // "saving" can stand down instead of showing it forever.
    expect(events.filter((e) => e.type === "saved")).toHaveLength(0);
    expect(events.filter((e) => e.type === "save-failed")).toHaveLength(1);
  });

  it("keeps reporting quiescence after an observer throws at one", async () => {
    // The commit chain's catch fields more than the commit's rejection: an
    // observer throwing out of the saved emission lands there too. Settling
    // the same commit twice would drive the in-flight counter negative —
    // silencing every later saved for the session.
    const { connect, settles } = heldBoard();
    const surface = createFakeSurface();
    const engine = createJamEngine({ connect, surface: () => surface.mountSurface });
    const host = document.createElement("div");
    const events: BoardEvent[] = [];
    let thrown = false;
    await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => {
        events.push(event);
        if (event.type === "saved" && !thrown) {
          thrown = true;
          throw new Error("observer bug");
        }
      },
    });

    surface.edit();
    settles[0]?.resolve();
    await settle();

    surface.edit();
    settles[1]?.resolve();
    await settle();

    expect(events.filter((e) => e.type === "saved")).toHaveLength(2);
  });
});

describe("what the surface is told at mount", () => {
  it("passes the profile through, so the tool set can differ by device", async () => {
    // jam's mobile profile withholds tools desktop offers. Without this the canvas
    // receives identical options either way and cannot enforce the difference —
    // Task 15's mobile minimal edit mode would have nothing to read.
    const board = createMemoryBoard();
    const surface = createFakeSurface();
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => surface.mountSurface,
    });
    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view", "edit"),
      profile: "mobile",
      onEvent: () => undefined,
    });
    expect(surface.profile()).toBe("mobile");
    session.unmount();
  });
});

describe("when opening fails", () => {
  it("rejects rather than throwing, and closes the connection", async () => {
    // The port returns a promise, so a synchronous throw sails past every caller's
    // `.catch` — and a board that fails to open would hold a socket for as long as
    // the app runs.
    let closed = false;
    const engine = createJamEngine({
      connect: () => ({
        elements: () => {
          throw new Error("the scene could not be read");
        },
        commit: () => Promise.resolve(),
        onElements: () => () => undefined,
        participants: () => [],
        onParticipants: () => () => undefined,
        snapshot: () => Promise.resolve("s1"),
        close: () => {
          closed = true;
        },
      }),
      surface: () => createFakeSurface().mountSurface,
    });
    const pending = engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view"),
      profile: "desktop",
      onEvent: () => undefined,
    });
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).rejects.toThrow(/could not be read/);
    expect(closed).toBe(true);
  });
});

describe("loading the canvas", () => {
  it("does not ask for it until a board is opened", async () => {
    // Structural laziness: an engine that took the surface directly would load
    // Excalidraw whenever it was constructed, and a shell constructing its engine at
    // module scope would make every user pay for a canvas they may never see.
    let asked = 0;
    const board = createMemoryBoard();
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => {
        asked += 1;
        return createFakeSurface().mountSurface;
      },
    });
    // Constructed, and headless work done, without it.
    await engine.buildIndex(BOARD);
    await engine.renderThumbnail(BOARD);
    expect(asked).toBe(0);

    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view"),
      profile: "desktop",
      onEvent: () => undefined,
    });
    expect(asked).toBe(1);
    session.unmount();
  });

  it("does not miss a revocation sent while the canvas is still loading", async () => {
    // The port carries the grant as an event with no snapshot to ask for, so a
    // report emitted before the engine subscribes is gone for good — and the engine
    // would go on editing under the host's grant alone, which is the arrangement the
    // document's own authority exists to narrow.
    const surface = createFakeSurface();
    let announce: ((capabilities: CapabilitySet) => void) | undefined;
    const engine = createJamEngine({
      connect: () => {
        // A real relay reports its grant as soon as the socket is up.
        queueMicrotask(() => {
          announce?.(caps("view"));
        });
        return {
          elements: () => FIXTURE_ELEMENTS,
          commit: () => Promise.resolve(),
          onElements: () => () => undefined,
          participants: () => [],
          onParticipants: () => () => undefined,
          onCapabilities: (listener) => {
            announce = listener;
            return () => {
              announce = undefined;
            };
          },
          snapshot: () => Promise.resolve("s1"),
          close: () => undefined,
        };
      },
      // Resolves a tick later, as a chunk fetch does.
      surface: () => Promise.resolve(surface.mountSurface),
    });

    const events: BoardEvent[] = [];
    const session = await engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view", "comment", "edit"),
      profile: "desktop",
      onEvent: (event) => events.push(event),
    });
    await settle();

    expect(events.some((e) => e.type === "capabilities")).toBe(true);
    expect(surface.canEdit()).toBe(false);
    session.unmount();
  });

  it("awaits a surface that arrives asynchronously", async () => {
    const board = createMemoryBoard();
    const surface = createFakeSurface();
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => Promise.resolve(surface.mountSurface),
    });
    const host = document.createElement("div");
    const session = await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view"),
      profile: "desktop",
      onEvent: () => undefined,
    });
    expect(host.childElementCount).toBe(1);
    session.unmount();
  });

  it("rejects without opening a connection when the chunk will not load", async () => {
    // The canvas is loaded first, so a failed fetch leaves nothing to clean up — no
    // socket opened for a board the user will never see.
    let connections = 0;
    const engine = createJamEngine({
      connect: () => {
        connections += 1;
        throw new Error("should not have been reached");
      },
      surface: () => Promise.reject(new Error("chunk failed to load")),
    });
    await expect(
      engine.mount(document.createElement("div"), {
        boardId: BOARD,
        capabilities: caps("view"),
        profile: "desktop",
        onEvent: () => undefined,
      }),
    ).rejects.toThrow(/chunk failed to load/);
    expect(connections).toBe(0);
  });
});

describe("a document that is never ready", () => {
  const stalled =
    (ready: Promise<void>): ((boardId: string) => JamDocument) =>
    () => ({
      ready,
      elements: () => [],
      commit: () => Promise.resolve(),
      onElements: () => () => undefined,
      participants: () => [],
      onParticipants: () => () => undefined,
      snapshot: () => Promise.resolve("s1"),
      close: () => undefined,
    });

  it("rejects the mount when the connection cannot be established", async () => {
    // The first real wiring shipped this: a mint that 404s rejected the
    // session's ready, nothing consumed it, and the shell rendered a dead
    // toolbar over an empty canvas — the failure visible only in the console.
    const engine = createJamEngine({
      connect: stalled(Promise.reject(new Error("You cannot open that board"))),
      surface: () => createFakeSurface().mountSurface,
    });
    await expect(
      engine.mount(document.createElement("div"), {
        boardId: BOARD,
        capabilities: caps("view"),
        profile: "desktop",
        onEvent: () => undefined,
      }),
    ).rejects.toThrow(/cannot open/i);
  });

  it("does not mount the canvas before the scene exists", async () => {
    let release: () => void = () => undefined;
    const surface = createFakeSurface();
    const engine = createJamEngine({
      connect: stalled(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      ),
      surface: () => surface.mountSurface,
    });
    const host = document.createElement("div");
    const pending = engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view"),
      profile: "desktop",
      onEvent: () => undefined,
    });
    await settle();
    // Nothing on the host yet: a canvas mounted over a scene that does not
    // exist renders emptiness that reads as a broken board.
    expect(host.childElementCount).toBe(0);
    release();
    const session = await pending;
    expect(host.childElementCount).toBe(1);
    session.unmount();
  });
});

describe("when opening fails after the canvas is up", () => {
  const brokenAfterSurface = (): ((boardId: string) => JamDocument) => () => ({
    elements: () => FIXTURE_ELEMENTS,
    commit: () => Promise.resolve(),
    onElements: () => () => undefined,
    participants: () => {
      // Read after the surface has mounted, so a failure here leaves a live canvas.
      throw new Error("the roster could not be read");
    },
    onParticipants: () => () => undefined,
    snapshot: () => Promise.resolve("s1"),
    close: () => undefined,
  });

  it("destroys the surface and empties the host", async () => {
    // mount rejects without handing back a session, so the caller has no handle to
    // destroy: a canvas left here stays on the page and its listeners keep running.
    const surface = createFakeSurface();
    const engine = createJamEngine({
      connect: brokenAfterSurface(),
      surface: () => surface.mountSurface,
    });
    const host = document.createElement("div");
    await expect(
      engine.mount(host, {
        boardId: BOARD,
        capabilities: caps("view"),
        profile: "desktop",
        onEvent: () => undefined,
      }),
    ).rejects.toThrow(/roster could not be read/);
    expect(surface.destroyed()).toBe(true);
    expect(host.childElementCount).toBe(0);
  });

  it("stops the asset-library persistence for the session that never was", async () => {
    // The persistence is created per session, before the failure. Left open,
    // the canvas's own mount report would debounce into a save on behalf of
    // a mount the caller was told did not happen.
    const surface = createFakeSurface();
    const saved: (readonly unknown[])[] = [];
    const engine = createJamEngine({
      connect: brokenAfterSurface(),
      surface: () => surface.mountSurface,
      library: () => ({
        load: () => Promise.resolve(null),
        save: (items) => {
          saved.push(items);
          return Promise.resolve();
        },
      }),
    });
    const host = document.createElement("div");
    await expect(
      engine.mount(host, {
        boardId: BOARD,
        capabilities: caps("view"),
        profile: "desktop",
        onEvent: () => undefined,
      }),
    ).rejects.toThrow(/roster could not be read/);

    // What a surface reports during a failing mount, dead persistence ignores.
    surface.library()?.changed([{ id: "mount-echo" }]);
    await settle();
    expect(saved).toEqual([]);
  });

  it("rejects when the connection itself cannot be opened", async () => {
    // A board id the transport refuses, or a constructor that throws. Outside the
    // guard this escaped synchronously past the promise the port returns.
    const engine = createJamEngine({
      connect: () => {
        throw new Error("no such board");
      },
      surface: () => createFakeSurface().mountSurface,
    });
    const pending = engine.mount(document.createElement("div"), {
      boardId: BOARD,
      capabilities: caps("view"),
      profile: "desktop",
      onEvent: () => undefined,
    });
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).rejects.toThrow(/no such board/);
  });
});

describe("after unmount", () => {
  it("does not report saved for a commit that resolves after teardown", async () => {
    // The hazard the silence guard is actually for. board-kit's own case drives the
    // driver after unmount, which a well-behaved surface ignores anyway — so that
    // case passes whether or not the engine guards its emits. A commit already in
    // flight is the path nothing else covers, and a `saved` arriving here lands on
    // whatever board mounted next.
    let resolveCommit: (() => void) | undefined;
    const connect = (): JamDocument => ({
      elements: () => FIXTURE_ELEMENTS,
      commit: () =>
        new Promise<void>((resolve) => {
          resolveCommit = resolve;
        }),
      onElements: () => () => undefined,
      participants: () => [],
      onParticipants: () => () => undefined,
      snapshot: () => Promise.resolve("s1"),
      close: () => undefined,
    });
    const { surface, events, session } = await mounted(caps("view", "comment", "edit"), connect);
    surface.edit();
    await settle();
    expect(events.some((e) => e.type === "dirty")).toBe(true);

    session.unmount();
    resolveCommit?.();
    await settle();
    expect(events.some((e) => e.type === "saved")).toBe(false);
  });

  it("empties the host even when the surface leaves its nodes behind", async () => {
    // A canvas is third-party code, and "destroy() removed my node" is its promise
    // rather than a fact. Left behind, the nodes stack up across remounts — every
    // navigation back to a board adding another dead canvas.
    const board = createMemoryBoard();
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => (host) => {
        host.append(host.ownerDocument.createElement("canvas"));
        return { update: () => undefined, destroy: () => undefined };
      },
    });
    const host = document.createElement("div");
    const session = await engine.mount(host, {
      boardId: BOARD,
      capabilities: caps("view"),
      profile: "desktop",
      onEvent: () => undefined,
    });
    expect(host.querySelectorAll("canvas").length).toBe(1);
    session.unmount();
    expect(host.querySelectorAll("canvas").length).toBe(0);
  });

  it("tears down only its own nodes, never a successor's canvas in the same host", async () => {
    // The race Playwright caught live: two mounts share one host element —
    // React's strict double-invoke does exactly this, and a fast board switch
    // can too. Microtask ordering let the SECOND (live) mount append its canvas
    // before the first (aborted) mount's deferred unmount ran; a teardown that
    // blanket-cleared the host then wiped the live canvas out from under a
    // session that stayed connected — roster and toolbar alive over an empty
    // surface, with no error anywhere. Teardown must remove what the torn-down
    // session added and NOTHING else.
    const board = createMemoryBoard();
    let stamp = 0;
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => (host) => {
        const canvas = host.ownerDocument.createElement("canvas");
        canvas.dataset.mount = String((stamp += 1));
        host.append(canvas);
        return { update: () => undefined, destroy: () => undefined };
      },
    });
    const host = document.createElement("div");
    const opts = {
      boardId: BOARD,
      capabilities: caps("view"),
      profile: "desktop",
      onEvent: () => undefined,
    } as const;

    // Both mounts resolve against the same host — the aborted one is unmounted
    // only AFTER the live one has appended, as the interleaving that broke.
    const aborted = await engine.mount(host, opts);
    const live = await engine.mount(host, opts);
    expect(host.querySelectorAll("canvas").length).toBe(2);

    aborted.unmount();

    // The live session's canvas SURVIVES its predecessor's teardown.
    expect(host.querySelectorAll('canvas[data-mount="2"]').length).toBe(1);
    expect(host.querySelectorAll("canvas").length).toBe(1);

    live.unmount();
    expect(host.querySelectorAll("canvas").length).toBe(0);
  });

  it("removes its scope when the surface itself fails to mount", async () => {
    // The scope is appended before the surface mounts into it — a surface that
    // throws right there would otherwise leave an empty wrapper in the host on
    // every retry, invisible but accumulating.
    const board = createMemoryBoard();
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => () => {
        throw new Error("no canvas today");
      },
    });
    const host = document.createElement("div");
    await expect(
      engine.mount(host, {
        boardId: BOARD,
        capabilities: caps("view"),
        profile: "desktop",
        onEvent: () => undefined,
      }),
    ).rejects.toThrow(/no canvas today/);
    expect(host.childElementCount).toBe(0);
  });
});

describe("the real thumbnail renderer", () => {
  const docWith = (
    ready: Promise<void> | undefined,
    elements: () => JamElement[],
  ): JamDocument => ({
    ...(ready === undefined ? {} : { ready }),
    elements,
    commit: () => Promise.resolve(),
    onElements: () => () => undefined,
    participants: () => [],
    onParticipants: () => () => undefined,
    snapshot: () => Promise.resolve("s1"),
    close: () => undefined,
  });

  it("waits for the document and hands the renderer the READY scene", async () => {
    // An unawaited live connection holds nothing yet — the capture recorded
    // a blank tile over a board full of work.
    let arrived = false;
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = () => {
        arrived = true;
        resolve();
      };
    });
    const seen: (readonly JamElement[])[] = [];
    const blob = new Blob(["png"], { type: "image/png" });
    const engine = createJamEngine({
      connect: () => docWith(ready, () => (arrived ? [...FIXTURE_ELEMENTS] : [])),
      surface: () => createFakeSurface().mountSurface,
      thumbnail: (elements) => {
        seen.push(elements);
        return Promise.resolve(blob);
      },
    });

    const rendering = engine.renderThumbnail("b1");
    resolveReady();
    await expect(rendering).resolves.toBe(blob);
    expect(seen[0]).toHaveLength(FIXTURE_ELEMENTS.length);
  });

  it("falls back to the wireframe SVG when no renderer is wired", async () => {
    const engine = createJamEngine({
      connect: () => docWith(undefined, () => [...FIXTURE_ELEMENTS]),
      surface: () => createFakeSurface().mountSurface,
    });
    const blob = await engine.renderThumbnail("b1");
    expect(blob.type).toBe("image/svg+xml");
  });

  it("rejects when the renderer fails — a wireframe must not impersonate a capture", async () => {
    let closed = false;
    const doc = docWith(undefined, () => [...FIXTURE_ELEMENTS]);
    const engine = createJamEngine({
      connect: () => ({
        ...doc,
        close: () => {
          closed = true;
        },
      }),
      surface: () => createFakeSurface().mountSurface,
      thumbnail: () => Promise.reject(new Error("no canvas here")),
    });
    await expect(engine.renderThumbnail("b1")).rejects.toThrow(/no canvas/);
    // The connection is not leaked on the failure path.
    expect(closed).toBe(true);
  });
});

describe("the headless surface", () => {
  it("closes the document it opened for an index", async () => {
    // A leaked connection holds a socket open for a board nobody is looking at.
    let closed = 0;
    const engine = createJamEngine({
      connect: () => ({
        elements: () => FIXTURE_ELEMENTS,
        commit: () => Promise.resolve(),
        onElements: () => () => undefined,
        participants: () => [],
        onParticipants: () => () => undefined,
        snapshot: () => Promise.resolve("s1"),
        close: () => {
          closed += 1;
        },
      }),
      surface: () => createFakeSurface().mountSurface,
    });
    await engine.buildIndex(BOARD);
    await engine.renderThumbnail(BOARD);
    expect(closed).toBe(2);
  });

  it("closes the document even when the projection throws", async () => {
    let closed = false;
    const engine = createJamEngine({
      connect: () => ({
        elements: () => {
          throw new Error("the scene could not be read");
        },
        commit: () => Promise.resolve(),
        onElements: () => () => undefined,
        participants: () => [],
        onParticipants: () => () => undefined,
        snapshot: () => Promise.resolve("s1"),
        close: () => {
          closed = true;
        },
      }),
      surface: () => createFakeSurface().mountSurface,
    });
    // A REJECTION, not a synchronous throw: the port returns a promise, and a
    // caller with a `.catch` would otherwise never see this.
    const pending = engine.buildIndex(BOARD);
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).rejects.toThrow(/could not be read/);
    expect(closed).toBe(true);
  });

  it("sizes the thumbnail to the board's content", () => {
    // Asserted against the string builder rather than through the Blob: jsdom's Blob
    // has no `text()`, so a test that went through it could only check that one
    // exists — which conformance already does.
    const svg = thumbnailSvg(extractIndex(FIXTURE_ELEMENTS));
    // The fixture's furthest edges: rect-2 ends at x=320, the rectangles at y=80.
    expect(svg).toContain('viewBox="0 0 320 80"');
    expect(svg).toContain("<rect");
  });

  it("produces a thumbnail for a board with nothing on it", () => {
    // An empty board still needs a tile. A zero-sized viewBox renders as nothing in
    // some viewers and as an error in others.
    expect(thumbnailSvg([])).toContain('viewBox="0 0 1 1"');
  });

  it("still hands back a Blob, which is what the port promises", async () => {
    const board = createMemoryBoard();
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => createFakeSurface().mountSurface,
    });
    const blob = await engine.renderThumbnail(BOARD);
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("image/svg+xml");
  });
});

describe("the index the engine publishes", () => {
  it("drops an element whose geometry cannot anchor anything", async () => {
    // Elements arrive over a socket from other clients. A NaN box anchors a comment
    // nowhere, and a zero substituted for a missing coordinate puts it confidently
    // in the wrong place.
    const malformed: JamElement[] = [
      { id: "ok", type: "rectangle", x: 0, y: 0, width: 10, height: 10 },
      { id: "nan", type: "rectangle", x: Number.NaN, y: 0, width: 10, height: 10 },
      { id: "infinite", type: "rectangle", x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 1 },
      { id: "", type: "rectangle", x: 0, y: 0, width: 10, height: 10 },
    ];
    const board = createMemoryBoard(malformed);
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => createFakeSurface().mountSurface,
    });
    expect((await engine.buildIndex(BOARD)).map((n) => n.nodeId)).toEqual(["ok"]);
  });

  it("reports an unbound arrow as a shape rather than an endpointless connector", async () => {
    // The union requires both endpoints, and a connector without them says a
    // relationship exists without saying what it relates.
    const board = createMemoryBoard([
      { id: "loose", type: "arrow", x: 0, y: 0, width: 10, height: 10 },
      {
        id: "bound",
        type: "arrow",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        startBinding: { elementId: "a" },
        endBinding: { elementId: "b" },
      },
    ]);
    const engine = createJamEngine({
      connect: board.connect,
      surface: () => createFakeSurface().mountSurface,
    });
    const nodes = await engine.buildIndex(BOARD);
    expect(nodes.find((n) => n.nodeId === "loose")?.kind).toBe("shape");
    expect(nodes.find((n) => n.nodeId === "bound")?.kind).toBe("connector");
  });

  it("republishes the index when a remote change arrives", async () => {
    // The shell decides whether a comment thread is orphaned from this index, so a
    // stale one leaves threads pointing at shapes that no longer exist.
    const { board, events, session } = await mounted();
    const other = board.connect(BOARD);
    await other.commit([{ id: "remote", type: "rectangle", x: 1, y: 1, width: 2, height: 2 }]);
    await settle();
    const last = events.filter((e) => e.type === "index").at(-1);
    expect(last?.type === "index" && last.nodes.map((n) => n.nodeId)).toEqual(["remote"]);
    session.unmount();
  });
});

describe("annotations from the shell", () => {
  it("pushes the shell's commented shapes to the live surface", async () => {
    // The shell owns the discussion; the surface owns the drawing. This is
    // the crossing: setAnnotations lands on the SAME channel every other
    // surface fact rides, so the markers move with the scene they mark.
    const { surface, session } = await mounted(caps("view", "comment"));
    expect(surface.annotated()).toEqual([]);

    session.setAnnotations?.(["n1", "n2"]);
    expect(surface.annotated()).toEqual(["n1", "n2"]);

    // A thread resolved elsewhere narrows the set; the surface follows.
    session.setAnnotations?.(["n2"]);
    expect(surface.annotated()).toEqual(["n2"]);
  });

  it("tells the surface whether a comment request will be honoured", async () => {
    // The engine discards comment requests without the capability — so the
    // surface must not render controls whose clicks would vanish. Same
    // intersection as editing, surfaced the same way.
    const { board, surface, session } = await mounted(caps("view", "comment"));
    expect(surface.canComment()).toBe(true);

    board.reportCapabilities(caps("view"));
    await settle();
    expect(surface.canComment()).toBe(false);
    session.unmount();
  });
});
