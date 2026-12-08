import { describe, it, expect, vi } from "vitest";
import { screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { RoomPane } from "./RoomPane";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

describe("RoomPane", () => {
  it("guards a space id: shows 'Open space' (no composer) and routes to the rail", async () => {
    const user = userEvent.setup();
    const layer = new InMemoryDataLayer({ session: SESSION });
    const space = await layer.createSpace({
      name: "Field Office",
      visibility: "private",
      invite: [],
    });
    const onOpenSpace = vi.fn();
    renderWithProviders(<RoomPane roomId={space.id} onBack={vi.fn()} onOpenSpace={onOpenSpace} />, {
      dataLayer: layer,
    });

    await user.click(await screen.findByRole("button", { name: /open space/i }));
    expect(onOpenSpace).toHaveBeenCalledWith({ id: space.id, name: "Field Office" });
    // A space has no chat — never a composer.
    expect(screen.queryByPlaceholderText(/type a message/i)).toBeNull();
  });

  it("shows a loading state (never a composer) until the room detail resolves", () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    // Detail never resolves → we must not mount RoomView (composer) speculatively.
    vi.spyOn(layer, "getRoom").mockReturnValue(new Promise(() => undefined));
    renderWithProviders(
      <RoomPane roomId="!x:agency.gov" onBack={vi.fn()} onOpenSpace={vi.fn()} />,
      {
        dataLayer: layer,
      },
    );

    expect(screen.getByText(/loading/i)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/type a message/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /open space/i })).toBeNull();
  });

  it("renders the room view (composer) for a normal room", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    const room = await layer.createRoom({ name: "General", visibility: "private", invite: [] });
    renderWithProviders(<RoomPane roomId={room.id} onBack={vi.fn()} onOpenSpace={vi.fn()} />, {
      dataLayer: layer,
    });

    expect(await screen.findByPlaceholderText(/type a message/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /open space/i })).toBeNull();
  });
});
