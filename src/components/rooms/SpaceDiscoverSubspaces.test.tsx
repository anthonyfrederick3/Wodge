import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { SpaceRoomDTO } from "@chat/contracts/dtos/spaces";
import { QUERY_KEYS } from "../../lib/query";
import { renderWithProviders } from "../../test-utils/render";
import { SpaceDiscoverSubspaces } from "./SpaceDiscoverSubspaces";
import { at } from "../../test-utils/at";

function spaceRoom(over: Partial<SpaceRoomDTO> & Pick<SpaceRoomDTO, "id" | "name">): SpaceRoomDTO {
  return {
    memberCount: 1,
    suggested: false,
    joined: false,
    isSpace: false,
    ...over,
  };
}

function layerWith(over: Partial<MatrixDataLayer>): MatrixDataLayer {
  return { subscribe: () => () => undefined, ...over } as unknown as MatrixDataLayer;
}

describe("SpaceDiscoverSubspaces", () => {
  it("offers only unjoined sub-spaces and joins → drills in", async () => {
    const getSpaceRooms = vi
      .fn()
      .mockResolvedValue([
        spaceRoom({ id: "!eng:agency.gov", name: "Engineering", isSpace: true, memberCount: 5 }),
        spaceRoom({ id: "!room:agency.gov", name: "general", isSpace: false }),
        spaceRoom({ id: "!done:agency.gov", name: "Joined Sub", isSpace: true, joined: true }),
      ]);
    const joinRoom = vi.fn().mockResolvedValue({ id: "!eng:agency.gov" });
    const onJoined = vi.fn();
    renderWithProviders(
      <SpaceDiscoverSubspaces spaceId="!space:agency.gov" onJoined={onJoined} />,
      {
        dataLayer: layerWith({ getSpaceRooms, joinRoom }),
      },
    );

    const join = await screen.findByRole("button", { name: /join/i });
    // A room child and an already-joined sub-space are both excluded.
    expect(screen.getByText("Engineering")).toBeInTheDocument();
    expect(screen.queryByText("general")).toBeNull();
    expect(screen.queryByText("Joined Sub")).toBeNull();

    await userEvent.click(join);
    expect(joinRoom).toHaveBeenCalledWith("!eng:agency.gov");
    await waitFor(() => {
      expect(onJoined).toHaveBeenCalledWith({ id: "!eng:agency.gov", name: "Engineering" });
    });
  });

  it("invalidates the parent space tree on join (so it reclassifies as a sub-space)", async () => {
    const getSpaceRooms = vi
      .fn()
      .mockResolvedValue([
        spaceRoom({ id: "!eng:agency.gov", name: "Engineering", isSpace: true }),
      ]);
    const joinRoom = vi.fn().mockResolvedValue({ id: "!eng:agency.gov" });
    const { queryClient } = renderWithProviders(
      <SpaceDiscoverSubspaces spaceId="!space:agency.gov" onJoined={vi.fn()} />,
      { dataLayer: layerWith({ getSpaceRooms, joinRoom }) },
    );
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await userEvent.click(await screen.findByRole("button", { name: /join/i }));

    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: QUERY_KEYS.spaceTree("!space:agency.gov"),
      });
    });
  });

  it("sorts suggested sub-spaces first", async () => {
    const getSpaceRooms = vi
      .fn()
      .mockResolvedValue([
        spaceRoom({ id: "!a:agency.gov", name: "Alpha", isSpace: true }),
        spaceRoom({ id: "!z:agency.gov", name: "Zeta", isSpace: true, suggested: true }),
      ]);
    renderWithProviders(<SpaceDiscoverSubspaces spaceId="!space:agency.gov" onJoined={vi.fn()} />, {
      dataLayer: layerWith({ getSpaceRooms, joinRoom: vi.fn() }),
    });

    await screen.findByText("Zeta");
    const items = screen.getAllByRole("listitem");
    expect(at(items).textContent).toContain("Zeta"); // suggested first despite alphabetical order
  });

  it("renders nothing when there are no discoverable sub-spaces", async () => {
    const getSpaceRooms = vi
      .fn()
      .mockResolvedValue([
        spaceRoom({ id: "!done:agency.gov", name: "Joined", isSpace: true, joined: true }),
      ]);
    const { container } = renderWithProviders(
      <SpaceDiscoverSubspaces spaceId="!space:agency.gov" onJoined={vi.fn()} />,
      { dataLayer: layerWith({ getSpaceRooms, joinRoom: vi.fn() }) },
    );

    await waitFor(() => {
      expect(container.querySelector("section")).toBeNull();
    });
  });
});
