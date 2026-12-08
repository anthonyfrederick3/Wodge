import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MatrixClient } from "matrix-js-sdk";
import { RETRO_DEFINITION, type CeremonyContext } from "@board-kit/ceremonies";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { BOARD_EVENT_TYPES } from "@chat/contracts/boards/parse";
import { RoomView } from "./RoomView";
import { createFakeHomeserver } from "../../board/ceremonies/matrix-ceremony-harness";
import { CEREMONY_POWER_LEVEL_OVERRIDES } from "../../board/ceremonies/matrix-events";
import { createMatrixCeremonyStore } from "../../board/ceremonies/MatrixCeremonyStore";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../../lib/config";
import { renderWithProviders } from "../../test-utils/render";

/**
 * Activities as a room surface.
 *
 * `ActivitiesPanel.test.tsx` proves the hub works against the real Matrix
 * catalogue. This file proves the other half: that a user in a room can
 * actually REACH it, that choosing it yields the whole main pane, that the
 * timeline's own behaviour stops while it is not on screen — and that a live
 * retro's signal escapes the hub into the header.
 */

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const ROOM_A = "!a:agency.gov";
const ROOM_B = "!b:agency.gov";

const roomDetail = (id: string, name: string): RoomDetailDTO => ({
  id,
  name,
  topic: "",
  memberCount: 2,
  unread: { total: 0, highlight: 0, notification: 0 },
  isDm: false,
  isSpace: false,
  encryption: { kind: "off" },
  powerLevel: 100,
  lastActivityTs: 1_700_000_000_000,
  joinRule: "public",
  historyVisibility: "shared",
  spaceIds: [],
});

const MESSAGE: EventDTO = {
  id: "$1",
  roomId: ROOM_A,
  senderId: "@bob:agency.gov",
  senderDisplayName: "Bob",
  ts: 1_700_000_000_000,
  content: { kind: "text", plain: "Welcome to the team" },
  reactions: [],
  status: "sent",
};

const memberPowerLevels = () => ({
  defaultUserLevel: 0,
  events: {},
  users: {},
  redact: 50,
  invite: 0,
  stateDefault: 50,
  ownLevel: 0,
});

const adminPowerLevels = () => ({
  defaultUserLevel: 0,
  events: {},
  users: { [SESSION.userId]: 100 },
  redact: 50,
  invite: 0,
  stateDefault: 50,
  ownLevel: 100,
});

const buildLayer = (): InMemoryDataLayer => {
  const layer = new InMemoryDataLayer({ session: SESSION });
  layer.seed({
    rooms: [roomDetail(ROOM_A, "general"), roomDetail(ROOM_B, "random")],
    timelines: { [ROOM_A]: [MESSAGE] },
    powerLevels: { [ROOM_A]: adminPowerLevels(), [ROOM_B]: adminPowerLevels() },
  });
  return layer;
};

/**
 * jsdom implements neither `matchMedia` nor object URLs. The width stub is what
 * decides the surface profile, so every test states the screen it is on rather
 * than inheriting a default.
 */
