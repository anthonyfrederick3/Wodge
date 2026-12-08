import { describe, it, expect, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { CHANNEL_SECTIONS_TYPE } from "../../lib/channelSections";
import { renderWithProviders } from "../../test-utils/render";
import { ChannelsNav } from "./ChannelsNav";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
  authType: "password",
};

function roomDetail(
  over: Partial<RoomDetailDTO> & Pick<RoomDetailDTO, "id" | "name">,
): RoomDetailDTO {
  return {
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    joinRule: "public",
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    topic: "",
    historyVisibility: "shared",
    spaceIds: [],
    ...over,
  };
}

const ASSIGNED = "!assigned:agency.gov";
const UNASSIGNED = "!unassigned:agency.gov";
const CAT_ID = "cat-team";

/**
 * A signed-in InMemory layer seeded with two channels (one assigned to a "Team"
 * category, one loose) and the central router installed, so category mutations
 * flow through the same account-data path the app uses.
 */
async function seeded(opts: { selectedRoomId?: string | null } = {}) {
  const layer = new InMemoryDataLayer({
    session: SESSION,
    rooms: [
      roomDetail({ id: ASSIGNED, name: "Engineering" }),
      roomDetail({ id: UNASSIGNED, name: "Watercooler" }),
    ],
  });
  await layer.setGlobalAccountData(
    CHANNEL_SECTIONS_TYPE,
    {
      version: 1,
      categories: [{ id: CAT_ID, name: "Team", order: 0 }],
      assignments: { [ASSIGNED]: CAT_ID },
    },
    SESSION.userId,
  );
  const onSelect = vi.fn();
  const utils = renderWithProviders(
    <ChannelsNav onSelect={onSelect} filter="" selectedRoomId={opts.selectedRoomId ?? null} />,
    { dataLayer: layer },
  );
  return { layer, onSelect, ...utils };
}

describe("ChannelsNav", () => {
  it("renders assigned channels under their category and loose ones under Channels", async () => {
    await seeded();

    const team = await screen.findByRole("region", { name: "Team" });
    expect(await within(team).findByRole("button", { name: /engineering/i })).toBeInTheDocument();
    // The assigned channel does not also show under the catch-all.
    expect(within(team).queryByRole("button", { name: /watercooler/i })).toBeNull();

    const catchAll = screen.getByRole("region", { name: "Channels" });
    expect(within(catchAll).getByRole("button", { name: /watercooler/i })).toBeInTheDocument();
    expect(within(catchAll).queryByRole("button", { name: /engineering/i })).toBeNull();
  });

  it("marks the selected channel row with aria-current", async () => {
    await seeded({ selectedRoomId: ASSIGNED });

    const team = await screen.findByRole("region", { name: "Team" });
    const row = await within(team).findByRole("button", { name: /engineering/i });
    expect(row).toHaveAttribute("aria-current", "true");
  });

  it("creates a category from the New category inline input", async () => {
    const user = userEvent.setup();
    await seeded();
    await screen.findByRole("region", { name: "Team" });

    await user.click(screen.getByRole("button", { name: /new category/i }));
    const input = screen.getByRole("textbox", { name: /new category name/i });
    await user.type(input, "Projects{Enter}");

    expect(await screen.findByRole("region", { name: "Projects" })).toBeInTheDocument();
  });

  it("moves a deleted category's channels to the catch-all", async () => {
    const user = userEvent.setup();
    await seeded();
    const team = await screen.findByRole("region", { name: "Team" });

    await user.click(within(team).getByRole("button", { name: /team actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /delete/i }));

    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Team" })).toBeNull();
    });
    const catchAll = screen.getByRole("region", { name: "Channels" });
    expect(within(catchAll).getByRole("button", { name: /engineering/i })).toBeInTheDocument();
  });

  it("opens the quick-add dialog reusing the add-channel panel", async () => {
    const user = userEvent.setup();
    await seeded();
    const catchAll = await screen.findByRole("region", { name: "Channels" });

    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(within(catchAll).getByRole("button", { name: /add channel to channels/i }));

    const dialog = await screen.findByRole("dialog");
    // RoomAddPanel's create form is present inside the dialog.
    expect(within(dialog).getByRole("textbox", { name: /channel name/i })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /^join$/i })).toBeInTheDocument();
  });
});
