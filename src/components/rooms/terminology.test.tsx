import { describe, it, expect, vi } from "vitest";
import { screen } from "@testing-library/react";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { App } from "../../App";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { RoomAddPanel } from "./RoomAddPanel";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
  authType: "password",
};

/**
 * Guard against the "Rooms" → "Channels" terminology regressing. Copy-only: the
 * Home rail brands the non-DM section "Channels" (with the add flow saying
 * "Create channel"), while "Direct messages" and "Spaces" stay verbatim. These
 * assert visible headings/labels only, so they don't tie to incidental markup.
 */
describe("terminology: Rooms → Channels", () => {
  it("brands the Home rail 'Channels' + 'Direct messages' with no standalone 'Rooms' heading", async () => {
    renderWithProviders(<App />, { dataLayer: new InMemoryDataLayer({ session: SESSION }) });

    // Both Home conversation sections render under the new terminology.
    expect(await screen.findByRole("heading", { name: "Channels" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /direct messages/i })).toBeInTheDocument();

    // The old "Rooms" section (heading + region) must be gone.
    expect(screen.queryByRole("heading", { name: "Rooms" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Rooms" })).toBeNull();
  });

  it("labels the add-channel create form 'Channel name' / 'Create channel'", async () => {
    renderWithProviders(<RoomAddPanel onDone={vi.fn()} />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION }),
    });

    // The create tab is default: the field + submit read "channel", not "room".
    expect(await screen.findByRole("textbox", { name: /channel name/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create channel/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /create room/i })).toBeNull();
  });
});
