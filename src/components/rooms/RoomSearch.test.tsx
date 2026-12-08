import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { PublicRoomDTO, RoomDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { RoomSearch } from "./RoomSearch";

const RANDOM: PublicRoomDTO = {
  id: "!random:agency.gov",
  name: "Random",
  topic: "off-topic chatter",
  alias: "#random:agency.gov",
  memberCount: 9,
};

function joinedDto(id: string): RoomDTO {
  return {
    id,
    name: "Random",
    memberCount: 9,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    joinRule: "invite",
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
  };
}

function renderSearch(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  const onJoined = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>
        <RoomSearch onJoined={onJoined} />
      </DataLayerProvider>
    </QueryClientProvider>,
  );
  return { onJoined };
}

describe("RoomSearch", () => {
  it("searches on submit and lists matching rooms", async () => {
    const searchPublicRooms = vi.fn().mockResolvedValue({ items: [RANDOM] });
    renderSearch({ searchPublicRooms });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public channels/i }),
      "random",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("Random")).toBeInTheDocument();
    expect(screen.getByText("off-topic chatter")).toBeInTheDocument();
    expect(screen.queryByText("#random:agency.gov")).not.toBeInTheDocument();
    expect(searchPublicRooms).toHaveBeenCalledWith("random", null, 30);
  });

  it("refetches when submitting the same search term again", async () => {
    const searchPublicRooms = vi
      .fn()
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ items: [RANDOM] });
    renderSearch({ searchPublicRooms });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public channels/i }),
      "random",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/no channels found for/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() => {
      expect(searchPublicRooms).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByText("Random")).toBeInTheDocument();
  });

  it("joins a result by its room id (not the alias) and navigates", async () => {
    const searchPublicRooms = vi.fn().mockResolvedValue({ items: [RANDOM] });
    const joinRoom = vi.fn().mockResolvedValue(joinedDto("!random:agency.gov"));
    const { onJoined } = renderSearch({ searchPublicRooms, joinRoom });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public channels/i }),
      "random",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await userEvent.click(await screen.findByRole("button", { name: "Join" }));
    await waitFor(() => {
      expect(onJoined).toHaveBeenCalledWith("!random:agency.gov");
    });
    // The room id is the reliable join target even when the result has an alias.
    expect(joinRoom).toHaveBeenCalledWith("!random:agency.gov");
  });

  it("shows an empty state when nothing matches", async () => {
    const searchPublicRooms = vi.fn().mockResolvedValue({ items: [] });
    renderSearch({ searchPublicRooms });
    await userEvent.type(screen.getByRole("textbox", { name: /search public channels/i }), "zzz");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/no channels found for/i)).toBeInTheDocument();
  });

  it("does not offer direct join for a bare display name", async () => {
    const searchPublicRooms = vi.fn().mockResolvedValue({ items: [] });
    renderSearch({ searchPublicRooms });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public channels/i }),
      "TestPublicRoom",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByText(/no channels found for/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join .* directly/i })).not.toBeInTheDocument();
    expect(screen.getByText(/enter a Matrix room id or alias/i)).toBeInTheDocument();
  });

  it("offers direct-join from the empty state and joins the typed id/alias", async () => {
    const searchPublicRooms = vi.fn().mockResolvedValue({ items: [] });
    const joinRoom = vi.fn().mockResolvedValue(joinedDto("!unlisted:agency.gov"));
    const { onJoined } = renderSearch({ searchPublicRooms, joinRoom });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public channels/i }),
      "#unlisted:agency.gov",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await userEvent.click(await screen.findByRole("button", { name: /join .* directly/i }));
    await waitFor(() => {
      expect(onJoined).toHaveBeenCalledWith("!unlisted:agency.gov");
    });
    expect(joinRoom).toHaveBeenCalledWith("#unlisted:agency.gov");
  });

  it("shows a friendly error inline when direct-join fails", async () => {
    const searchPublicRooms = vi.fn().mockResolvedValue({ items: [] });
    const joinRoom = vi.fn().mockRejectedValue(new Error('No room found for "#nope:agency.gov"'));
    renderSearch({ searchPublicRooms, joinRoom });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public channels/i }),
      "#nope:agency.gov",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await userEvent.click(await screen.findByRole("button", { name: /join .* directly/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/no room found/i);
  });

  it("surfaces a join failure inline without navigating", async () => {
    const searchPublicRooms = vi.fn().mockResolvedValue({ items: [RANDOM] });
    const joinRoom = vi.fn().mockRejectedValue(new Error("You don't have permission"));
    const { onJoined } = renderSearch({ searchPublicRooms, joinRoom });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public channels/i }),
      "random",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await userEvent.click(await screen.findByRole("button", { name: "Join" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/permission/i);
    expect(onJoined).not.toHaveBeenCalled();
  });
});
