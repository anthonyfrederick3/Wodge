import { describe, it, expect, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDTO, RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { ManageSpaceRooms } from "./ManageSpaceRooms";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

/** A space with Alpha already a child and Beta not yet. */
async function setup(): Promise<{
  layer: InMemoryDataLayer;
  spaceId: string;
  alpha: RoomDTO;
  beta: RoomDTO;
}> {
  const layer = new InMemoryDataLayer({ session: SESSION });
  const space = await layer.createSpace({
    name: "Field Office",
    visibility: "private",
    invite: [],
  });
  const alpha = await layer.createRoom({ name: "Alpha", visibility: "private", invite: [] });
  const beta = await layer.createRoom({ name: "Beta", visibility: "private", invite: [] });
  await layer.addRoomToSpace(space.id, alpha.id, false);
  return { layer, spaceId: space.id, alpha, beta };
}

describe("ManageSpaceRooms", () => {
  it("checks rooms already in the space and leaves the rest unchecked", async () => {
    const { layer, spaceId } = await setup();
    renderWithProviders(<ManageSpaceRooms spaceId={spaceId} />, { dataLayer: layer });

    expect(await screen.findByRole("checkbox", { name: /alpha/i })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /beta/i })).not.toBeChecked();
  });

  it("adds a room when its box is checked", async () => {
    const user = userEvent.setup();
    const { layer, spaceId, beta } = await setup();
    const add = vi.spyOn(layer, "addRoomToSpace");
    renderWithProviders(<ManageSpaceRooms spaceId={spaceId} />, { dataLayer: layer });

    await user.click(await screen.findByRole("checkbox", { name: /beta/i }));

    await waitFor(() => {
      expect(add).toHaveBeenCalledWith(spaceId, beta.id, false);
    });
    await waitFor(() => {
      expect(screen.getByRole("checkbox", { name: /beta/i })).toBeChecked();
    });
  });

  it("removes a room when its box is unchecked", async () => {
    const user = userEvent.setup();
    const { layer, spaceId, alpha } = await setup();
    const remove = vi.spyOn(layer, "removeRoomFromSpace");
    renderWithProviders(<ManageSpaceRooms spaceId={spaceId} />, { dataLayer: layer });

    await user.click(await screen.findByRole("checkbox", { name: /alpha/i }));

    await waitFor(() => {
      expect(remove).toHaveBeenCalledWith(spaceId, alpha.id);
    });
  });

  it("toggles a child's suggested flag from its row", async () => {
    const user = userEvent.setup();
    const { layer, spaceId, alpha } = await setup();
    const add = vi.spyOn(layer, "addRoomToSpace");
    renderWithProviders(<ManageSpaceRooms spaceId={spaceId} />, { dataLayer: layer });

    // Scope to Alpha's row (the space also has its default channel, also a child).
    const row = (await screen.findByRole("checkbox", { name: /alpha/i })).closest("li");
    if (row === null) throw new Error("expected a row for Alpha");
    await user.click(within(row).getByRole("button", { name: "Suggest" }));

    await waitFor(() => {
      expect(add).toHaveBeenCalledWith(spaceId, alpha.id, true);
    });
    expect(within(row).getByRole("button", { name: "Suggested" })).toBeInTheDocument();
  });

  it("renders a room's avatar via the blob path, never a raw https media URL", async () => {
    // A room whose unauthenticated HTTPS media URL would 401 on an
    // authenticated-media server. It must NOT reach an <img src>; room media goes
    // through MediaAvatar (mxc → authenticated blob). Guards the recurring
    // "broken room/space image in manage mode" regression.
    const withPic: RoomDetailDTO = {
      id: "!pic:agency.gov",
      name: "HasPic",
      avatarUrl: "https://hs/_matrix/media/r0/broken",
      avatarMxc: "mxc://agency.gov/pic",
      memberCount: 1,
      unread: { total: 0, highlight: 0, notification: 0 },
      isDm: false,
      isSpace: false,
      encryption: { kind: "off" },
      powerLevel: 100,
      lastActivityTs: 1,
      joinRule: "invite",
      historyVisibility: "shared",
      spaceIds: [],
    };
    const layer = new InMemoryDataLayer({ session: SESSION, rooms: [withPic] });
    const space = await layer.createSpace({ name: "Field", visibility: "private", invite: [] });
    renderWithProviders(<ManageSpaceRooms spaceId={space.id} />, { dataLayer: layer });

    await screen.findByRole("checkbox", { name: /haspic/i });
    expect(document.querySelector('img[src="https://hs/_matrix/media/r0/broken"]')).toBeNull();
  });

  it("offers a suggest toggle only for rooms in the space", async () => {
    const { spaceId, layer } = await setup();
    renderWithProviders(<ManageSpaceRooms spaceId={spaceId} />, { dataLayer: layer });

    // Beta is not in the space → its row has no suggest control.
    const betaRow = (await screen.findByRole("checkbox", { name: /beta/i })).closest("li");
    if (betaRow === null) throw new Error("expected a row for Beta");
    expect(within(betaRow).queryByRole("button", { name: /suggest/i })).toBeNull();
  });
});