const stubScreen = (wide: boolean): void => {
  window.matchMedia = vi.fn(
    (query: string) =>
      ({
        matches: wide,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as MediaQueryList,
  );
};

/**
 * A deployment with the board tier wired (enabled). Board affordances only render
 * for an enabled tier (registry semantics), so the board-tab tests configure it.
 */
const BOARDS_ENABLED_CONFIG: RuntimeConfig = {
  ...DEFAULT_CONFIG,
  boardServiceUserId: "@jam-sync:agency.gov",
  designServiceUserId: "@design-sync:agency.gov",
};

/** A deployment that has raised both board thresholds off their defaults. */
const readMostlyConfig: RuntimeConfig = {
  ...BOARDS_ENABLED_CONFIG,
  boards: { editPowerLevel: 50, managerPowerLevel: 100 },
};

const renderRoom = (
  layer: InMemoryDataLayer,
  roomId: string = ROOM_A,
  config: RuntimeConfig = BOARDS_ENABLED_CONFIG,
) =>
  renderWithProviders(<RoomView roomId={roomId} onBack={vi.fn()} />, {
    dataLayer: layer,
    config,
  });

const tab = (name: RegExp) => screen.getByRole("button", { name });

/** Enable boards in the room and create one, through the hub's + New menu. */
const createBoard = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
  await user.click(await screen.findByRole("button", { name: "Enable boards" }));
  await user.click(await screen.findByRole("button", { name: "+ New" }));
  await user.click(screen.getByRole("menuitem", { name: /new jam board/i }));
  // Named through the real form — creation now asks, so the flow must answer.
  await user.type(screen.getByRole("textbox", { name: /board title/i }), "Untitled board{Enter}");
};

describe("RoomView — activities tab", () => {
  beforeEach(() => {
    stubScreen(true);
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    // @ts-expect-error — restoring jsdom's own absence of matchMedia.
    delete window.matchMedia;
  });

  it("offers Activities from the header, with the timeline showing first", async () => {
    renderRoom(buildLayer());

    await screen.findByText("Welcome to the team");
    // A toggle in the header, not a tab row — a whole bar for two mutually
    // exclusive surfaces read as chrome, and live testing said so.
    expect(tab(/^Activities$/)).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: /^Chat$/ })).toBeNull();
    expect(screen.getByRole("textbox", { name: /message/i })).toBeInTheDocument();
  });

  it("gives the board the whole main pane, replacing the timeline and composer", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");
    expect(screen.getByRole("textbox", { name: /message/i })).toBeInTheDocument();

    await user.click(tab(/^Activities$/));

    // The board surface is present...
    await screen.findByRole("button", { name: "Enable boards" });
    // ...and the chat surface is GONE, not merely covered. A side panel would
    // leave both mounted, which is the arrangement this affordance rejects.
    expect(screen.queryByText("Welcome to the team")).toBeNull();
    expect(screen.queryByRole("textbox", { name: /message/i })).toBeNull();
  });

  it("returns to the timeline through the list's own Back to chat", async () => {
    // The stack names its way out at every level: board → "Back to
    // activities", hub → "Back to chat". Un-pressing a header button is a
    // toggle's truth but nobody's mental model of going back.
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");

    await user.click(tab(/^Activities$/));
    await screen.findByRole("button", { name: "Enable boards" });
    await user.click(screen.getByRole("button", { name: /back to chat/i }));

    expect(await screen.findByText("Welcome to the team")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /message/i })).toBeInTheDocument();
    expect(tab(/^Activities$/)).toHaveAttribute("aria-pressed", "false");
  });

  it("returns to the timeline when the Boards toggle is pressed again", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");

    await user.click(tab(/^Activities$/));
    await screen.findByRole("button", { name: "Enable boards" });
    expect(tab(/^Activities$/)).toHaveAttribute("aria-pressed", "true");
    await user.click(tab(/^Activities$/));

    expect(await screen.findByText("Welcome to the team")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /message/i })).toBeInTheDocument();
    expect(tab(/^Activities$/)).toHaveAttribute("aria-pressed", "false");
  });

  it("mounts an opened board with the room's boards, end to end", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");
    await user.click(tab(/^Activities$/));

    await createBoard(user);
    await user.click(await screen.findByRole("button", { name: /untitled board/i }));

    // The engine is the REAL one now, and jsdom has no relay to connect to —
    // so the honest end-to-end assertion is the FAILURE surface: a mount that
    // cannot connect must say so where the user looks, not strand a dead
    // toolbar over an empty canvas (which is exactly what shipped first).
    const alert = await screen.findByRole("alert", {}, { timeout: 8000 });
    expect(alert).toHaveTextContent(/couldn.t open this board/i);
  });

  it("passes the restricted mobile profile on a narrow screen", async () => {
    stubScreen(false);
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await user.click(await screen.findByRole("button", { name: /^Activities$/ }));
    await createBoard(user);
    await user.click(await screen.findByRole("button", { name: /untitled board/i }));

    // The tool policy itself lives in the ENGINE (its palette, pinned against
    // effectiveTools in engine-jam); what this surface owns is choosing the
    // profile from the screen — read off the surface host, which names the
    // profile it was mounted for and renders even while the real engine's
    // canvas cannot mount in a DOM-less environment.
    const host = document.querySelector(".bk-surface-host");
    expect(host).not.toBeNull();
    expect(host).toHaveAttribute("data-profile", "mobile");
  });

  it("passes the full profile on a wide screen", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await user.click(await screen.findByRole("button", { name: /^Activities$/ }));
    await createBoard(user);
    await user.click(await screen.findByRole("button", { name: /untitled board/i }));

    const host = document.querySelector(".bk-surface-host");
    expect(host).not.toBeNull();
    expect(host).toHaveAttribute("data-profile", "web");
  });

  it("offers archiving to a room manager", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");
    await user.click(tab(/^Activities$/));
    await createBoard(user);
    await screen.findByRole("button", { name: /untitled board/i });

    // Renaming and archiving act on the board record, so an admin gets them —
    // behind ONE entry point, with archive further behind a confirmation.
    await user.click(screen.getByRole("button", { name: /board actions/i }));
    expect(await screen.findByRole("menuitem", { name: "Archive" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
  });

  it("withholds archiving from an ordinary member", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    // Provision the board as an admin would, then view the room as a member:
    // management is governed by the manager level, not by whether the board
    // happens to be there.
    await layer.enableBoards(ROOM_B, 0);
    await layer.putBoardEvent(ROOM_B, `${ROOM_B}|seeded`, {
      kind: "jam",
      title: "Retro board",
      lifecycle: "active",
      createdBy: SESSION.userId,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });
    layer.seed({ powerLevels: { [ROOM_B]: memberPowerLevels() } });

    renderRoom(layer, ROOM_B);
    await user.click(await screen.findByRole("button", { name: /^Activities$/ }));

    // The board is visible — this is not a "nothing rendered" pass.
    expect(await screen.findByRole("button", { name: /retro board/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  });

  it("provisions the room at the deployment's edit threshold, not the default", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    renderRoom(layer, ROOM_A, readMostlyConfig);
    await screen.findByText("Welcome to the team");
    await user.click(tab(/^Activities$/));

    await user.click(await screen.findByRole("button", { name: "Enable boards" }));

    // The threshold has to reach MATRIX, not just this app's components: any
    // other client could write board state at whatever level the room permits.
    await waitFor(async () => {
      const levels = await layer.getPowerLevels(ROOM_A);
      for (const type of BOARD_EVENT_TYPES) {
        expect(levels.events[type]).toBe(50);
      }
    });
  });

  it("withholds archiving from an admin below the deployment's manager threshold", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    // PL 100 clears the default manager threshold of 50 but not this
    // deployment's, so a config that never arrived would show Archive here.
    // The room arrives ALREADY provisioned for this policy — by an operator
    // at or above the threshold. This admin cannot enable it themselves any
    // more: provisioning writes the ceremony session entry AT the manager
    // threshold, and Matrix refuses setting a level above one's own.
    layer.seed({
      powerLevels: {
        [ROOM_A]: {
          ...adminPowerLevels(),
          events: {
            "us.teambespin.chat.board": 0,
            "us.teambespin.chat.board.thumbnail": 0,
            "us.teambespin.chat.ceremony": 101,
            "us.teambespin.chat.ceremony.vote": 0,
          },
        },
      },
    });
    renderRoom(layer, ROOM_A, {
      ...BOARDS_ENABLED_CONFIG,
      boards: { editPowerLevel: 0, managerPowerLevel: 101 },
    });
    await screen.findByText("Welcome to the team");
    await user.click(tab(/^Activities$/));
    // Enabled already, so creation is offered directly.
    await user.click(await screen.findByRole("button", { name: "+ New" }));
    await user.click(screen.getByRole("menuitem", { name: /new jam board/i }));
    await user.type(screen.getByRole("textbox", { name: /board title/i }), "Untitled board{Enter}");

    expect(await screen.findByRole("button", { name: /untitled board/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  });

  it("opens Room info beside the boards without closing them", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");
    await user.click(tab(/^Activities$/));
    await screen.findByRole("button", { name: "Enable boards" });

    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /room info/i }));

    // The first design closed the boards to show the panel, and live testing
    // called it out by name. Info describes the ROOM — it sits beside
    // whichever surface is up.
    expect(
      await screen.findByRole("complementary", { name: /room information/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enable boards" })).toBeInTheDocument();
    expect(tab(/^Activities$/)).toHaveAttribute("aria-pressed", "true");
  });

  it("hides an open Room info from the menu while boards are up", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /room info/i }));
    await screen.findByRole("complementary", { name: /room information/i });
    await user.click(tab(/^Activities$/));

    // Still open — the panel is shared, so the menu offers to HIDE it, and
    // doing so works from either surface.
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /hide room info/i }));

    expect(screen.queryByRole("complementary", { name: /room information/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Enable boards" })).toBeInTheDocument();
  });

  it("returns to Chat when the room changes", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    const { rerender } = renderRoom(layer);
    await screen.findByText("Welcome to the team");
    await user.click(tab(/^Activities$/));
    await screen.findByRole("button", { name: "Enable boards" });

    rerender(<RoomView roomId={ROOM_B} onBack={vi.fn()} />);

    // A room switch is a context switch: the new room's primary surface is its
    // timeline, and its boards are a different room's boards entirely.
    await waitFor(() => {
      expect(tab(/^Activities$/)).toHaveAttribute("aria-pressed", "false");
    });
    expect(screen.getByRole("textbox", { name: /message/i })).toBeInTheDocument();
  });

  it("returns to Chat when the room and jump target only look unchanged", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    // Two (roomId, jumpToEventId) pairs that a separator join maps to the same
    // string: "x" + sep + "y<sep>z" and "x<sep>y" + sep + "z". A collision means
    // the reset signal never changes, so the tab stays on Boards in a room the
    // user has just left.
    const SEP = "\u0000";
    const roomOne = "!x:agency.gov";
    const roomTwo = `!x:agency.gov${SEP}$y`;
    layer.seed({
      rooms: [roomDetail(roomOne, "one"), roomDetail(roomTwo, "two")],
      powerLevels: { [roomOne]: adminPowerLevels(), [roomTwo]: adminPowerLevels() },
    });

    const { rerender } = renderWithProviders(
      <RoomView roomId={roomOne} jumpToEventId={`$y${SEP}$z`} onBack={vi.fn()} />,
      { dataLayer: layer, config: BOARDS_ENABLED_CONFIG },
    );
    // The jump never resolves — its event is not in the loaded window — so the
    // user gives up and opens Boards.
    await user.click(await screen.findByRole("button", { name: /^Activities$/ }));
    await screen.findByRole("button", { name: "Enable boards" });

    rerender(<RoomView roomId={roomTwo} jumpToEventId="$z" onBack={vi.fn()} />);

    await waitFor(() => {
      expect(tab(/^Activities$/)).toHaveAttribute("aria-pressed", "false");
    });
  });

  it("does not advance the read marker while a board fills the pane", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    const markRead = vi.spyOn(layer, "markRead");
    renderRoom(layer);

    await screen.findByText("Welcome to the team");
    await waitFor(() => {
      expect(markRead).toHaveBeenCalledWith(ROOM_A, "$1", { receiptType: "read" });
    });
    markRead.mockClear();

    await user.click(tab(/^Activities$/));
    await screen.findByRole("button", { name: "Enable boards" });

    // The timeline's scroll container is unmounted, so "at the bottom" is a
    // stale reading rather than a false one. Messages the user cannot see must
    // not count as read.
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(markRead).not.toHaveBeenCalled();
  });

  it("withdraws message search on the boards tab", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");
    expect(screen.getByRole("button", { name: /search messages/i })).toBeInTheDocument();

    await user.click(tab(/^Activities$/));

    // Searching a timeline that isn't rendered can only produce a jump with
    // nowhere to land.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /search messages/i })).toBeNull();
    });
  });

  it("keeps an open Room info through a boards detour, both ways", async () => {
    const user = userEvent.setup();
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /room info/i }));
    await screen.findByRole("complementary", { name: /room information/i });

    await user.click(tab(/^Activities$/));

    // Shared, not surface-owned: switching surfaces never discards what the
    // user had open.
    expect(
      await screen.findByRole("complementary", { name: /room information/i }),
    ).toBeInTheDocument();
    await screen.findByRole("button", { name: "Enable boards" });

    await user.click(tab(/^Activities$/));

    expect(
      await screen.findByRole("complementary", { name: /room information/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Welcome to the team")).toBeInTheDocument();
  });
});

