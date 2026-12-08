import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DataLayerProvider } from "../data/data-layer-provider";
import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import { fakeEngineDrivers, createFakeEngine } from "@board-kit/boards";
import {
  createCeremonyRunner,
  RETRO_DEFINITION,
  type CeremonyContext,
} from "@board-kit/ceremonies";
import { createMemoryCeremonyStore } from "@board-kit/ceremonies/memory";
import { createFakeBoardDocumentOps } from "@board-kit/ceremonies/testing";
import { sha256Hex } from "../lib/sha256";
import { ActivitiesPanel } from "./ActivitiesPanel";
import type { RetroSummaryContent } from "./ceremonies/matrix-events";
import { retroTitleOf, type RetroFlows, type RetroSessionEntry } from "./ceremonies/retro";
import type { ActivitiesCeremonies } from "./ceremonies/wiring";

/**
 * The Chat integration slice.
 *
 * Every other board test on either side uses a fake for the other: board-kit's
 * components run against a fake catalogue, and `@chat/board-matrix` runs against
 * a fake data layer. This is the only test where the REAL catalogue meets the
 * REAL shell, so it is the only one that can catch a mismatch between them.
 */

const SESSION = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const ROOM_A = "!a:agency.gov";
const ROOM_B = "!b:agency.gov";

const adminPowerLevels = () => ({
  defaultUserLevel: 0,
  events: {},
  users: { [SESSION.userId]: 100 },
  redact: 50,
  invite: 0,
  stateDefault: 50,
  ownLevel: 100,
});

const roomDetail = (id: string, name: string): RoomDetailDTO => ({
  id,
  name,
  topic: "",
  isDm: false,
  isSpace: false,
  memberCount: 1,
  unread: { total: 0, highlight: 0, notification: 0 },
  encryption: { kind: "off" },
  powerLevel: 100,
  lastActivityTs: 0,
  joinRule: "invite",
  historyVisibility: "shared",
  spaceIds: [],
});

// The board/design tiers are wired (enabled) by default so board-functionality
// tests exercise the normal, enabled path. A test that needs a tier OFF passes the
// flag — under the registry, an unwired tier hides its create affordance.
const SERVICE_BOARD = "@jam-sync:agency.gov";
const SERVICE_DESIGN = "@design-sync:agency.gov";

const setup = ({ board = true, design = true }: { board?: boolean; design?: boolean } = {}) => {
  const layer = new InMemoryDataLayer({ session: SESSION });
  layer.seed({
    rooms: [roomDetail(ROOM_A, "Room A"), roomDetail(ROOM_B, "Room B")],
    powerLevels: { [ROOM_A]: adminPowerLevels(), [ROOM_B]: adminPowerLevels() },
  });

  const uploaded: Blob[] = [];
  const resolvedMedia: string[] = [];
  // Records what the media path was asked for, and stores the bytes so the
  // authenticated fetch has something to return — exactly how a real upload
  // makes the thumbnail retrievable afterwards.
  const media = new Map<string, Blob>();
  const originalResolve = layer.resolveMedia.bind(layer);
  layer.resolveMedia = async (mxc: string) => {
    resolvedMedia.push(mxc);
    const stored = media.get(mxc);
    return stored ?? (await originalResolve(mxc));
  };

  const host = {
    layer: layer as MatrixDataLayer,
    userId: SESSION.userId,
    uploadMedia: (blob: Blob) => {
      uploaded.push(blob);
      const mxc = `mxc://agency.gov/thumb${String(uploaded.length)}`;
      media.set(mxc, blob);
      return Promise.resolve(mxc);
    },
    ...(board ? { boardServiceUserId: SERVICE_BOARD } : {}),
    ...(design ? { designServiceUserId: SERVICE_DESIGN } : {}),
  };
  return { layer, host, uploaded, resolvedMedia };
};

/** `MatrixBoardThumbnail` reads the data layer from context, as app code does. */
/**
 * The same providers the app mounts. `OpenBoard` reads the room's encryption
 * through React Query to tell the classification banner whether the DISCUSSION
 * is protected — the board document never is.
 */
const renderPanel = (ui: React.ReactElement, layer: InMemoryDataLayer) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const wrap = (element: React.ReactElement) => (
    <QueryClientProvider client={queryClient}>
      <DataLayerProvider dataLayer={layer}>{element}</DataLayerProvider>
    </QueryClientProvider>
  );
  const view = render(wrap(ui));
  return {
    ...view,
    // Rewrapped, so a rerender UPDATES the tree instead of replacing its root
    // type. The old callers rebuilt only the inner provider, which remounted
    // everything — a panel that failed to reset on a room change would still
    // have arrived reset, and a rerendered board that opened a room view
    // crashed for want of the query provider.
    rerender: (element: React.ReactElement) => {
      view.rerender(wrap(element));
    },
  };
};

/**
 * Creation goes through the hub's ONE `+ New ▾` menu (room-activities design
 * §2.5) — BoardList's own create control is withdrawn from the hub. The menu
 * offers jam boards only until the design engine lands.
 */
const createBoard = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /new jam board/i }));
  // Named through the real form — creation now asks, so the flow must answer.
  await userEvent.type(
    screen.getByRole("textbox", { name: /board title/i }),
    "Untitled board{Enter}",
  );
};

const createDesignBoard = async (title = "Design one") => {
  await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /new design board/i }));
  await userEvent.type(screen.getByRole("textbox", { name: /board title/i }), `${title}{Enter}`);
};

/** The kind label the fake engine stamps on its surface — "jam" or "design". */
const surfaceKind = (): string | undefined => engineSurface().dataset.fakeEngine;

const engineSurface = (): HTMLElement => screen.getByTestId("fake-engine-surface");
/** The fake engine displays its live grant; the host test reads it back. */
const expectCanEdit = (value: "true" | "false"): void => {
  expect(engineSurface()).toHaveAttribute("data-can-edit", value);
};
const untilCanEdit = async (value: "true" | "false"): Promise<void> => {
  await waitFor(() => {
    expectCanEdit(value);
  });
};

