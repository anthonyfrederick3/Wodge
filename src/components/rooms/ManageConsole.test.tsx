import { describe, it, expect, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { ManageConsole } from "./ManageConsole";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function roomDetail(id: string, name: string): RoomDetailDTO {
  return {
    id,
    name,
    memberCount: 3,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 100, // a room you administer — the console only lists those
    lastActivityTs: 1,
    joinRule: "public",
    historyVisibility: "shared",
    spaceIds: [],
  };
}

function setup(): InMemoryDataLayer {
  const layer = new InMemoryDataLayer({ session: SESSION });
  layer.seed({
    spaces: [{ id: "!eng:agency.gov", name: "Engineering", childCount: 0, canManage: true }],
    rooms: [roomDetail("!general:agency.gov", "general")],
  });
  return layer;
}

describe("ManageConsole", () => {
  it("lists the spaces and rooms you're in", async () => {
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: setup() });
    expect(await screen.findByRole("region", { name: "Spaces" })).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Spaces" })).getByText("Engineering"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Rooms" })).getByText("general"),
    ).toBeInTheDocument();
  });

  it("collapses and re-expands the Rooms section from its header", async () => {
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: setup() });
    expect(
      within(await screen.findByRole("region", { name: "Rooms" })).getByText("general"),
    ).toBeInTheDocument();

    // The section heading itself is the disclosure — a top-of-section fold.
    const toggle = screen.getByRole("button", { name: "Rooms" });
    await userEvent.click(toggle);
    expect(screen.queryByText("general")).toBeNull();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    // The Spaces section is independent — still showing.
    expect(screen.getByText("Engineering")).toBeInTheDocument();

    await userEvent.click(toggle);
    expect(screen.getByText("general")).toBeInTheDocument();
  });

  it("force-expands a collapsed section while filtering so matches stay visible", async () => {
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: setup() });
    await screen.findByText("general");
    await userEvent.click(screen.getByRole("button", { name: "Rooms" }));
    expect(screen.queryByText("general")).toBeNull();

    await userEvent.type(
      screen.getByRole("searchbox", { name: /filter rooms and spaces/i }),
      "gen",
    );
    // A filter match re-reveals it even though the section is "collapsed".
    expect(screen.getByText("general")).toBeInTheDocument();
  });

  it("excludes rooms and spaces you don't administer", async () => {
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({
      rooms: [
        roomDetail("!mine:agency.gov", "Mine"),
        { ...roomDetail("!theirs:agency.gov", "Theirs"), powerLevel: 0 },
      ],
      spaces: [
        { id: "!mySpace:agency.gov", name: "My Space", childCount: 0, canManage: true },
        { id: "!theirSpace:agency.gov", name: "Their Space", childCount: 0, canManage: false },
      ],
    });
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: layer });
    expect(await screen.findByText("Mine")).toBeInTheDocument();
    expect(screen.getByText("My Space")).toBeInTheDocument();
    expect(screen.queryByText("Theirs")).toBeNull();
    expect(screen.queryByText("Their Space")).toBeNull();
  });

  it("opens a room's management surface when selected", async () => {
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: setup() });
    const rooms = await screen.findByRole("region", { name: "Rooms" });
    await userEvent.click(within(rooms).getByText("general"));
    // Opens in a ManageDetail titled with the room name (parity with the space
    // branch), wrapping RoomInfoPanel's member/admin surface.
    expect(await screen.findByRole("heading", { name: "general" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("opens a space's management surface when selected", async () => {
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: setup() });
    const spaces = await screen.findByRole("region", { name: "Spaces" });
    await userEvent.click(within(spaces).getByText("Engineering"));
    // The detail pane gets a Close affordance (ManageDetail wraps ManageSpace).
    expect(await screen.findByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("opens the cross-room All members aggregate", async () => {
    const layer = setup();
    const pl = {
      defaultUserLevel: 0,
      events: {},
      users: { [SESSION.userId]: 100 },
      redact: 50,
      invite: 0,
      stateDefault: 50,
      ownLevel: 100,
    };
    layer.seed({
      members: {
        "!general:agency.gov": [
          {
            userId: "@bob:agency.gov",
            displayName: "Bob",
            powerLevel: 0,
            role: "member",
            presence: "offline",
          },
        ],
      },
      // The aggregate treats missing power levels as a load failure (they gate
      // moderation) — seed them for every manageable room/space it will read.
      powerLevels: { "!general:agency.gov": pl, "!eng:agency.gov": pl },
    });
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: layer });

    await userEvent.click(await screen.findByRole("button", { name: /all members/i }));
    // The aggregate lists people across every manageable room, grouped by user
    // ("general" also sits in the sidebar — assert within Bob's card). Each person's rooms are
    // collapsed by default, so expand Bob to see his membership.
    const bob = (await screen.findByText("Bob")).closest("li") as HTMLElement;
    await userEvent.click(within(bob).getByRole("button", { name: /expand bob/i }));
    expect(within(bob).getByText("general")).toBeInTheDocument();
  });

  it("offers the server Users section ONLY to a homeserver-accepted admin", async () => {
    // Non-admin: the entry must not exist at all.
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: setup() });
    await screen.findByRole("region", { name: "Spaces" });
    expect(screen.queryByRole("button", { name: /users/i })).toBeNull();
  });

  it("opens the server Users view for a server admin", async () => {
    const layer = setup();
    layer.seed({
      serverAdmin: true,
      adminUsers: [
        {
          userId: "@bob:agency.gov",
          displayName: "Bob",
          isServerAdmin: false,
          deactivated: false,
        },
      ],
    });
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: layer });

    await userEvent.click(await screen.findByRole("button", { name: /users/i }));
    expect(await screen.findByText("@bob:agency.gov")).toBeInTheDocument();
    // The create action lives in the section banner (not the list).
    expect(screen.getByRole("button", { name: /new account/i })).toBeInTheDocument();
  });

  it("shows the server-admin sections even with NO manageable rooms/spaces (P1)", async () => {
    // A server admin who administers no personal room/space must still reach the
    // Users / All-rooms sections — the empty-state must not swallow the console.
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({ serverAdmin: true }); // no rooms, no spaces
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: layer });

    expect(await screen.findByRole("button", { name: /users/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /all rooms/i })).toBeInTheDocument();
    expect(screen.queryByText(/you’re not managing any rooms or spaces/i)).toBeNull();
  });

  it("calls onExit when Done is clicked", async () => {
    const onExit = vi.fn();
    renderWithProviders(<ManageConsole onExit={onExit} />, { dataLayer: setup() });
    await userEvent.click(await screen.findByRole("button", { name: "Done" }));
    expect(onExit).toHaveBeenCalled();
  });

  it("filters the lists by name", async () => {
    renderWithProviders(<ManageConsole onExit={vi.fn()} />, { dataLayer: setup() });
    await screen.findByText("Engineering");
    await userEvent.type(
      screen.getByRole("searchbox", { name: /filter rooms and spaces/i }),
      "eng",
    );
    expect(screen.getByText("Engineering")).toBeInTheDocument();
    expect(screen.queryByText("general")).toBeNull();
  });
});