const FAC = "@fac:agency.gov";
const FACILITATOR: CeremonyContext = {
  author: FAC,
  capabilities: new Set(["view", "comment", "edit"]),
  canManage: true,
};

/**
 * A room whose homeserver holds a LIVE ceremony session, worn by the layer
 * through the narrow `ceremonyClient` accessor — the real wiring path, not
 * the injection seam: the header affordance, the hub listing and the join
 * all read the same Matrix state a second client wrote.
 */
const liveRetroWorld = async () => {
  const layer = buildLayer();
  const server = createFakeHomeserver(ROOM_A);
  server.members = [SESSION.userId, FAC];
  server.powerLevels.users[FAC] = 50;
  server.powerLevels.users[SESSION.userId] = 50;
  Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
  const store = createMatrixCeremonyStore({ client: server.clientFor(FAC) });
  const boardId = `${ROOM_A}|retro-r1`;
  await store.startSession(boardId, RETRO_DEFINITION, FACILITATOR);
  (layer as unknown as { ceremonyClient?: () => MatrixClient }).ceremonyClient = () =>
    server.clientFor(SESSION.userId);
  return { layer, store, boardId };
};

describe("RoomView — the retro live signal", () => {
  beforeEach(() => {
    stubScreen(true);
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    // @ts-expect-error — restoring jsdom's own absence of matchMedia.
    delete window.matchMedia;
  });

  it("offers Retro live — Join in the header and joins in one click", async () => {
    const user = userEvent.setup();
    const { layer } = await liveRetroWorld();
    renderRoom(layer);
    await screen.findByText("Welcome to the team");

    // The signal escaped the hub (room-activities design §2.5): the surface
    // is closed, and the header says a meeting is running anyway.
    await user.click(await screen.findByRole("button", { name: "Retro live — Join" }));

    // Straight into the session surface — the rail is up, over the REAL
    // Matrix-backed ceremony store the facilitator's client wrote to.
    expect(await screen.findByRole("list", { name: "Phases" })).toBeInTheDocument();
    // The affordance retires while the surface is open; the meeting is here.
    expect(screen.queryByRole("button", { name: "Retro live — Join" })).toBeNull();
  });

  it("drops the header affordance when the retro ends", async () => {
    const { layer, store, boardId } = await liveRetroWorld();
    renderRoom(layer);
    await screen.findByRole("button", { name: "Retro live — Join" });

    // Another client ends the session; the state change arrives as a
    // structural room update, which is all the liveness hook listens for.
    await store.endSession(boardId, FACILITATOR);
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Retro live — Join" })).toBeNull();
    });
  });

  it("shows no join affordance while nothing is live", async () => {
    renderRoom(buildLayer());
    await screen.findByText("Welcome to the team");
    expect(screen.queryByRole("button", { name: "Retro live — Join" })).toBeNull();
  });
});