describe("ActivitiesPanel", () => {
  beforeEach(() => {
    // jsdom implements neither, and the media path turns fetched bytes into an
    // object URL precisely so nothing touches the browser's disk cache.
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  it("enables boards, then creates and lists one", async () => {
    const { host, layer } = setup();
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);

    // A fresh room has not opted in: Matrix defaults state events to PL 50, so
    // the shell explains rather than offering a control that would fail.
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));

    await createBoard();
    expect(await screen.findByText("Untitled board")).toBeInTheDocument();
  });

  it("shows a created board without navigating away and back", async () => {
    const { host, layer } = setup();
    // A real Matrix write is accepted by the SERVER first; this client's own
    // room state only carries it once sync delivers it. Model that: the write
    // lands, but a listing taken immediately afterwards still shows the old
    // catalogue.
    const realList = layer.listBoardEvents.bind(layer);
    let delivered = false;
    let sync: (() => void) | null = null;
    layer.listBoardEvents = async (roomId: string) => (delivered ? realList(roomId) : []);
    const realPut = layer.putBoardEvent.bind(layer);
    layer.putBoardEvent = async (roomId, boardId, content) => {
      await realPut(roomId, boardId, content);
      sync = () => {
        delivered = true;
        layer.emitForTest({ type: "room.updated", roomId });
      };
    };

    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();

    // Still nothing: this is the bug — the user had to leave the tab and return.
    expect(screen.queryByText("Untitled board")).toBeNull();

    act(() => {
      sync?.();
    });

    expect(await screen.findByText("Untitled board")).toBeInTheDocument();
  });

  it("keeps one room's boards out of another", async () => {
    const { host, layer } = setup();
    const { rerender } = renderPanel(
      <ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />,
      layer,
    );
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await screen.findByText("Untitled board");

    rerender(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_B} {...host} />);
    // Room B has its own catalogue AND its own opt-in state.
    expect(await screen.findByText(/can.t create boards here/i)).toBeInTheDocument();
    expect(screen.queryByText("Untitled board")).not.toBeInTheDocument();
  });

  it("opens a board into the labelled fake engine", async () => {
    const { host, layer } = setup();
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();

    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    const surface = await screen.findByTestId("fake-engine-surface");
    // Nobody should mistake the scaffolding for a broken editor.
    expect(surface).toHaveTextContent(/test engine/i);
    expect(await screen.findByRole("status")).toHaveTextContent(/not end-to-end encrypted/i);
  });

  it("routes a JAM board to the jam engine, even with a design engine present", async () => {
    const { host, layer } = setup();
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine({ kind: "jam" })}
        designEngine={createFakeEngine({ kind: "design" })}
        roomId={ROOM_A}
        {...host}
      />,
      layer,
    );
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();

    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");
    expect(surfaceKind()).toBe("jam");
  });

  it("routes a DESIGN board to the design engine — creation persists kind: design", async () => {
    const { host, layer } = setup();
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine({ kind: "jam" })}
        designEngine={createFakeEngine({ kind: "design" })}
        roomId={ROOM_A}
        {...host}
      />,
      layer,
    );
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createDesignBoard();

    // Opening it routes by board.kind: the design engine mounts it, which is only
    // possible if creation persisted kind: "design" through the catalogue.
    await userEvent.click(await screen.findByRole("button", { name: /design one/i }));
    await screen.findByTestId("fake-engine-surface");
    expect(surfaceKind()).toBe("design");
  });

  it("closes an open board when the room changes", async () => {
    const { host, layer } = setup();
    const { rerender } = renderPanel(
      <ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />,
      layer,
    );
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");

    rerender(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_B} {...host} />);
    // An open board must not survive into a room it does not belong to.
    expect(screen.queryByTestId("fake-engine-surface")).not.toBeInTheDocument();
    await screen.findByText(/can.t create boards here/i);
  });

  it("gives a member below the edit threshold no editing tools", async () => {
    const { host, layer } = setup();
    // Set up under the default (collaborative) policy...
    const { rerender } = renderPanel(
      <ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />,
      layer,
    );
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await untilCanEdit("true");

    // ...then a read-mostly deployment, with this user below its threshold.
    const readMostly = {
      ...host,
      capabilityConfig: { managerPowerLevel: 50, editPowerLevel: 50 },
    };
    act(() => {
      layer.seed({ powerLevels: { [ROOM_A]: { ...adminPowerLevels(), ownLevel: 0 } } });
    });
    rerender(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...readMostly} />);

    // The board STAYS open across a real rerender, and the narrowed policy
    // reaches its live engine — read off the surface, which displays the
    // grant it was handed. (The old toolbar observable passed vacuously here:
    // the broken rerender wrapper remounted the panel back to the list, a
    // view with no tools whatever the grant said.)
    await untilCanEdit("false");
    expect(screen.queryByRole("button", { name: /capture thumbnail/i })).not.toBeInTheDocument();
  });

  it("loses editing LIVE when power levels drop, without remounting the engine", async () => {
    const { host, layer } = setup();
    // A read-mostly deployment, so a demotion actually removes `edit`. Under
    // the collaborative default every level holds it and revocation would not
    // be expressible at all.
    const readMostly = {
      ...host,
      capabilityConfig: { managerPowerLevel: 50, editPowerLevel: 50 },
    };
    renderPanel(
      <ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...readMostly} />,
      layer,
    );

    // A fresh room is NOT provisioned, whatever its `state_default` happens to
    // be — opt-in is an explicit act, not an arithmetic coincidence.
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    const surface = await screen.findByTestId("fake-engine-surface");
    await untilCanEdit("true");

    // Demoted while the board stays open. Reading capabilities only on mount
    // left the old grant active for as long as the board was open. Seeding
    // emits `room.updated`, exactly as a power-level change does via sync.
    act(() => {
      layer.seed({
        powerLevels: {
          [ROOM_A]: {
            ...adminPowerLevels(),
            ownLevel: 0,
            events: {
              "us.teambespin.chat.board": 50,
              "us.teambespin.chat.board.thumbnail": 50,
            },
          },
        },
      });
    });

    await untilCanEdit("false");
    // The SAME engine session — a remount would discard in-progress work.
    expect(screen.getByTestId("fake-engine-surface")).toBe(surface);
  });

  it("does not re-read permissions on ordinary room activity", async () => {
    const { host, layer } = setup();
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await untilCanEdit("true");

    const before = layer.getPowerLevels.bind(layer);
    let reads = 0;
    layer.getPowerLevels = (roomId: string) => {
      reads += 1;
      return before(roomId);
    };

    // Every message and unread update emits `room.updated` with
    // `changed: "activity"`. Re-reading on those would push
    // `setCapabilities` at the live engine continuously in a busy room — and
    // clearing first would blank the toolbar mid-edit.
    act(() => {
      for (let i = 0; i < 5; i += 1) {
        layer.emitForTest({ type: "room.updated", roomId: ROOM_A, changed: "activity" });
      }
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(reads).toBe(0);
    expectCanEdit("true");
  });

  it("keeps the toolbar while an unrelated structural refresh is in flight", async () => {
    const { host, layer } = setup();
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await untilCanEdit("true");

    // Hold the refresh open, so the pending window is observable.
    const original = layer.getPowerLevels.bind(layer);
    let release!: () => void;
    layer.getPowerLevels = (roomId: string) =>
      new Promise((resolve) => {
        release = () => {
          void original(roomId).then(resolve);
        };
      });

    // A topic or membership change: structural, but nothing to do with this
    // user's grant. Clearing eagerly would blank the toolbar mid-edit every
    // time anyone joined the room.
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });
    expectCanEdit("true");

    // The read reaches the power levels a tick later; the toolbar must still be
    // there when it does.
    await waitFor(() => {
      expect(release).toBeTypeOf("function");
    });
    expectCanEdit("true");

    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
    expectCanEdit("true");
  });

  it("revokes editing IMMEDIATELY on a permission change, before the re-read lands", async () => {
    const { host, layer } = setup();
    const readMostly = {
      ...host,
      capabilityConfig: { managerPowerLevel: 50, editPowerLevel: 50 },
    };
    renderPanel(
      <ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...readMostly} />,
      layer,
    );
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await untilCanEdit("true");

    // Hold the post-demotion read open.
    const original = layer.getPowerLevels.bind(layer);
    let release!: () => void;
    layer.getPowerLevels = (roomId: string) =>
      new Promise((resolve) => {
        release = () => {
          void original(roomId).then(resolve);
        };
      });

    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A, changed: "permissions" });
    });
    // Editing must be gone NOW. Holding the old grant until a slow read
    // returns leaves it live for exactly as long as the read takes.
    expectCanEdit("false");

    await waitFor(() => {
      expect(release).toBeTypeOf("function");
    });
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  it("does not revive a retained grant when the same board is reopened", async () => {
    const { host, layer } = setup();
    const readMostly = {
      ...host,
      capabilityConfig: { managerPowerLevel: 50, editPowerLevel: 50 },
    };
    renderPanel(
      <ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...readMostly} />,
      layer,
    );
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();

    // Open with edit, then close.
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await untilCanEdit("true");
    await userEvent.click(screen.getByRole("button", { name: /back to activities/i }));
    await screen.findByRole("button", { name: "+ New" });

    // Demoted while the board is closed, then hold the NEXT read open. Wrapped
    // in `act` because seeding power levels emits `room.updated`, which the
    // catalogue's subscription now delivers into the mounted list.
    act(() => {
      layer.seed({
        powerLevels: {
          [ROOM_A]: {
            ...adminPowerLevels(),
            ownLevel: 0,
            events: {
              "us.teambespin.chat.board": 50,
              "us.teambespin.chat.board.thumbnail": 50,
            },
          },
        },
      });
    });
    const original = layer.getPowerLevels.bind(layer);
    let release!: () => void;
    layer.getPowerLevels = (roomId: string) =>
      new Promise((resolve) => {
        release = () => {
          void original(roomId).then(resolve);
        };
      });

    // Reopen the SAME board. A grant tagged by board id alone still matches, so
    // the toolbar would mount with the old `edit` before the fresh read starts.
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");
    expectCanEdit("false");

    await waitFor(() => {
      expect(release).toBeTypeOf("function");
    });
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
    expectCanEdit("false");
  });

  it("does not let a slow pre-demotion read restore a revoked grant", async () => {
    const { host, layer } = setup();
    const readMostly = {
      ...host,
      capabilityConfig: { managerPowerLevel: 50, editPowerLevel: 50 },
    };
    renderPanel(
      <ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...readMostly} />,
      layer,
    );
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();

    // Block the FIRST capability read, which is issued while still an admin.
    const original = layer.getPowerLevels.bind(layer);
    let releaseFirst!: () => void;
    let reads = 0;
    layer.getPowerLevels = (roomId: string) => {
      reads += 1;
      if (reads === 1) {
        // Snapshot NOW, while still an admin, and resolve with it later. A
        // deferred CALL would re-read the demoted levels and resolve with the
        // right answer by accident — which is not what a slow read does.
        const snapshot = original(roomId);
        return new Promise((resolve) => {
          releaseFirst = () => {
            void snapshot.then(resolve);
          };
        });
      }
      return original(roomId);
    };

    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");

    // Demote while that first read is still outstanding. The second read sees
    // the demotion and resolves immediately.
    act(() => {
      layer.seed({
        powerLevels: {
          [ROOM_A]: {
            ...adminPowerLevels(),
            ownLevel: 0,
            events: {
              "us.teambespin.chat.board": 50,
              "us.teambespin.chat.board.thumbnail": 50,
            },
          },
        },
      });
    });
    await untilCanEdit("false");

    // Now the stale read finally lands, carrying the OLD admin grant.
    await act(async () => {
      releaseFirst();
      await new Promise((r) => setTimeout(r, 0));
    });
    // Accepting it would hand editing back to a user who has just lost it.
    expectCanEdit("false");
  });

  it("does not let a stale capture completion clear a current capture", async () => {
    const { layer } = setup();
    const release: (() => void)[] = [];
    const host = {
      layer: layer as MatrixDataLayer,
      userId: SESSION.userId,
      boardServiceUserId: SERVICE_BOARD,
      uploadMedia: () =>
        new Promise<string>((resolve) => {
          release.push(() => {
            resolve(`mxc://agency.gov/thumb${String(release.length)}`);
          });
        }),
    };
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();

    // Capture A, then leave and come back — which bumps the owner generation.
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await userEvent.click(await screen.findByRole("button", { name: /capture thumbnail/i }));
    await screen.findByRole("button", { name: /capturing/i });
    await userEvent.click(screen.getByRole("button", { name: /back to activities/i }));
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));

    // Capture B, under the new generation.
    await userEvent.click(await screen.findByRole("button", { name: /capture thumbnail/i }));
    await screen.findByRole("button", { name: /capturing/i });

    // A settles. There is ONE state slot: an ungated write stores A's result
    // over B's pending flag, so B reads as finished and its button re-enables —
    // letting a duplicate capture start.
    await act(async () => {
      release[0]?.();
      // Let the whole capture chain settle inside act(), not just the resolve:
      // the pipeline awaits an upload and a sink write after this.
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(await screen.findByRole("button", { name: /capturing/i })).toBeDisabled();
  });

  it("shows no tools at all until the host has answered", async () => {
    const { host, layer } = setup();
    let release!: () => void;
    const original = layer.getPowerLevels.bind(layer);
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();

    // Hold the capability answer open.
    layer.getPowerLevels = (roomId: string) =>
      new Promise((resolve) => {
        release = () => {
          void original(roomId).then(resolve);
        };
      });

    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");
    // Failing OPEN would flash a full toolbar before the grant arrives.
    expectCanEdit("false");

    release();
    await untilCanEdit("true");
  });

  it("surfaces a capture failure and re-enables the control", async () => {
    const { layer } = setup();
    const host = {
      layer: layer as MatrixDataLayer,
      userId: SESSION.userId,
      boardServiceUserId: SERVICE_BOARD,
      uploadMedia: () => Promise.reject(new Error("media rejected")),
    };
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");

    await userEvent.click(await screen.findByRole("button", { name: /capture thumbnail/i }));
    // A discarded rejection leaves the user believing the tile updated.
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn.t capture/i);
    // ...and the control comes back, rather than staying stuck on "Capturing…".
    expect(await screen.findByRole("button", { name: /capture thumbnail/i })).toBeEnabled();
  });

  it("does not start a second capture while one is in flight", async () => {
    const { layer } = setup();
    let release!: (mxc: string) => void;
    let uploads = 0;
    const host = {
      layer: layer as MatrixDataLayer,
      userId: SESSION.userId,
      boardServiceUserId: SERVICE_BOARD,
      uploadMedia: () => {
        uploads += 1;
        return new Promise<string>((resolve) => {
          release = resolve;
        });
      },
    };
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");

    await userEvent.click(await screen.findByRole("button", { name: /capture thumbnail/i }));
    const pending = await screen.findByRole("button", { name: /capturing/i });
    expect(pending).toBeDisabled();

    await userEvent.click(pending);
    expect(uploads).toBe(1);
    release("mxc://agency.gov/thumb1");
    await screen.findByRole("button", { name: /capture thumbnail/i });
  });

  it("abandons a capture that settles after leaving the board", async () => {
    const { layer } = setup();
    let reject!: (error: Error) => void;
    const host = {
      layer: layer as MatrixDataLayer,
      userId: SESSION.userId,
      boardServiceUserId: SERVICE_BOARD,
      uploadMedia: () =>
        new Promise<string>((_resolve, r) => {
          reject = r as (error: Error) => void;
        }),
    };
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");
    await userEvent.click(await screen.findByRole("button", { name: /capture thumbnail/i }));

    // Back to the list BEFORE it settles.
    await userEvent.click(screen.getByRole("button", { name: /back to activities/i }));
    await screen.findByRole("button", { name: "+ New" });

    reject(new Error("media rejected"));
    await new Promise((r) => setTimeout(r, 0));
    // The failure belongs to a board the user has left; surfacing it here would
    // attribute one board's error to another view.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // ...and reopening does not resurrect it, nor leave the control stuck.
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /capture thumbnail/i })).toBeEnabled();
  });

  it("captures a thumbnail end to end and shows it on the tile", async () => {
    const { host, layer, uploaded, resolvedMedia } = setup();
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");

    await userEvent.click(screen.getByRole("button", { name: /capture thumbnail/i }));

    // Rendered by the engine, uploaded to Matrix media...
    await waitFor(() => {
      expect(uploaded).toHaveLength(1);
    });
    // ...recorded by rewriting the board's room-state event...
    await waitFor(async () => {
      const [thumb] = await layer.listBoardThumbnails(ROOM_A);
      expect(thumb?.content.uri).toBe("mxc://agency.gov/thumb1");
    });

    // ...and fetched back through Chat's authenticated media path for the tile.
    await userEvent.click(screen.getByRole("button", { name: /back to activities/i }));
    await waitFor(() => {
      expect(resolvedMedia).toContain("mxc://agency.gov/thumb1");
    });
    expect(await screen.findByAltText("Preview of Untitled board")).toBeInTheDocument();
  });

  it("records the thumbnail in its own event, leaving the entry untouched", async () => {
    const { host, layer } = setup();
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");
    await userEvent.click(screen.getByRole("button", { name: /capture thumbnail/i }));

    await waitFor(async () => {
      const [thumb] = await layer.listBoardThumbnails(ROOM_A);
      expect(thumb?.content.uri).toBe("mxc://agency.gov/thumb1");
    });
    // The catalogue entry itself is never rewritten by a capture, so a
    // concurrent rename or archive cannot be undone by one.
    const [event] = await layer.listBoardEvents(ROOM_A);
    expect(event?.content).toMatchObject({
      title: "Untitled board",
      kind: "jam",
      lifecycle: "active",
      createdBy: SESSION.userId,
    });
    expect(event?.content).not.toHaveProperty("thumbnailUri");
  });
});

