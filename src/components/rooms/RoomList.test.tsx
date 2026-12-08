import { describe, it, expect, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { MatrixClient } from "matrix-js-sdk";
import { RETRO_DEFINITION, type CeremonyContext } from "@board-kit/ceremonies";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomDTO, RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { createFakeHomeserver } from "../../board/ceremonies/matrix-ceremony-harness";
import { CEREMONY_POWER_LEVEL_OVERRIDES } from "../../board/ceremonies/matrix-events";
import { createMatrixCeremonyStore } from "../../board/ceremonies/MatrixCeremonyStore";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { RoomList } from "./RoomList";

function room(over: Partial<RoomDTO> & Pick<RoomDTO, "id" | "name">): RoomDTO {
  return {
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    joinRule: "invite",
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    ...over,
  };
}

function renderList(items: RoomDTO[], onSelect?: (id: string) => void, filter?: string) {
  const qc = createQueryClient();
  const listRooms = vi.fn().mockResolvedValue(items);
  render(
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={{ listRooms } as unknown as MatrixDataLayer}>
        <RoomList {...(onSelect ? { onSelect } : {})} {...(filter ? { filter } : {})} />
      </DataLayerProvider>
    </QueryClientProvider>,
  );
}

describe("RoomList", () => {
  it("requests only non-DM rooms (DMs have their own section) and renders them", async () => {
    const qc = createQueryClient();
    const listRooms = vi.fn().mockResolvedValue([room({ id: "!r:agency.gov", name: "General" })]);
    render(
      <QueryClientProvider client={qc}>
        <DataLayerProvider dataLayer={{ listRooms } as unknown as MatrixDataLayer}>
          <RoomList />
        </DataLayerProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("General")).toBeInTheDocument();
    expect(listRooms).toHaveBeenCalledWith({ isDm: false });
  });

  it("renders an unread badge when there are unread messages", async () => {
    renderList([
      room({
        id: "!r:agency.gov",
        name: "Busy",
        unread: { total: 3, highlight: 0, notification: 3 },
      }),
    ]);
    expect(await screen.findByLabelText("3 unread")).toBeInTheDocument();
  });

  it("calls onSelect with the room id when a row is clicked", async () => {
    const onSelect = vi.fn();
    renderList([room({ id: "!r:agency.gov", name: "General" })], onSelect);
    await userEvent.click(await screen.findByRole("button", { name: /general/i }));
    expect(onSelect).toHaveBeenCalledWith("!r:agency.gov");
  });

  it("shows the empty state when there are no rooms", async () => {
    renderList([]);
    expect(await screen.findByText(/no rooms yet/i)).toBeInTheDocument();
  });

  it("narrows to rooms whose name matches the filter (case-insensitive)", async () => {
    renderList(
      [
        room({ id: "!g:agency.gov", name: "General" }),
        room({ id: "!r:agency.gov", name: "Random" }),
      ],
      undefined,
      "ran",
    );
    expect(await screen.findByText("Random")).toBeInTheDocument();
    expect(screen.queryByText("General")).toBeNull();
  });

  it("shows a no-match message when the filter excludes everything", async () => {
    renderList([room({ id: "!g:agency.gov", name: "General" })], undefined, "zzz");
    expect(await screen.findByText(/no rooms match/i)).toBeInTheDocument();
  });
});

describe("RoomList — the retro live indicator", () => {
  const SESSION = {
    userId: "@alice:agency.gov",
    displayName: "Alice",
    serverUrl: "https://chat.agency.gov",
    deviceId: "DEV1",
  };
  const ROOM = "!retro:agency.gov";
  const FAC = "@fac:agency.gov";
  const FACILITATOR: CeremonyContext = {
    author: FAC,
    capabilities: new Set(["view", "comment", "edit"]),
    canManage: true,
  };

  const roomDetail = (): RoomDetailDTO => ({
    id: ROOM,
    name: "Platform team",
    topic: "",
    isDm: false,
    isSpace: false,
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    joinRule: "invite",
    historyVisibility: "shared",
    spaceIds: [],
  });

  /** A layer whose homeserver runs a live retro — the real liveness path. */
  const liveWorld = async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({ rooms: [roomDetail()] });
    const server = createFakeHomeserver(ROOM);
    server.members = [SESSION.userId, FAC];
    server.powerLevels.users[FAC] = 50;
    Object.assign(server.powerLevels.events, CEREMONY_POWER_LEVEL_OVERRIDES);
    const store = createMatrixCeremonyStore({ client: server.clientFor(FAC) });
    const boardId = `${ROOM}|retro-r1`;
    await store.startSession(boardId, RETRO_DEFINITION, FACILITATOR);
    (layer as unknown as { ceremonyClient?: () => MatrixClient }).ceremonyClient = () =>
      server.clientFor(SESSION.userId);
    return { layer, store, boardId };
  };

  it("wears a live badge while a retro runs, and sheds it when it ends", async () => {
    const { layer, store, boardId } = await liveWorld();
    renderWithProviders(<RoomList />, { dataLayer: layer });

    // The signal escaping the hub to the room list (room-activities §2.5):
    // the row says a meeting is running before the room is even opened.
    expect(await screen.findByLabelText("Retro live")).toBeInTheDocument();

    // Another client ends it; the state change arrives as a structural
    // room update — the only signal the hook re-reads on.
    await store.endSession(boardId, FACILITATOR);
    act(() => {
      layer.emitForTest({ type: "room.updated", roomId: ROOM });
    });

    await waitFor(() => {
      expect(screen.queryByLabelText("Retro live")).toBeNull();
    });
  });

  it("shows no badge on a layer without ceremonies", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({ rooms: [roomDetail()] });
    renderWithProviders(<RoomList />, { dataLayer: layer });

    expect(await screen.findByText("Platform team")).toBeInTheDocument();
    // No ceremony client, no liveness — absent, not broken.
    expect(screen.queryByLabelText("Retro live")).toBeNull();
  });
});