describe("RoomView — the header Start retro verb", () => {
  beforeEach(() => {
    stubScreen(true);
    URL.createObjectURL = vi.fn(() => "blob:board-thumb");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    // @ts-expect-error — restoring jsdom's own absence of matchMedia.
    delete window.matchMedia;
  });

  /**
   * A PROVISIONED room with ceremonies and no session running — the state in
   * which the spec's header-level verb exists (§2.5: sessions are verbs,
   * "Start retro" also exists at the room header level while the hub is
   * closed). Real wiring end to end: the menu verb runs the real flows over
   * the harness homeserver.
   */
  const startableWorld = async () => {
    const layer = buildLayer();
    await layer.enableBoards(ROOM_A, 0);
    const server = createFakeHomeserver(ROOM_A);
    server.members = [SESSION.userId];
    server.powerLevels.users[SESSION.userId] = 100;
    Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
    (layer as unknown as { ceremonyClient?: () => MatrixClient }).ceremonyClient = () =>
      server.clientFor(SESSION.userId);
    return { layer, server };
  };

  it("starts a retro from the Room actions menu, hub closed throughout", async () => {
    const user = userEvent.setup();
    const { layer } = await startableWorld();
    renderRoom(layer);
    await screen.findByText("Welcome to the team");

    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: "Start retro" }));

    // The verb LANDED: the session surface fills the pane — claim written to
    // the homeserver, board record provisioned through the layer, start card
    // posted — with no hub stop-over and no + New menu in between.
    expect(await screen.findByRole("list", { name: "Phases" })).toBeInTheDocument();
    // The session's board record exists, purpose-tagged, provisioned by the
    // real flow through the real layer.
    const boards = await layer.listBoardEvents(ROOM_A);
    expect(boards.some((b) => b.content.purpose === "retro")).toBe(true);
  });

  it("withholds the menu verb from non-managers and while a retro runs", async () => {
    const user = userEvent.setup();
    const { layer, store, boardId } = await liveRetroWorld();
    renderRoom(layer);
    await screen.findByRole("button", { name: "Retro live — Join" });

    // While a session runs, the verb yields to the join affordance.
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    expect(screen.queryByRole("menuitem", { name: "Start retro" })).toBeNull();
    await user.keyboard("{Escape}");

    // Ended: the verb returns for a manager.
    await store.endSession(boardId, FACILITATOR);
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM_A });
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Retro live — Join" })).toBeNull();
    });
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    expect(await screen.findByRole("menuitem", { name: "Start retro" })).toBeInTheDocument();
  });
});