describe("ActivitiesPanel — comments", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  const openBoard = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");
  };

  it("opens a thread when the engine anchors a comment, and posts through Matrix", async () => {
    const { host, layer } = setup();
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await openBoard();

    // The engine reports that a user asked to comment on a shape.
    await waitFor(() => {
      expect(fakeEngineDrivers.size).toBeGreaterThan(0);
    });
    act(() => {
      for (const driver of fakeEngineDrivers.values()) driver.requestComment("n1");
    });

    await screen.findByRole("region", { name: "Comments" });
    await userEvent.type(
      screen.getByRole("textbox", { name: /add a comment/i }),
      "does this need a back button?",
    );
    await userEvent.click(screen.getByRole("button", { name: /^post$/i }));

    // All the way to the room's timeline and back — the only test where the
    // real store meets the real shell.
    expect(await screen.findByText("does this need a back button?")).toBeInTheDocument();
    const stored = (await layer.listBoardComments(ROOM_A)).comments;
    expect(stored.map((event) => event.content.body)).toEqual(["does this need a back button?"]);
  });

  it("shows a comment another client posts, without remounting", async () => {
    const { host, layer } = setup();
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await openBoard();
    await waitFor(() => {
      expect(fakeEngineDrivers.size).toBeGreaterThan(0);
    });
    act(() => {
      for (const driver of fakeEngineDrivers.values()) driver.requestComment("n1");
    });
    await screen.findByRole("region", { name: "Comments" });

    const [board] = await layer.listBoardEvents(ROOM_A);
    await act(async () => {
      await layer.sendBoardComment(ROOM_A, {
        boardId: board?.boardId ?? "",
        nodeId: "n1",
        body: "arriving from elsewhere",
      });
    });

    // The signal is `changed: "comments"`, which the store listens for and the
    // catalogue ignores.
    expect(await screen.findByText("arriving from elsewhere")).toBeInTheDocument();
  });
});

describe("ActivitiesPanel — what the banner claims", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  const openBoardIn = async (layer: InMemoryDataLayer, host: ReturnType<typeof setup>["host"]) => {
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await userEvent.click(await screen.findByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    return screen.findByTestId("classification-banner");
  };

  it("does not tell an encrypted room its comments are exposed", async () => {
    const { host, layer } = setup();
    layer.seed({
      rooms: [
        {
          ...roomDetail(ROOM_A, "Room A"),
          encryption: { kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" },
        },
      ],
    });

    const banner = await openBoardIn(layer, host);

    // Comments are ordinary messages in this room and carry its protection.
    // The board DOCUMENT does not, and the banner has to say both.
    await waitFor(() => {
      expect(banner).toHaveTextContent(/comments are end-to-end encrypted/i);
    });
    expect(banner).toHaveTextContent(/board.s contents are not end-to-end encrypted/i);
  });

  it("claims nothing about the discussion while the room is still unknown", async () => {
    const { host, layer } = setup();
    // Hold the room read open. Until it answers, this client does not know
    // whether the conversation is encrypted — and saying "not encrypted" on no
    // evidence is the one thing the neutral copy exists to prevent.
    let release!: () => void;
    const realDetail = layer.getRoom.bind(layer);
    layer.getRoom = (roomId: string) =>
      new Promise((resolve) => {
        release = () => {
          void realDetail(roomId).then(resolve);
        };
      });

    const banner = await openBoardIn(layer, host);

    expect(banner).toHaveTextContent(/comments follow this conversation.s encryption/i);
    expect(banner).not.toHaveTextContent(/comments are not encrypted/i);

    // …and it commits once it knows.
    await waitFor(() => {
      expect(release).toBeTypeOf("function");
    });
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => {
      expect(banner).toHaveTextContent(/comments are not encrypted/i);
    });
  });

  it("says plainly that an unencrypted room's comments are not protected", async () => {
    const { host, layer } = setup();
    const banner = await openBoardIn(layer, host);
    await waitFor(() => {
      expect(banner).toHaveTextContent(/comments are not encrypted/i);
    });
  });
});

