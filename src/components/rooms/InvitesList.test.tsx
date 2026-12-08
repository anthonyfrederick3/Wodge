import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomInviteDTO } from "@chat/contracts/dtos/rooms";
import { DataLayerError } from "../../data/errors";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { InvitesList } from "./InvitesList";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const INVITE: RoomInviteDTO = {
  roomId: "!inv:agency.gov",
  name: "Project X",
  isDm: false,
  inviterId: "@admin:agency.gov",
};

function layerWith(invites: RoomInviteDTO[]): InMemoryDataLayer {
  return new InMemoryDataLayer({ session: SESSION, invites });
}

describe("InvitesList", () => {
  it("renders nothing when there are no pending invites", () => {
    renderWithProviders(<InvitesList />, { dataLayer: layerWith([]) });
    expect(screen.queryByRole("heading", { name: /invites/i })).toBeNull();
  });

  it("lists pending invites with the inviter and accept/decline actions", async () => {
    renderWithProviders(<InvitesList />, { dataLayer: layerWith([INVITE]) });

    expect(await screen.findByRole("heading", { name: /invites/i })).toBeInTheDocument();
    expect(screen.getByText("Project X")).toBeInTheDocument();
    expect(screen.getByText(/channel invite · from @admin:agency\.gov/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^accept$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^decline$/i })).toBeInTheDocument();
  });

  it("accepting an invite joins the room, navigates, and drops the invite", async () => {
    const user = userEvent.setup();
    const onAccepted = vi.fn();
    renderWithProviders(<InvitesList onAccepted={onAccepted} />, {
      dataLayer: layerWith([INVITE]),
    });

    await user.click(await screen.findByRole("button", { name: /^accept$/i }));

    await waitFor(() => {
      expect(onAccepted).toHaveBeenCalledWith(
        expect.objectContaining({ id: "!inv:agency.gov", isSpace: false }),
        false,
      );
    });
    // Promoted to a joined room → no longer pending → the row disappears.
    await waitFor(() => {
      expect(screen.queryByText("Project X")).toBeNull();
    });
  });

  it("declining an invite removes the invite row", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvitesList />, { dataLayer: layerWith([INVITE]) });

    await user.click(await screen.findByRole("button", { name: /^decline$/i }));

    await waitFor(() => {
      expect(screen.queryByText("Project X")).toBeNull();
    });
  });

  it("labels a space invite and accepts it as a space (not a room to open)", async () => {
    const user = userEvent.setup();
    const onAccepted = vi.fn();
    const spaceInvite: RoomInviteDTO = {
      roomId: "!space:agency.gov",
      name: "FirstSpace",
      isDm: false,
      isSpace: true,
      inviterId: "@admin:agency.gov",
    };
    renderWithProviders(<InvitesList onAccepted={onAccepted} />, {
      dataLayer: layerWith([spaceInvite]),
    });

    expect(await screen.findByText(/space invite/i)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /^accept$/i }));

    // Accepting hands back a Space (isSpace true) so the parent selects it in the
    // rail rather than opening a timeline-less RoomView.
    await waitFor(() => {
      expect(onAccepted).toHaveBeenCalledWith(
        expect.objectContaining({ id: "!space:agency.gov", name: "FirstSpace", isSpace: true }),
        true,
      );
    });
  });

  it("uses the invite name when accepting a space whose just-joined SDK room still looks unnamed", async () => {
    const user = userEvent.setup();
    const onAccepted = vi.fn();
    const spaceInvite: RoomInviteDTO = {
      roomId: "!space:agency.gov",
      name: "TestSpace",
      isDm: false,
      isSpace: true,
    };
    const layer = layerWith([spaceInvite]);
    vi.spyOn(layer, "joinRoom").mockResolvedValue({
      id: "!space:agency.gov",
      name: "!space:agency.gov",
      memberCount: 1,
      unread: { total: 0, highlight: 0, notification: 0 },
      isDm: false,
      isSpace: false,
      joinRule: "invite",
      encryption: { kind: "off" },
      powerLevel: 0,
      lastActivityTs: Date.now(),
    });
    renderWithProviders(<InvitesList onAccepted={onAccepted} />, { dataLayer: layer });

    await user.click(await screen.findByRole("button", { name: /^accept$/i }));

    await waitFor(() => {
      expect(onAccepted).toHaveBeenCalledWith(
        expect.objectContaining({ id: "!space:agency.gov", name: "TestSpace", isSpace: true }),
        true,
      );
    });
  });

  it("self-heals a dead invite: a failed accept (NotFound) auto-declines it", async () => {
    const user = userEvent.setup();
    const layer = layerWith([INVITE]);
    // Simulate the room being gone server-side: accept (joinRoom) 404s.
    vi.spyOn(layer, "joinRoom").mockRejectedValue(DataLayerError.of("NotFound", "No room found"));
    renderWithProviders(<InvitesList />, { dataLayer: layer });

    await user.click(await screen.findByRole("button", { name: /^accept$/i }));

    // The dead invite can never be accepted, so it's auto-declined and drops out.
    await waitFor(() => {
      expect(screen.queryByText("Project X")).toBeNull();
    });
  });
});
