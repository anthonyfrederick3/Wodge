import { describe, it, expect } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MemberDTO } from "@chat/contracts/dtos/admin";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DEFAULT_CONFIG } from "../../lib/config";
import { renderWithProviders } from "../../test-utils/render";
import { ManageAllMembers } from "./ManageAllMembers";

const SESSION: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function room(id: string, name: string): RoomDetailDTO {
  return {
    id,
    name,
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 100,
    lastActivityTs: 1,
    joinRule: "public",
    historyVisibility: "shared",
    spaceIds: [],
  };
}

function member(userId: string, displayName: string, powerLevel = 0): MemberDTO {
  return {
    userId,
    displayName,
    powerLevel,
    role: powerLevel >= 100 ? "admin" : powerLevel >= 50 ? "moderator" : "member",
    presence: "offline",
  };
}

function seededLayer() {
  return new InMemoryDataLayer({
    session: SESSION,
    rooms: [room("!ops:agency.gov", "Ops"), room("!hr:agency.gov", "HR")],
    members: {
      "!ops:agency.gov": [
        member("@alice:agency.gov", "Alice", 50),
        member("@me:agency.gov", "Me", 100),
      ],
      "!hr:agency.gov": [member("@alice:agency.gov", "Alice"), member("@bob:agency.gov", "Bob")],
    },
    powerLevels: {
      "!ops:agency.gov": {
        defaultUserLevel: 0,
        events: {},
        users: { [SESSION.userId]: 100 },
        redact: 50,
        invite: 0,
        stateDefault: 50,
        ownLevel: 100,
      },
      // The viewer is a plain member in HR — no moderation affordances there.
      "!hr:agency.gov": {
        defaultUserLevel: 0,
        events: {},
        users: {},
        redact: 50,
        invite: 0,
        stateDefault: 50,
        ownLevel: 0,
      },
    },
  });
}

const ROOMS = [
  { id: "!ops:agency.gov", name: "Ops" },
  { id: "!hr:agency.gov", name: "HR" },
];

describe("ManageAllMembers", () => {
  it("groups people across rooms with per-membership roles", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageAllMembers rooms={ROOMS} />, { dataLayer: seededLayer() });

    const alice = (await screen.findByText("Alice")).closest("li") as HTMLElement;
    expect(alice).not.toBeNull();
    // The room count is the at-a-glance summary, visible while collapsed.
    expect(within(alice).getByText("2 rooms")).toBeInTheDocument();
    // Memberships are collapsed by default — hidden until expanded.
    expect(within(alice).queryByText("Ops")).toBeNull();
    await user.click(within(alice).getByRole("button", { name: /expand alice/i }));
    expect(within(alice).getByText("Ops")).toBeInTheDocument();
    expect(within(alice).getByText("HR")).toBeInTheDocument();
    expect(within(alice).getByText("moderator")).toBeInTheDocument();

    const bob = screen.getByText("Bob").closest("li");
    expect(within(bob as HTMLElement).getByText("1 room")).toBeInTheDocument();
  });

  it("gates moderation per membership: outranked rooms only, never self", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageAllMembers rooms={ROOMS} />, { dataLayer: seededLayer() });

    const alice = (await screen.findByText("Alice")).closest("li") as HTMLElement;
    await user.click(within(alice).getByRole("button", { name: /expand alice/i }));
    // Viewer is admin in Ops (can act on Alice@50) but a plain member in HR.
    const opsRow = within(alice).getByText("Ops").closest("li") as HTMLElement;
    const hrRow = within(alice).getByText("HR").closest("li") as HTMLElement;
    expect(within(opsRow).getByRole("button", { name: /manage alice/i })).toBeInTheDocument();
    expect(within(hrRow).queryByRole("button", { name: /manage alice/i })).toBeNull();

    // Never against yourself, even where you're admin.
    const me = screen.getByText("Me").closest("li") as HTMLElement;
    await user.click(within(me).getByRole("button", { name: /expand me/i }));
    expect(within(me).queryByRole("button", { name: /manage me/i })).toBeNull();
  });

  it("toggles a person's rooms open and closed (so a big membership list can't force scrolling)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageAllMembers rooms={ROOMS} />, { dataLayer: seededLayer() });

    const alice = (await screen.findByText("Alice")).closest("li") as HTMLElement;
    const toggle = within(alice).getByRole("button", { name: /expand alice/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(alice).queryByText("Ops")).toBeNull();

    await user.click(toggle);
    expect(within(alice).getByRole("button", { name: /collapse alice/i })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(within(alice).getByText("Ops")).toBeInTheDocument();

    await user.click(within(alice).getByRole("button", { name: /collapse alice/i }));
    expect(within(alice).queryByText("Ops")).toBeNull();
  });

  it("keeps a configured service account out of the aggregate", async () => {
    // Aggregated across rooms, a service would read as a person in "N rooms".
    // It is a member the homeserver knows, but not a person — dropped here.
    const layer = new InMemoryDataLayer({
      session: SESSION,
      rooms: [room("!ops:agency.gov", "Ops")],
      members: {
        "!ops:agency.gov": [
          member("@me:agency.gov", "Me", 100),
          member("@jam-sync:agency.gov", "jam-sync"),
        ],
      },
      powerLevels: {
        "!ops:agency.gov": {
          defaultUserLevel: 0,
          events: {},
          users: { [SESSION.userId]: 100 },
          redact: 50,
          invite: 0,
          stateDefault: 50,
          ownLevel: 100,
        },
      },
    });
    renderWithProviders(<ManageAllMembers rooms={[{ id: "!ops:agency.gov", name: "Ops" }]} />, {
      dataLayer: layer,
      config: { ...DEFAULT_CONFIG, boardServiceUserId: "@jam-sync:agency.gov" },
    });

    expect(await screen.findByText("Me")).toBeInTheDocument();
    // Neither the service's name nor its id appears in the people list.
    expect(screen.queryByText("jam-sync")).toBeNull();
    expect(screen.queryByText("@jam-sync:agency.gov")).toBeNull();
  });

  it("filters people by name or id", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ManageAllMembers rooms={ROOMS} />, { dataLayer: seededLayer() });
    await screen.findByText("Alice");

    await user.type(screen.getByLabelText(/filter people/i), "bob");
    await waitFor(() => {
      expect(screen.queryByText("Alice")).toBeNull();
    });
    expect(screen.getByText("Bob")).toBeInTheDocument();
  });
});