describe("ActivitiesPanel — what a busy room costs", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  const openThread = async (layer: InMemoryDataLayer, host: ReturnType<typeof setup>["host"]) => {
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await userEvent.click(await screen.findByRole("button", { name: "Enable boards" }));
    await createBoard();
    await userEvent.click(await screen.findByRole("button", { name: /untitled board/i }));
    await screen.findByTestId("fake-engine-surface");
    await waitFor(() => {
      expect(fakeEngineDrivers.size).toBeGreaterThan(0);
    });
    act(() => {
      for (const driver of fakeEngineDrivers.values()) driver.requestComment("n1");
    });
    await screen.findByRole("region", { name: "Comments" });
  };

  it("does not re-read the timeline for ordinary room activity", async () => {
    const { host, layer } = setup();
    await openThread(layer, host);
    const reads = vi.spyOn(layer, "listBoardComments");

    // A message, a receipt: constant in a busy room, and on the desktop build
    // each of these reads is a network request for room history.
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A, changed: "activity" });
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(reads).not.toHaveBeenCalled();
  });

  it("does not re-list the catalogue when a comment arrives", async () => {
    const { host, layer } = setup();
    await openThread(layer, host);
    const listed = vi.spyOn(layer, "listBoardEvents");

    const [board] = await layer.listBoardEvents(ROOM_A);
    listed.mockClear();
    await act(async () => {
      await layer.sendBoardComment(ROOM_A, {
        boardId: board?.boardId ?? "",
        nodeId: "n1",
        body: "a remark",
      });
      await new Promise((r) => setTimeout(r, 0));
    });

    // A comment changes no catalogue entry. Classifying it broadly would
    // re-derive the room's board list — and its power levels — per comment.
    expect(listed).not.toHaveBeenCalled();
  });
});

