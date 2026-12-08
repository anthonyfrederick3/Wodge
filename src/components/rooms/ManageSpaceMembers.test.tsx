import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DEFAULT_CONFIG } from "../../lib/config";
import { renderWithProviders } from "../../test-utils/render";
import { ManageSpaceMembers } from "./ManageSpaceMembers";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

/** A space where Alice (admin, creator) and an invited Bob are members. */
async function setup(): Promise<{ layer: InMemoryDataLayer; spaceId: string }> {
  const layer = new InMemoryDataLayer({ session: SESSION });
  const space = await layer.createSpace({
    name: "Field Office",
    visibility: "private",
    invite: [],
  });
  await layer.inviteUser(space.id, "@bob:agency.gov");
  return { layer, spaceId: space.id };
}

describe("ManageSpaceMembers", () => {
  it("lists members with a manage menu for outranked members but not self", async () => {
    const { layer, spaceId } = await setup();
    renderWithProviders(<ManageSpaceMembers spaceId={spaceId} />, { dataLayer: layer });

    expect(await screen.findByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("@bob:agency.gov")).toBeInTheDocument();
    // Alice (admin) outranks Bob → manage menu; she can't manage herself.
    expect(screen.getByRole("button", { name: /manage @bob/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /manage alice/i })).toBeNull();
  });

  it("keeps a configured service account off the People list", async () => {
    // A service can be a member of a space, but it is not a person — it belongs
    // in the room-info panel's Services section, not among the space's people.
    const { layer, spaceId } = await setup();
    await layer.inviteUser(spaceId, "@jam-sync:agency.gov");
    renderWithProviders(<ManageSpaceMembers spaceId={spaceId} />, {
      dataLayer: layer,
      config: { ...DEFAULT_CONFIG, boardServiceUserId: "@jam-sync:agency.gov" },
    });

    expect(await screen.findByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("@bob:agency.gov")).toBeInTheDocument();
    // The humans are here; the service is not.
    expect(screen.queryByText("@jam-sync:agency.gov")).toBeNull();
  });

  it("invites a user and clears the field", async () => {
    const user = userEvent.setup();
    const { layer, spaceId } = await setup();
    const inviteUser = vi.spyOn(layer, "inviteUser");
    renderWithProviders(<ManageSpaceMembers spaceId={spaceId} />, { dataLayer: layer });

    const input = await screen.findByLabelText("Invite by user id");
    await user.type(input, "@carol:agency.gov");
    await user.click(screen.getByRole("button", { name: "Invite" }));

    await waitFor(() => {
      expect(inviteUser).toHaveBeenCalledWith(spaceId, "@carol:agency.gov");
    });
    await waitFor(() => {
      expect(input).toHaveValue("");
    });
  });
});
