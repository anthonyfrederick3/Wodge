import { fireEvent, screen } from "@testing-library/react";
import { createFakeEngine, createMemoryCommentStore } from "@board-kit/boards";
import type { SnapshotPipeline } from "@board-kit/boards";
import type { BoardCatalog, BoardSummary, CapabilitySet } from "@board-kit/contracts";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import { renderWithProviders } from "../test-utils/render";
import { OpenBoard, type OpenBoardProps } from "./OpenBoard";

/**
 * An opened board is a CANVAS, nothing more. The retro machinery that used to
 * hang off this header moved to the Activities hub (room-activities design
 * §2.5) — a retro is a session of the ROOM, not a mode of whichever board is
 * open — and this file pins the absence: no control, no panel, no narrowing.
 *
 * `ActivitiesPanel.test.tsx` owns the capability lifecycle (grants,
 * demotions, races) and the whole retro surface.
 */

const SESSION = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const ROOM = "!r:agency.gov";

const BOARD: BoardSummary = {
  boardId: `${ROOM}|b1`,
  scopeId: ROOM,
  kind: "jam",
  lifecycle: "active",
  title: "Sketch board",
  createdBy: SESSION.userId,
  createdAt: 0,
  updatedAt: 0,
};

const ALL_CAPS: CapabilitySet = new Set(["view", "comment", "edit"]);

const roomDetail = (): RoomDetailDTO => ({
  id: ROOM,
  name: "Room",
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

const makeLayer = (): InMemoryDataLayer => {
  const layer = new InMemoryDataLayer({ session: SESSION });
  layer.seed({ rooms: [roomDetail()] });
  return layer;
};

/** `OpenBoard` reads only `capabilitiesForBoard` off the catalogue. */
const catalog = (): BoardCatalog =>
  ({
    capabilitiesForBoard: () => Promise.resolve(ALL_CAPS),
  }) as unknown as BoardCatalog;

const pipeline = (): SnapshotPipeline =>
  ({ captureThumbnail: () => Promise.resolve() }) as unknown as SnapshotPipeline;

const baseProps = (layer: InMemoryDataLayer): OpenBoardProps => ({
  board: BOARD,
  roomId: ROOM,
  catalog: catalog(),
  layer,
  pipeline: pipeline(),
  engine: createFakeEngine(),
  comments: createMemoryCommentStore(),
  profile: "web",
  onClose: () => undefined,
});

describe("OpenBoard — no retro affordance", () => {
  it("offers no retro control and mounts no ceremony surface", async () => {
    const layer = makeLayer();
    renderWithProviders(<OpenBoard {...baseProps(layer)} />, { dataLayer: layer });

    await screen.findByTestId("fake-engine-surface");
    // A design or jam board has NO retro entry — the hub is the only way in.
    expect(screen.queryByRole("button", { name: /retro/i })).toBeNull();
    expect(screen.queryByRole("region", { name: "Retrospective" })).toBeNull();
    expect(document.querySelector(".bk-ceremony")).toBeNull();
  });

  it("names its way back to the hub it came from", async () => {
    const layer = makeLayer();
    renderWithProviders(<OpenBoard {...baseProps(layer)} />, { dataLayer: layer });

    // The surface below an open board is Activities now, and the control
    // says so — un-renamed copy would send users hunting for a "boards" view
    // that no longer exists.
    expect(await screen.findByRole("button", { name: /back to activities/i })).toBeInTheDocument();
  });
});

/**
 * The Penpot editor sizes itself to the viewport, so a design board takes the
 * whole window; jam boards, which own their sizing, stay in the pane. The kind
 * decides — not the engine — so this pins the branch and the Esc affordance the
 * takeover borrows.
 */
describe("OpenBoard — full-window for design boards", () => {
  const designProps = (layer: InMemoryDataLayer): OpenBoardProps => ({
    ...baseProps(layer),
    board: { ...BOARD, kind: "design" },
  });

  it("keeps a jam board in the pane, not a window overlay", async () => {
    const layer = makeLayer();
    renderWithProviders(<OpenBoard {...baseProps(layer)} />, { dataLayer: layer });
    await screen.findByTestId("fake-engine-surface");
    expect(screen.getByRole("region", { name: "Board" }).className).not.toMatch(/fixed/);
  });

  it("takes the whole window for a design board, so the editor's 100vw matches it", async () => {
    const layer = makeLayer();
    renderWithProviders(<OpenBoard {...designProps(layer)} />, { dataLayer: layer });
    await screen.findByTestId("fake-engine-surface");
    expect(screen.getByRole("region", { name: "Board" }).className).toMatch(/fixed inset-0/);
  });

  it("closes a full-window design board on Escape", async () => {
    const layer = makeLayer();
    const onClose = vi.fn();
    renderWithProviders(<OpenBoard {...designProps(layer)} onClose={onClose} />, {
      dataLayer: layer,
    });
    await screen.findByTestId("fake-engine-surface");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not hijack Escape for an in-pane jam board", async () => {
    const layer = makeLayer();
    const onClose = vi.fn();
    renderWithProviders(<OpenBoard {...baseProps(layer)} onClose={onClose} />, {
      dataLayer: layer,
    });
    await screen.findByTestId("fake-engine-surface");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});