describe("ActivitiesPanel — the Activities hub", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  /** Another manager in the room — the winner of races, the ender of others' retros. */
  const FACILITATOR: CeremonyContext = {
    author: "@fac:agency.gov",
    capabilities: new Set(["view", "comment", "edit"]),
    canManage: true,
  };

  const START = 1_753_800_000_000;
  const summaryFor = (sessionId: string): RetroSummaryContent => ({
    topics: [{ nodeId: "n1", text: "Deploys are slow", votes: 3 }],
    actionItems: [
      {
        actionId: "a1",
        text: "Automate the deploy",
        status: "open",
        sourceSessionId: sessionId,
        sourceNodeId: "n1",
      },
    ],
    participants: [FACILITATOR.author, SESSION.userId],
    startedAt: START,
    endedAt: START + 3_600_000,
  });

  /**
   * The hub's injection seam, mirroring `engine?`: a memory ceremony store
   * behind REAL panel bindings, and flows faked at exactly the contract the
   * hub consumes — `startRetro` claims a session in the store, `closeRetro`
   * ends it and freezes the listing entry, `listRetroSessions` answers the
   * entries. What stays real is everything the hub itself does with them.
   */
  const retroWorld = () => {
    const store = createMemoryCeremonyStore();
    const ops = createFakeBoardDocumentOps();
    const runner = createCeremonyRunner({ store, ops, hash: sha256Hex });
    const boardId = `${ROOM_A}|retro-live`;
    const world = {
      boardId,
      entries: [] as RetroSessionEntry[],
      starts: 0,
      closes: 0,
      repairs: [] as string[],
    };
    const flows: RetroFlows = {
      startRetro: async (_roomId, ctx) => {
        world.starts += 1;
        const session = await store.startSession(boardId, RETRO_DEFINITION, ctx);
        world.entries = [
          {
            sessionId: session.sessionId,
            boardId,
            live: true,
            startedAt: START,
            participants: [FACILITATOR.author, SESSION.userId],
          },
          ...world.entries,
        ];
        return { started: true, boardId, session };
      },
      closeRetro: async (_roomId, ctx) => {
        world.closes += 1;
        const head = world.entries.find((e) => e.live);
        if (head === undefined) throw new Error("no live entry to close");
        await store.endSession(boardId, ctx);
        const summary = summaryFor(head.sessionId);
        world.entries = world.entries.map((e) =>
          e === head
            ? {
                ...e,
                live: false,
                endedAt: summary.endedAt,
                participants: summary.participants,
                summary,
              }
            : e,
        );
        return { sessionId: head.sessionId, boardId, summary };
      },
      repairRetroProjections: (_roomId, sessionId) => {
        world.repairs.push(sessionId);
        return Promise.resolve();
      },
      listRetroSessions: () => Promise.resolve(world.entries),
    };
    const ceremonies: ActivitiesCeremonies = {
      bindings: { store, runner, ops, definition: RETRO_DEFINITION },
      flows,
    };
    return { ceremonies, store, world };
  };

  const renderHub = (
    layer: InMemoryDataLayer,
    host: ReturnType<typeof setup>["host"],
    ceremonies: ActivitiesCeremonies,
    over: Partial<React.ComponentProps<typeof ActivitiesPanel>> = {},
  ) =>
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine()}
        roomId={ROOM_A}
        canManage
        ceremonies={ceremonies}
        {...host}
        {...over}
      />,
      layer,
    );

  it("renders neither Live now nor Retros while no session exists", async () => {
    const { host, layer } = setup();
    const { ceremonies } = retroWorld();
    renderHub(layer, host, ceremonies);

    // The Boards section is up — the listing has had every chance to render.
    await screen.findByRole("heading", { name: "Boards" });
    await screen.findByText(/can.t create boards here/i);
    // Nothing renders empty (§2.5): no live banner without a session, no
    // Retros section before the first retro has ever run.
    expect(screen.queryByRole("heading", { name: "Live now" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Retros" })).toBeNull();
  });

  it("keeps purpose-tagged canvases out of the Boards section", async () => {
    const { host, layer } = setup();
    // Seeded straight into room state, as the retro flows provision it —
    // the catalogue filter is upstream, and this pins the HUB never showing
    // the session's canvas as an ordinary board whatever the path.
    await layer.putBoardEvent(ROOM_A, `${ROOM_A}|retro-x`, {
      kind: "jam",
      title: "Retro 2025-07-29",
      lifecycle: "active",
      createdBy: FACILITATOR.author,
      createdAt: START,
      updatedAt: START,
      purpose: "retro",
      sessionId: `${ROOM_A}|retro-x:x`,
    });
    await layer.putBoardEvent(ROOM_A, `${ROOM_A}|b1`, {
      kind: "jam",
      title: "Design sketches",
      lifecycle: "active",
      createdBy: SESSION.userId,
      createdAt: START,
      updatedAt: START,
    });
    const { ceremonies } = retroWorld();
    renderHub(layer, host, ceremonies);

    expect(await screen.findByText("Design sketches")).toBeInTheDocument();
    // The canvas appears exactly once — as a session, never as a board (§3.1).
    expect(screen.queryByText("Retro 2025-07-29")).toBeNull();
  });

  it("lists a running retro under Live now and joins it in one click", async () => {
    const { host, layer } = setup();
    const { ceremonies } = retroWorld();
    await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    renderHub(layer, host, ceremonies);

    await screen.findByRole("heading", { name: "Live now" });
    const row = screen.getByRole("button", { name: /join/i });
    expect(row).toHaveTextContent(retroTitleOf(START));
    expect(row).toHaveTextContent("2 participants");

    await userEvent.click(row);
    // The full-screen session surface: the rail is up, and the reflect phase
    // has already narrowed the canvas — reflection is private, nobody draws.
    expect(await screen.findByRole("list", { name: "Phases" })).toBeInTheDocument();
    await waitFor(() => {
      expectCanEdit("false");
    });
  });

  it("starts a retro from + New and opens its session surface", async () => {
    const { host, layer } = setup();
    const { ceremonies, world } = retroWorld();
    renderHub(layer, host, ceremonies);

    // Sessions are verbs of a PROVISIONED room: enabling installs the board
    // thresholds and the ceremony overrides participants' ballots need.
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));

    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /start retro/i }));

    expect(await screen.findByRole("list", { name: "Phases" })).toBeInTheDocument();
    expect(world.starts).toBe(1);
  });

  it("withholds Start retro until the room is provisioned", async () => {
    const { host, layer } = setup();
    const { ceremonies } = retroWorld();
    renderHub(layer, host, ceremonies);

    // A manager in an unprovisioned room could WRITE the session — PL 50
    // clears state_default — but every participant's ballot would 403 for
    // want of the ceremony overrides. No + New here at all: provisioning is
    // the setup notice's job, and the verb appears once it has run.
    await screen.findByText(/can.t create boards here/i);
    expect(screen.queryByRole("button", { name: "+ New" })).toBeNull();
  });

  it("joins the winner's session on a lost start race, exactly as §2.2 says", async () => {
    const { host, layer } = setup();
    const { ceremonies, store, world } = retroWorld();
    // The winner's claim landed first.
    await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    // This client's flow loses the race: `started: false`, the winner's
    // session in the answer — the flow has already abandoned the generated id.
    const racing: ActivitiesCeremonies = {
      bindings: ceremonies.bindings,
      flows: {
        ...ceremonies.flows,
        startRetro: async (_roomId, ctx) => {
          const session = await store.getState(world.boardId, ctx);
          if (session === null) throw new Error("winner's session missing");
          return { started: false, boardId: world.boardId, session };
        },
      },
    };
    renderHub(layer, host, racing);

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /start retro/i }));

    // JOINED, not errored: the winner's session fills the surface...
    expect(await screen.findByRole("list", { name: "Phases" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    // ...and no second session was ever minted.
    expect(world.starts).toBe(1);
  });

  it("opens a past retro as its frozen summary over a read-only canvas", async () => {
    const { host, layer } = setup();
    const { ceremonies, world } = retroWorld();
    const sessionId = `${world.boardId}:frozen`;
    const summary = summaryFor(sessionId);
    world.entries = [
      {
        sessionId,
        boardId: world.boardId,
        live: false,
        startedAt: START,
        endedAt: summary.endedAt,
        participants: summary.participants,
        summary,
      },
    ];
    renderHub(layer, host, ceremonies);

    await screen.findByRole("heading", { name: "Retros" });
    const row = screen.getByRole("button", { name: new RegExp(retroTitleOf(START)) });
    // Date-derived title, participant count, action-item count — the row is
    // the record's face (§2.5).
    expect(row).toHaveTextContent("2 participants");
    expect(row).toHaveTextContent("1 action item");

    await userEvent.click(row);
    expect(await screen.findByRole("button", { name: /back to activities/i })).toBeInTheDocument();
    // The frozen summary, from the record alone...
    expect(screen.getByText("Deploys are slow")).toBeInTheDocument();
    expect(screen.getByText("Automate the deploy")).toBeInTheDocument();
    // ...and the archived canvas mounted with a grant that LACKS edit.
    await waitFor(() => {
      expectCanEdit("false");
    });
  });

  it("routes the panel's End through closeRetro and lands on the frozen entry", async () => {
    const { host, layer } = setup();
    const { ceremonies, world } = retroWorld();
    await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    renderHub(layer, host, ceremonies);

    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await screen.findByRole("list", { name: "Phases" });

    // The End control, behind its confirm: the full §2.4 sequence rides
    // closeRetro — freeze, frozen record, summary card — never a bare end.
    await userEvent.click(screen.getByRole("button", { name: "End retro" }));
    await userEvent.click(await screen.findByRole("button", { name: "End" }));

    expect(world.closes).toBe(1);
    // The hub takes the surface back and shows the frozen entry.
    await screen.findByRole("heading", { name: "Retros" });
    expect(screen.getByRole("button", { name: new RegExp(retroTitleOf(START)) })).toHaveTextContent(
      "1 action item",
    );
    expect(screen.queryByRole("heading", { name: "Live now" })).toBeNull();
  });

  it("keeps retros on the jam engine, never the design engine", async () => {
    const { host, layer } = setup();
    const { ceremonies } = retroWorld();
    await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    renderHub(layer, host, ceremonies, {
      engine: createFakeEngine({ kind: "jam" }),
      designEngine: createFakeEngine({ kind: "design" }),
    });

    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await screen.findByRole("list", { name: "Phases" });
    // A retro canvas is a jam board (an Excalidraw scene); the design engine must
    // never mount it, even when one is wired for the room's design boards.
    expect(surfaceKind()).toBe("jam");
  });

  it("narrows the canvas per phase and keeps ONE engine session throughout", async () => {
    const { host, layer } = setup();
    const { ceremonies, world } = retroWorld();
    await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    renderHub(layer, host, ceremonies);
    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await screen.findByRole("list", { name: "Phases" });

    // Reflect: the board is mounted but off stage and stripped of `edit` —
    // the panel hides its slot rather than unmounting it, because the engine
    // session lives inside.
    const mounted = await waitFor(() => {
      const node = engineSurface();
      expect(node.closest(".bk-ceremony-board")).not.toBeNull();
      return node;
    });
    // Concealed by inline visibility with the layout box KEPT — display:none
    // was the bug where the canvas mounted at 0x0 and stayed blank.
    expect(mounted.closest(".bk-ceremony-board")).toHaveStyle({ visibility: "hidden" });
    await untilCanEdit("false");

    // Group hands the board the stage and the tools back…
    await act(async () => {
      await ceremonies.bindings.store.advance(world.boardId, "group", FACILITATOR);
    });
    await waitFor(() => {
      expect(engineSurface().closest(".bk-ceremony-board")).toHaveStyle({ visibility: "visible" });
    });
    await untilCanEdit("true");
    // …and it is the SAME session: a remount would discard in-progress work.
    expect(engineSurface()).toBe(mounted);

    // Voting takes both away again, still the same node.
    await act(async () => {
      await ceremonies.bindings.store.advance(world.boardId, "vote", FACILITATOR);
    });
    await waitFor(() => {
      expect(engineSurface().closest(".bk-ceremony-board")).toHaveStyle({ visibility: "hidden" });
    });
    await untilCanEdit("false");
    expect(engineSurface()).toBe(mounted);
  });

  it("concedes to a winner revealed while the join's repair was still in flight", async () => {
    const { host, layer } = setup();
    const { ceremonies, store, world } = retroWorld();
    // The claim this client joins — about to lose to a rival that syncs in
    // while the join's repair is still running.
    const loserBoard = `${ROOM_A}|retro-loser`;
    const loser = await store.startSession(loserBoard, RETRO_DEFINITION, FACILITATOR);
    world.entries = [
      {
        sessionId: loser.sessionId,
        boardId: loserBoard,
        live: true,
        startedAt: START + 1_000,
        participants: [SESSION.userId],
      },
    ];
    // Only the JOIN's repair is held open; the concession's own later
    // repair resolves at once — it is the join's window under test. The
    // listing likewise answers only twice — the hub's first read and the
    // one that lands INSIDE the repair window — and then holds, so the
    // during-repair snapshot is the only evidence the concession can act
    // on: a post-mount re-read arriving anyway would mask an epoch that
    // stamped this open too late.
    let repairCalls = 0;
    let release: (() => void) | null = null;
    let listReads = 0;
    const gated: ActivitiesCeremonies = {
      bindings: ceremonies.bindings,
      flows: {
        ...ceremonies.flows,
        repairRetroProjections: () => {
          repairCalls += 1;
          if (repairCalls > 1) return Promise.resolve();
          return new Promise((resolve) => {
            release = () => {
              resolve();
            };
          });
        },
        listRetroSessions: (...args) => {
          listReads += 1;
          if (listReads <= 2) return ceremonies.flows.listRetroSessions(...args);
          return new Promise(() => {
            // Held forever; the test ends before anyone misses it.
          });
        },
      },
    };
    renderHub(layer, host, gated);
    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await waitFor(() => {
      expect(release).not.toBeNull();
    });

    // Sync reveals the elected rival IN the repair window: the listing that
    // carries it must count as postdating this open, or the mount would
    // reject the very winner it already knows about.
    const winner = await store.startSession(world.boardId, RETRO_DEFINITION, FACILITATOR);
    await store.advance(world.boardId, "group", FACILITATOR);
    world.entries = [
      {
        sessionId: winner.sessionId,
        boardId: world.boardId,
        live: true,
        startedAt: START,
        participants: [FACILITATOR.author, SESSION.userId],
      },
    ];
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });
    act(() => {
      release?.();
    });

    // The concession lands on the winner — observably in GROUP, board on
    // stage, tools returned — not on the mounted loser's reflect.
    await untilCanEdit("true");
    await waitFor(() => {
      expect(engineSurface().closest(".bk-ceremony-board")).toHaveStyle({ visibility: "visible" });
    });
  });

  it("retires the losing surface while the winner's repair is in flight", async () => {
    const { host, layer } = setup();
    const { ceremonies, store, world } = retroWorld();
    const loserBoard = `${ROOM_A}|retro-loser`;
    const loser = await store.startSession(loserBoard, RETRO_DEFINITION, FACILITATOR);
    world.entries = [
      {
        sessionId: loser.sessionId,
        boardId: loserBoard,
        live: true,
        startedAt: START + 1_000,
        participants: [SESSION.userId],
      },
    ];
    // The JOIN's repair resolves at once; the CONCESSION's is held open.
    let repairCalls = 0;
    let release: (() => void) | null = null;
    const gated: ActivitiesCeremonies = {
      bindings: ceremonies.bindings,
      flows: {
        ...ceremonies.flows,
        repairRetroProjections: () => {
          repairCalls += 1;
          if (repairCalls === 1) return Promise.resolve();
          return new Promise((resolve) => {
            release = () => {
              resolve();
            };
          });
        },
      },
    };
    renderHub(layer, host, gated);
    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await screen.findByRole("list", { name: "Phases" });

    const winner = await store.startSession(world.boardId, RETRO_DEFINITION, FACILITATOR);
    await store.advance(world.boardId, "group", FACILITATOR);
    world.entries = [
      {
        sessionId: winner.sessionId,
        boardId: world.boardId,
        live: true,
        startedAt: START,
        participants: [FACILITATOR.author, SESSION.userId],
      },
    ];
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });

    // The loser's controls are GONE the moment the defeat is known — left
    // mounted through a slow repair, its End would close the elected
    // winner. The hub stands in, its Live now row naming the winner.
    await waitFor(() => {
      expect(screen.queryByRole("list", { name: "Phases" })).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "End retro" })).toBeNull();
    await screen.findByRole("heading", { name: "Live now" });

    await waitFor(() => {
      expect(release).not.toBeNull();
    });
    act(() => {
      release?.();
    });
    // The winner's surface lands once its repair settles.
    await screen.findByRole("list", { name: "Phases" });
    await untilCanEdit("true");
  });

  it("supersedes a pending join when another activity is chosen", async () => {
    const { host, layer } = setup();
    await layer.putBoardEvent(ROOM_A, `${ROOM_A}|b1`, {
      kind: "jam",
      title: "Design sketches",
      lifecycle: "active",
      createdBy: SESSION.userId,
      createdAt: START,
      updatedAt: START,
    });
    const { ceremonies } = retroWorld();
    await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    let release: (() => void) | null = null;
    const gated: ActivitiesCeremonies = {
      bindings: ceremonies.bindings,
      flows: {
        ...ceremonies.flows,
        repairRetroProjections: () =>
          new Promise((resolve) => {
            release = () => {
              resolve();
            };
          }),
      },
    };
    renderHub(layer, host, gated);

    // Join — the repair holds, so the hub stays interactive underneath…
    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await waitFor(() => {
      expect(release).not.toBeNull();
    });
    // …and the user picks a BOARD instead.
    await userEvent.click(screen.getByRole("button", { name: /design sketches/i }));
    await screen.findByRole("button", { name: /back to activities/i });

    // The stale join settles: the newer choice stands — the retro must not
    // land on top of a board the user has since opened.
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("list", { name: "Phases" })).toBeNull();
    expect(screen.getByRole("button", { name: /back to activities/i })).toBeInTheDocument();
  });

  it("supersedes a pending start when another activity is chosen", async () => {
    const { host, layer } = setup();
    await layer.putBoardEvent(ROOM_A, `${ROOM_A}|b1`, {
      kind: "jam",
      title: "Design sketches",
      lifecycle: "active",
      createdBy: SESSION.userId,
      createdAt: START,
      updatedAt: START,
    });
    const { ceremonies, world } = retroWorld();
    // The whole claim/provision flow is held open — the window in which the
    // user may change their mind, or sync may reveal a truer answer.
    let release: (() => void) | null = null;
    const gated: ActivitiesCeremonies = {
      bindings: ceremonies.bindings,
      flows: {
        ...ceremonies.flows,
        startRetro: (...args) =>
          new Promise((resolve) => {
            release = () => {
              resolve(ceremonies.flows.startRetro(...args));
            };
          }),
      },
    };
    renderHub(layer, host, gated);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /start retro/i }));
    await waitFor(() => {
      expect(release).not.toBeNull();
    });

    // The user opens a BOARD while the start is still claiming.
    await userEvent.click(screen.getByRole("button", { name: /design sketches/i }));
    await screen.findByRole("button", { name: /back to activities/i });

    // The start completes — a real session exists — but the mount was
    // outranked by the newer choice and must not land on top of it.
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(world.starts).toBe(1);
    expect(screen.queryByRole("list", { name: "Phases" })).toBeNull();
    expect(screen.getByRole("button", { name: /back to activities/i })).toBeInTheDocument();
  });

  it("never mounts a claim already defeated during its pending open", async () => {
    const { host, layer } = setup();
    const { ceremonies, store, world } = retroWorld();
    const loserBoard = `${ROOM_A}|retro-loser`;
    const loser = await store.startSession(loserBoard, RETRO_DEFINITION, FACILITATOR);
    world.entries = [
      {
        sessionId: loser.sessionId,
        boardId: loserBoard,
        live: true,
        startedAt: START + 1_000,
        participants: [SESSION.userId],
      },
    ];
    // Every ceremony read the mounted surfaces make, recorded by board: a
    // defeated claim mounting even transiently would read its own board.
    const reads: string[] = [];
    let repairCalls = 0;
    let release: (() => void) | null = null;
    const spied: ActivitiesCeremonies = {
      bindings: {
        ...ceremonies.bindings,
        store: {
          ...ceremonies.bindings.store,
          getState: (boardId, ctx) => {
            reads.push(boardId);
            return ceremonies.bindings.store.getState(boardId, ctx);
          },
        },
      },
      flows: {
        ...ceremonies.flows,
        repairRetroProjections: () => {
          repairCalls += 1;
          if (repairCalls > 1) return Promise.resolve();
          return new Promise((resolve) => {
            release = () => {
              resolve();
            };
          });
        },
      },
    };
    renderHub(layer, host, spied);
    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await waitFor(() => {
      expect(release).not.toBeNull();
    });

    // The elected winner syncs in while the join's repair is still held.
    const winner = await store.startSession(world.boardId, RETRO_DEFINITION, FACILITATOR);
    await store.advance(world.boardId, "group", FACILITATOR);
    world.entries = [
      {
        sessionId: winner.sessionId,
        boardId: world.boardId,
        live: true,
        startedAt: START,
        participants: [FACILITATOR.author, SESSION.userId],
      },
    ];
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });

    reads.length = 0;
    act(() => {
      release?.();
    });

    // The winner mounts DIRECTLY — the defeat was known before the commit,
    // so the loser's surface never existed to act from.
    await screen.findByRole("list", { name: "Phases" });
    await untilCanEdit("true");
    expect(reads).not.toContain(loserBoard);
  });

  it("an older listing resolving last cannot resurrect a defeated claim", async () => {
    const { host, layer } = setup();
    const { ceremonies, store, world } = retroWorld();
    const loserBoard = `${ROOM_A}|retro-loser`;
    const loser = await store.startSession(loserBoard, RETRO_DEFINITION, FACILITATOR);
    const loserEntry: RetroSessionEntry = {
      sessionId: loser.sessionId,
      boardId: loserBoard,
      live: true,
      startedAt: START + 1_000,
      participants: [SESSION.userId],
    };
    world.entries = [loserEntry];

    const reads: string[] = [];
    let listCalls = 0;
    let releaseStale: (() => void) | null = null;
    let releaseRepair: (() => void) | null = null;
    let repairCalls = 0;
    const spied: ActivitiesCeremonies = {
      bindings: {
        ...ceremonies.bindings,
        store: {
          ...ceremonies.bindings.store,
          getState: (boardId, ctx) => {
            reads.push(boardId);
            return ceremonies.bindings.store.getState(boardId, ctx);
          },
        },
      },
      flows: {
        ...ceremonies.flows,
        repairRetroProjections: () => {
          repairCalls += 1;
          if (repairCalls > 1) return Promise.resolve();
          return new Promise((resolve) => {
            releaseRepair = () => {
              resolve();
            };
          });
        },
        listRetroSessions: (...args) => {
          listCalls += 1;
          // The SECOND read — one of two the same structural update races —
          // is held, then resolved LAST with the stale pre-winner snapshot.
          if (listCalls === 2) {
            return new Promise((resolve) => {
              releaseStale = () => {
                resolve([loserEntry]);
              };
            });
          }
          return ceremonies.flows.listRetroSessions(...args);
        },
      },
    };
    renderHub(layer, host, spied);
    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await waitFor(() => {
      expect(releaseRepair).not.toBeNull();
    });

    // The winner syncs in; one structural update issues two reads in the
    // same surface epoch. The third resolves with the winner; the held
    // second will resolve after it, carrying the stale loser truth.
    const winner = await store.startSession(world.boardId, RETRO_DEFINITION, FACILITATOR);
    await store.advance(world.boardId, "group", FACILITATOR);
    world.entries = [
      {
        sessionId: winner.sessionId,
        boardId: world.boardId,
        live: true,
        startedAt: START,
        participants: [FACILITATOR.author, SESSION.userId],
      },
    ];
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });
    await waitFor(() => {
      expect(listCalls).toBeGreaterThanOrEqual(3);
    });

    // The stale read lands LAST — and must not overwrite the newer truth.
    await act(async () => {
      releaseStale?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    reads.length = 0;
    act(() => {
      releaseRepair?.();
    });

    // The mount still sees the winner: the defeated claim never commits.
    await screen.findByRole("list", { name: "Phases" });
    await untilCanEdit("true");
    expect(reads).not.toContain(loserBoard);
  });

  it("exits to the hub when a mounted session's record is swept", async () => {
    const { host, layer } = setup();
    const { ceremonies, world } = retroWorld();
    await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    // A store whose record can be SWEPT out from under the surface — the
    // §2.2 clear, which leaves no frozen record to observe an endedAt on.
    let swept = false;
    const sweepable: ActivitiesCeremonies = {
      bindings: {
        ...ceremonies.bindings,
        store: {
          ...ceremonies.bindings.store,
          getState: (boardId, ctx) =>
            swept ? Promise.resolve(null) : ceremonies.bindings.store.getState(boardId, ctx),
        },
      },
      flows: ceremonies.flows,
    };
    renderHub(layer, host, sweepable);
    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await screen.findByRole("list", { name: "Phases" });

    // The winner's close clears the shadow and freezes ITSELF; this client
    // observes only the aftermath: its own session gone, a frozen stranger
    // in the listing.
    swept = true;
    const summary = summaryFor("elsewhere");
    world.entries = [
      {
        sessionId: "elsewhere",
        boardId: `${ROOM_A}|retro-elsewhere`,
        live: false,
        startedAt: START,
        endedAt: summary.endedAt,
        participants: summary.participants,
        summary,
      },
    ];
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });

    // Cleared is closure: the hub takes the surface back rather than
    // stranding the user on a meeting that no longer exists anywhere.
    await screen.findByRole("heading", { name: "Retros" });
    expect(screen.queryByRole("list", { name: "Phases" })).toBeNull();
  });

  it("opens the live session directly when mounted with joinLive", async () => {
    const { host, layer } = setup();
    const { ceremonies } = retroWorld();
    await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    renderHub(layer, host, ceremonies, { joinLive: true });

    // The header's "Retro live — Join" skips the hub: no clicks here.
    expect(await screen.findByRole("list", { name: "Phases" })).toBeInTheDocument();
  });

  it("runs a header Start intent once the create gate answers", async () => {
    const { host, layer } = setup();
    // Provisioned ahead of time: the intent runs only where the gate says yes.
    await layer.enableBoards(ROOM_A, 0);
    const { ceremonies, world } = retroWorld();
    renderHub(layer, host, ceremonies, { startIntent: true });

    // The header menu's verb, landed: no clicks here either.
    expect(await screen.findByRole("list", { name: "Phases" })).toBeInTheDocument();
    expect(world.starts).toBe(1);
  });

  it("drops a header Start intent in an unprovisioned room", async () => {
    const { host, layer } = setup();
    const { ceremonies, world } = retroWorld();
    renderHub(layer, host, ceremonies, { startIntent: true });

    // The gate says no: the hub shows itself — setup notice and all — and
    // no session was minted for a room whose participants could not vote.
    await screen.findByText(/can.t create boards here/i);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(world.starts).toBe(0);
    expect(screen.queryByRole("list", { name: "Phases" })).toBeNull();
  });

  it("repairs a joined session's projections BEFORE the surface mounts — §2.3", async () => {
    const { host, layer } = setup();
    const { ceremonies, world } = retroWorld();
    const started = await ceremonies.flows.startRetro(ROOM_A, FACILITATOR);
    // Hold the repair open: the board record it may be (re)writing is
    // exactly what the mounting engine is about to mint a ticket for, and a
    // mount refused mid-repair is terminal for that surface.
    let release!: () => void;
    const gated: ActivitiesCeremonies = {
      bindings: ceremonies.bindings,
      flows: {
        ...ceremonies.flows,
        repairRetroProjections: (_roomId, sessionId) => {
          world.repairs.push(sessionId);
          return new Promise((resolve) => {
            release = () => {
              resolve();
            };
          });
        },
      },
    };
    renderHub(layer, host, gated);

    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await waitFor(() => {
      expect(release).toBeTypeOf("function");
    });
    // The join is exactly the crashed-winner recovery moment: an authorized
    // observer recreates whatever projection the winner never landed — and
    // the surface waits for the outcome rather than racing it.
    expect(world.repairs).toEqual([started.session.sessionId]);
    expect(screen.queryByRole("list", { name: "Phases" })).toBeNull();

    act(() => {
      release();
    });
    expect(await screen.findByRole("list", { name: "Phases" })).toBeInTheDocument();
  });

  it("does not concede to a pre-start listing snapshot", async () => {
    const { host, layer } = setup();
    const { ceremonies, store, world } = retroWorld();
    // Session A: over in truth, still "live" in the listing snapshot the hub
    // holds when the user starts B. Advanced to GROUP so a wrongful re-open
    // has an observable signature (board on stage, tools returned).
    const aBoard = `${ROOM_A}|retro-a`;
    const a = await store.startSession(aBoard, RETRO_DEFINITION, FACILITATOR);
    await store.advance(aBoard, "group", FACILITATOR);
    world.entries = [
      {
        sessionId: a.sessionId,
        boardId: aBoard,
        live: true,
        startedAt: START,
        participants: [FACILITATOR.author],
      },
    ];
    // The listing answers once — the pre-start snapshot — then holds, so the
    // stale window stays open for the whole assertion.
    let delivered = false;
    let deliver: (() => void) | null = null;
    const gated: ActivitiesCeremonies = {
      bindings: ceremonies.bindings,
      flows: {
        ...ceremonies.flows,
        listRetroSessions: (...args) => {
          if (!delivered) {
            delivered = true;
            return ceremonies.flows.listRetroSessions(...args);
          }
          return new Promise((resolve) => {
            deliver = () => {
              resolve(world.entries);
            };
          });
        },
      },
    };
    renderHub(layer, host, gated);
    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));

    // Start B while the held snapshot still says A is live.
    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /start retro/i }));
    await screen.findByRole("list", { name: "Phases" });
    // B sits in reflect: canvas off stage, tools off. If the stale snapshot
    // were read as an elected rival, A's GROUP surface would replace it.
    await untilCanEdit("false");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expectCanEdit("false");

    // A listing that POSTDATES the start — A frozen, B elected — keeps the
    // surface where it is.
    world.entries = world.entries.map((e) =>
      e.sessionId === a.sessionId ? { ...e, live: false, endedAt: START } : e,
    );
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });
    await waitFor(() => {
      expect(deliver).not.toBeNull();
    });
    await act(async () => {
      deliver?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expectCanEdit("false");
    expect(screen.getByRole("list", { name: "Phases" })).toBeInTheDocument();
  });

  it("concedes a mounted shadow claim to the elected session", async () => {
    const { host, layer } = setup();
    const { ceremonies, store, world } = retroWorld();
    // This client's own claim — locally elected, mounted, and about to lose.
    const loserBoard = `${ROOM_A}|retro-loser`;
    const loser = await store.startSession(loserBoard, RETRO_DEFINITION, FACILITATOR);
    world.entries = [
      {
        sessionId: loser.sessionId,
        boardId: loserBoard,
        live: true,
        startedAt: START + 1_000,
        participants: [SESSION.userId],
      },
    ];
    renderHub(layer, host, ceremonies);
    await userEvent.click(await screen.findByRole("button", { name: /join/i }));
    await screen.findByRole("list", { name: "Phases" });
    // Reflect narrows the mounted shadow's canvas: the observable signature
    // this claim is the one on screen.
    await untilCanEdit("false");

    // Sync reveals the RIVAL claim with the earlier stamp: every reader
    // elects it, the listing suppresses the shadow (phase-1's rule), and a
    // mounted surface must concede rather than keep meeting alone — its End
    // would close the WINNER while looking at the loser.
    const winner = await store.startSession(world.boardId, RETRO_DEFINITION, FACILITATOR);
    await store.advance(world.boardId, "group", FACILITATOR);
    world.entries = [
      {
        sessionId: winner.sessionId,
        boardId: world.boardId,
        live: true,
        startedAt: START,
        participants: [FACILITATOR.author, SESSION.userId],
      },
    ];
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });

    // The surface re-points into the winner's meeting — observably: the
    // winner sits in GROUP, whose canvas is on stage with tools returned.
    await untilCanEdit("true");
    await waitFor(() => {
      expect(engineSurface().closest(".bk-ceremony-board")).toHaveStyle({ visibility: "visible" });
    });
  });

  it("withholds Start retro from non-managers", async () => {
    const { host, layer } = setup();
    const { ceremonies } = retroWorld();
    renderHub(layer, host, ceremonies, { canManage: false });

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));

    expect(await screen.findByRole("menuitem", { name: /new jam board/i })).toBeInTheDocument();
    // Facilitation is a manager's verb (§2.5); a participant is offered
    // boards, not a session they could not run.
    expect(screen.queryByRole("menuitem", { name: /start retro/i })).toBeNull();
  });

  it("offers no Start retro when the layer has no ceremonies", async () => {
    const { host, layer } = setup();
    // No injected ceremonies and no ceremony client on the layer: retro
    // machinery is absent, not broken (see ceremonies/wiring.ts).
    renderPanel(
      <ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} canManage {...host} />,
      layer,
    );

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));

    expect(await screen.findByRole("menuitem", { name: /new jam board/i })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /start retro/i })).toBeNull();
  });
});

