import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { PublicRoomDTO, RoomDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { SpaceSearch } from "./SpaceSearch";

const FIELD_OFFICE: PublicRoomDTO = {
  id: "!field:agency.gov",
  name: "Field Office",
  topic: "Regional team",
  alias: "#field:agency.gov",
  memberCount: 12,
};

function joinedSpace(id: string, name: string): RoomDTO {
  return {
    id,
    name,
    memberCount: 12,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: true,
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
        <SpaceSearch onJoined={onJoined} />
      </DataLayerProvider>
    </QueryClientProvider>,
  );
  return { onJoined };
}

describe("SpaceSearch", () => {
  it("searches the space directory on submit and lists matches", async () => {
    const searchPublicSpaces = vi.fn().mockResolvedValue({ items: [FIELD_OFFICE] });
    renderSearch({ searchPublicSpaces });
    await userEvent.type(screen.getByRole("textbox", { name: /search public spaces/i }), "field");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("Field Office")).toBeInTheDocument();
    expect(screen.getByText("Regional team")).toBeInTheDocument();
    expect(searchPublicSpaces).toHaveBeenCalledWith("field", null, 30);
  });

  it("joins a result and hands the space (id + name) back for rail selection", async () => {
    const searchPublicSpaces = vi.fn().mockResolvedValue({ items: [FIELD_OFFICE] });
    const joinRoom = vi.fn().mockResolvedValue(joinedSpace("!field:agency.gov", "Field Office"));
    const { onJoined } = renderSearch({ searchPublicSpaces, joinRoom });
    await userEvent.type(screen.getByRole("textbox", { name: /search public spaces/i }), "field");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await userEvent.click(await screen.findByRole("button", { name: "Join" }));
    await waitFor(() => {
      expect(onJoined).toHaveBeenCalledWith({ id: "!field:agency.gov", name: "Field Office" });
    });
    expect(joinRoom).toHaveBeenCalledWith("!field:agency.gov");
  });

  it("does not route a direct-joined normal room as a space", async () => {
    const searchPublicSpaces = vi.fn().mockResolvedValue({ items: [] });
    // The typed id resolves to a regular room, not a space.
    const joinRoom = vi
      .fn()
      .mockResolvedValue({ ...joinedSpace("!room:agency.gov", "Just A Room"), isSpace: false });
    const { onJoined } = renderSearch({ searchPublicSpaces, joinRoom });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public spaces/i }),
      "!room:agency.gov",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await userEvent.click(await screen.findByRole("button", { name: /join .* directly/i }));

    expect(await screen.findByText(/room, not a space/i)).toBeInTheDocument();
    expect(onJoined).not.toHaveBeenCalled();
  });

  it("offers direct-join from the empty state and joins the typed id", async () => {
    const searchPublicSpaces = vi.fn().mockResolvedValue({ items: [] });
    const joinRoom = vi.fn().mockResolvedValue(joinedSpace("!unlisted:agency.gov", "Unlisted"));
    const { onJoined } = renderSearch({ searchPublicSpaces, joinRoom });
    await userEvent.type(
      screen.getByRole("textbox", { name: /search public spaces/i }),
      "#unlisted:agency.gov",
    );
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/no spaces found for/i)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /join “#unlisted:agency.gov” directly/i }),
    );
    await waitFor(() => {
      expect(onJoined).toHaveBeenCalledWith({ id: "!unlisted:agency.gov", name: "Unlisted" });
    });
    expect(joinRoom).toHaveBeenCalledWith("#unlisted:agency.gov");
  });
});
