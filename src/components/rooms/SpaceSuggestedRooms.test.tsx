import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { SpaceSuggestedRooms } from "./SpaceSuggestedRooms";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const SPACE = "!space:agency.gov";
const JOINED = "!joined:agency.gov";
const BETA = "!beta:agency.gov";

function roomDetail(id: string, name: string): RoomDetailDTO {
  return {
    id,
    name,
    memberCount: 3,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    joinRule: "public",
    historyVisibility: "shared",
    spaceIds: [],
  };
}

/** A space with one joined child + one unjoined suggested child. */
function setup(): InMemoryDataLayer {
  const layer = new InMemoryDataLayer({ session: SESSION });
  layer.seed({
    spaces: [{ id: SPACE, name: "Space", childCount: 2 }],
    spaceChildren: {
      [SPACE]: [
        { id: JOINED, name: "Joined Room", kind: "room", suggested: false },
        { id: BETA, name: "Beta", kind: "room", suggested: true },
      ],
    },
    rooms: [roomDetail(JOINED, "Joined Room")], // only this one is joined
  });
  return layer;
}

describe("SpaceSuggestedRooms", () => {
  it("lists not-yet-joined rooms (Suggested badged), excluding joined ones", async () => {
    renderWithProviders(<SpaceSuggestedRooms spaceId={SPACE} onJoined={vi.fn()} />, {
      dataLayer: setup(),
    });

    expect(await screen.findByText("Beta")).toBeInTheDocument();
    expect(screen.getByText("Suggested")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Join" })).toBeInTheDocument();
    // The already-joined child belongs in the joined list, not here.
    expect(screen.queryByText("Joined Room")).toBeNull();
  });

  it("excludes a joined room even when the hierarchy joined flag is stale", async () => {
    const layer = setup();
    vi.spyOn(layer, "getSpaceRooms").mockResolvedValue([
      {
        id: JOINED,
        name: "Joined Room",
        memberCount: 3,
        suggested: true,
        joined: false,
        isSpace: false,
      },
    ]);
    const { container } = renderWithProviders(
      <SpaceSuggestedRooms spaceId={SPACE} onJoined={vi.fn()} />,
      { dataLayer: layer },
    );

    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
  });

  it("applies the filter to joinable rooms", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({
      spaces: [{ id: SPACE, name: "Space", childCount: 2 }],
      spaceChildren: {
        [SPACE]: [
          { id: "!alpha:agency.gov", name: "Alpha", kind: "room", suggested: false },
          { id: BETA, name: "Beta", kind: "room", suggested: true },
        ],
      },
      rooms: [], // neither joined → both are candidates
    });
    renderWithProviders(<SpaceSuggestedRooms spaceId={SPACE} onJoined={vi.fn()} filter="bet" />, {
      dataLayer: layer,
    });

    expect(await screen.findByText("Beta")).toBeInTheDocument();
    expect(screen.queryByText("Alpha")).toBeNull();
  });

  it("joins a room and notifies onJoined", async () => {
    const user = userEvent.setup();
    const layer = setup();
    const joinRoom = vi.spyOn(layer, "joinRoom");
    const onJoined = vi.fn();
    renderWithProviders(<SpaceSuggestedRooms spaceId={SPACE} onJoined={onJoined} />, {
      dataLayer: layer,
    });

    await user.click(await screen.findByRole("button", { name: "Join" }));

    await waitFor(() => {
      expect(joinRoom).toHaveBeenCalledWith(BETA);
    });
    await waitFor(() => {
      expect(onJoined).toHaveBeenCalledWith(BETA);
    });
  });

  it("renders nothing when every child is already joined", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({
      spaces: [{ id: SPACE, name: "Space", childCount: 1 }],
      spaceChildren: {
        [SPACE]: [{ id: JOINED, name: "Joined Room", kind: "room", suggested: false }],
      },
      rooms: [roomDetail(JOINED, "Joined Room")],
    });
    const { container } = renderWithProviders(
      <SpaceSuggestedRooms spaceId={SPACE} onJoined={vi.fn()} />,
      { dataLayer: layer },
    );

    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
  });
});