describe("ActivitiesPanel — the design service invite", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  const DESIGN = "@design-sync:agency.gov";

  /** Records every invite the panel asks for, keeping the layer's real behaviour. */
  const recordInvites = (layer: InMemoryDataLayer): string[] => {
    const invites: string[] = [];
    const real = layer.inviteUser.bind(layer);
    layer.inviteUser = (roomId, userId) => {
      invites.push(userId);
      return real(roomId, userId);
    };
    return invites;
  };

  const renderWithDesign = (layer: InMemoryDataLayer, host: ReturnType<typeof setup>["host"]) =>
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine({ kind: "jam" })}
        designEngine={createFakeEngine({ kind: "design" })}
        roomId={ROOM_A}
        designServiceUserId={DESIGN}
        {...host}
      />,
      layer,
    );

  it("invites the design service once, on the FIRST design board created", async () => {
    const { host, layer } = setup();
    const invites = recordInvites(layer);
    renderWithDesign(layer, host);

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));

    await createDesignBoard("Design one");
    // The gateway is invited so it can grade the board it now has to read.
    await waitFor(() => {
      expect(invites).toContain(DESIGN);
    });
    expect(invites.filter((id) => id === DESIGN)).toHaveLength(1);

    // A second design board finds the account already a member — no re-invite.
    await createDesignBoard("Design two");
    await screen.findByText("Design two");
    expect(invites.filter((id) => id === DESIGN)).toHaveLength(1);
  });

  it("does NOT invite the design service for a jam board", async () => {
    const { host, layer } = setup();
    const invites = recordInvites(layer);
    renderWithDesign(layer, host);

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));

    await createBoard(); // a JAM board
    await screen.findByText("Untitled board");
    // A tick for any stray post-create work to have fired.
    await new Promise((r) => setTimeout(r, 0));
    // No boardServiceUserId is set either, so enabling invited nobody: a jam
    // board's creation never reaches the design principal.
    expect(invites).not.toContain(DESIGN);
  });

  it("surfaces an actionable degraded banner when the invite is refused, then clears it on a successful retry", async () => {
    const { host, layer } = setup();
    let refuse = true;
    const real = layer.inviteUser.bind(layer);
    layer.inviteUser = async (roomId, userId) => {
      // The creator lacking invite power, or an unreachable homeserver.
      if (refuse) throw new Error("M_FORBIDDEN: not allowed to invite");
      return real(roomId, userId);
    };
    renderWithDesign(layer, host);

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await createDesignBoard();

    // The board WAS created, but the gateway could not be added — the banner
    // says so, and is actionable rather than a silent console log.
    expect(await screen.findByText(/design service couldn.t be added/i)).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: /retry/i });

    // The invite now succeeds; retrying in place clears the banner.
    refuse = false;
    await userEvent.click(retry);
    await waitFor(() => {
      expect(screen.queryByText(/design service couldn.t be added/i)).toBeNull();
    });
  });

  it("offers no New design board affordance when the design tier is off", async () => {
    // Registry semantics: design off (no service wired) hides the whole surface, so
    // there is no design-board affordance to invite or degrade in the first place.
    const { host, layer } = setup({ design: false });
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine({ kind: "jam" })}
        designEngine={createFakeEngine({ kind: "design" })}
        roomId={ROOM_A}
        {...host}
      />,
      layer,
    );

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    // The board (jam) tier is still on, so + New exists — but the design item is gone.
    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
    expect(screen.getByRole("menuitem", { name: /new jam board/i })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /new design board/i })).toBeNull();
  });

  it("offers no New jam board affordance when the board tier is off", async () => {
    // Boards off (no relay wired): the jam affordance is gone; design remains.
    const { host, layer } = setup({ board: false });
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine({ kind: "jam" })}
        designEngine={createFakeEngine({ kind: "design" })}
        roomId={ROOM_A}
        {...host}
      />,
      layer,
    );

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
    expect(screen.queryByRole("menuitem", { name: /new jam board/i })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /new design board/i })).toBeInTheDocument();
  });

  it("leaves no board surface when every board tier is off", async () => {
    // Off hides the whole surface: no Boards section, no "Enable boards", no + New.
    const { host, layer } = setup({ board: false, design: false });
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: /^Boards$/ })).toBeNull();
    });
    expect(screen.queryByText(/can.t create boards here/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "+ New" })).toBeNull();
  });

  it("invites BOTH principals independently — board service on enable, design service on the first design board", async () => {
    const BOARD = "@jam-sync:agency.gov";
    const { host, layer } = setup();
    const invites = recordInvites(layer);
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine({ kind: "jam" })}
        designEngine={createFakeEngine({ kind: "design" })}
        roomId={ROOM_A}
        boardServiceUserId={BOARD}
        designServiceUserId={DESIGN}
        {...host}
      />,
      layer,
    );

    await screen.findByText(/can.t create boards here/i);
    await userEvent.click(screen.getByRole("button", { name: "Enable boards" }));
    // Enabling boards invites the JAM relay's account — the existing flow, which
    // this feature must leave completely alone.
    await waitFor(() => {
      expect(invites).toContain(BOARD);
    });
    expect(invites).not.toContain(DESIGN);

    // The design account rides the FIRST design board, separately.
    await createDesignBoard();
    await waitFor(() => {
      expect(invites).toContain(DESIGN);
    });
    // The board service was invited exactly once, by the enable: a design
    // board's creation never re-touches it.
    expect(invites.filter((id) => id === BOARD)).toHaveLength(1);
  });
});

