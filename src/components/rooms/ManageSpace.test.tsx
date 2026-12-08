import { describe, it, expect } from "vitest";
import { screen } from "@testing-library/react";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { ManageSpace } from "./ManageSpace";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

async function setup(): Promise<{ layer: InMemoryDataLayer; spaceId: string }> {
  const layer = new InMemoryDataLayer({ session: SESSION });
  const space = await layer.createSpace({
    name: "Field Office",
    visibility: "private",
    invite: [],
  });
  return { layer, spaceId: space.id };
}

describe("ManageSpace", () => {
  it("shows Info, Rooms, and People in one screen (no tabs)", async () => {
    const { layer, spaceId } = await setup();
    renderWithProviders(<ManageSpace spaceId={spaceId} />, { dataLayer: layer });

    // Info: the name field, seeded from the space.
    expect(await screen.findByLabelText("Space name")).toHaveValue("Field Office");
    // Rooms + People sections are present simultaneously.
    expect(screen.getByRole("heading", { name: "Rooms" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "People" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: /filter rooms/i })).toBeInTheDocument();
    expect(screen.getByLabelText("Invite by user id")).toBeInTheDocument();
  });

  it("lists the space creator under People", async () => {
    const { layer, spaceId } = await setup();
    renderWithProviders(<ManageSpace spaceId={spaceId} />, { dataLayer: layer });

    // createSpace seeds the creator as the first member.
    expect(await screen.findByText("Alice")).toBeInTheDocument();
  });
});
