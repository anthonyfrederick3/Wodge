import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { SpaceChildRefDTO } from "@chat/contracts/dtos/spaces";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { SpaceSubspacesList } from "./SpaceSubspacesList";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const SPACE = "!space:agency.gov";
const SUB = "!sub:agency.gov";

function setup(children: SpaceChildRefDTO[]): InMemoryDataLayer {
  const layer = new InMemoryDataLayer({ session: SESSION });
  layer.seed({
    spaces: [{ id: SPACE, name: "Space", childCount: children.length }],
    spaceChildren: { [SPACE]: children },
  });
  return layer;
}

describe("SpaceSubspacesList", () => {
  it("lists only sub-spaces and drills in on click", async () => {
    const layer = setup([
      { id: SUB, name: "Engineering", kind: "space", suggested: false },
      { id: "!room:agency.gov", name: "general", kind: "room", suggested: false },
    ]);
    const onOpen = vi.fn();
    renderWithProviders(<SpaceSubspacesList spaceId={SPACE} onOpen={onOpen} />, {
      dataLayer: layer,
    });

    const button = await screen.findByRole("button", { name: /Engineering/ });
    // Room children belong to the rooms list, not here.
    expect(screen.queryByText("general")).toBeNull();

    await userEvent.click(button);
    expect(onOpen).toHaveBeenCalledWith({ id: SUB, name: "Engineering" });
  });

  it("filters sub-spaces by name", async () => {
    const layer = setup([
      { id: SUB, name: "Engineering", kind: "space", suggested: false },
      { id: "!ops:agency.gov", name: "Operations", kind: "space", suggested: false },
    ]);
    renderWithProviders(<SpaceSubspacesList spaceId={SPACE} onOpen={vi.fn()} filter="eng" />, {
      dataLayer: layer,
    });

    expect(await screen.findByRole("button", { name: /Engineering/ })).toBeInTheDocument();
    expect(screen.queryByText("Operations")).toBeNull();
  });

  it("renders nothing when the space has no sub-spaces", async () => {
    const layer = setup([
      { id: "!room:agency.gov", name: "general", kind: "room", suggested: false },
    ]);
    const { container } = renderWithProviders(
      <SpaceSubspacesList spaceId={SPACE} onOpen={vi.fn()} />,
      {
        dataLayer: layer,
      },
    );

    // Let the space tree resolve, then confirm no "Spaces" section appeared.
    await waitFor(() => {
      expect(container.querySelector("section")).toBeNull();
    });
    expect(screen.queryByText("Spaces")).toBeNull();
  });
});