describe("ActivitiesPanel — workspace", () => {
  const WORKSPACE_ORIGIN = "https://cryptpad.example.org";

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:workspace");
    URL.revokeObjectURL = vi.fn();
  });

  const setupWorkspace = () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({
      // Workspace requires E2EE — the pad seals its session key in a megolm event.
      rooms: [
        {
          ...roomDetail(ROOM_A, "Room A"),
          encryption: { kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" },
        },
      ],
      powerLevels: { [ROOM_A]: adminPowerLevels() },
      // A room's document list is for its MEMBERS, so the acting user has to be one.
      members: {
        [ROOM_A]: [
          {
            userId: SESSION.userId,
            displayName: "Alice",
            powerLevel: 100,
            role: "admin",
            presence: "online",
            membership: "join",
          },
        ],
      },
    });
    const host = {
      layer: layer as MatrixDataLayer,
      userId: SESSION.userId,
      uploadMedia: () => Promise.resolve("mxc://agency.gov/x"),
    };
    return { layer, host };
  };

  /** A document shared into this room, as the room's Workspace list reads it. */
  const seedDoc = async (layer: InMemoryDataLayer, title: string) => {
    const doc = await layer.createWorkspaceDoc("doc", title, "");
    await layer.grantWorkspaceAccess(doc.docId, { kind: "room", value: ROOM_A }, "edit");
    return doc;
  };

  it("offers New document, creates one and opens its editor", async () => {
    const { layer, host } = setupWorkspace();
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine()}
        roomId={ROOM_A}
        workspaceOrigin={WORKSPACE_ORIGIN}
        {...host}
      />,
      layer,
    );
    await userEvent.click(await screen.findByRole("button", { name: "+ New" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /new document/i }));
    // The pad opens: the host iframe mounts, pinned to the configured CryptPad origin.
    const frame = await screen.findByTitle("Untitled document");
    expect(frame.getAttribute("src")).toContain(
      `cryptPadOrigin=${encodeURIComponent(WORKSPACE_ORIGIN)}`,
    );
    // …and it was created in gateway custody and shared into this room.
    await waitFor(async () => {
      expect(await layer.listWorkspaceDocsForRoom(ROOM_A)).toHaveLength(1);
    });
  });

  it("lists a document shared into this room and opens it", async () => {
    const { layer, host } = setupWorkspace();
    await seedDoc(layer, "Meeting notes");
    renderPanel(
      <ActivitiesPanel
        engine={createFakeEngine()}
        roomId={ROOM_A}
        workspaceOrigin={WORKSPACE_ORIGIN}
        {...host}
      />,
      layer,
    );
    await userEvent.click(await screen.findByRole("button", { name: /meeting notes/i }));
    expect(await screen.findByTitle("Meeting notes")).toBeInTheDocument();
  });

  it("shows no workspace section or item when the tier is off", async () => {
    const { layer, host } = setupWorkspace();
    await seedDoc(layer, "Hidden pad");
    // No workspaceOrigin ⇒ tier off ⇒ the whole surface hides, even with a document present.
    renderPanel(<ActivitiesPanel engine={createFakeEngine()} roomId={ROOM_A} {...host} />, layer);
    await waitFor(() => {
      expect(screen.queryByText("Workspace")).not.toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /hidden pad/i })).not.toBeInTheDocument();
  });
});
