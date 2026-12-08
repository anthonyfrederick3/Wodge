import { describe, it, expect, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { MemberDTO, PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { QUERY_KEYS, createQueryClient } from "../../lib/query";
import { MEMBER_PAGE_LIMIT } from "../../hooks/rooms/useMembers";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../../lib/config";
import { ConfigProvider } from "../../lib/config-provider";
import { RoomInfoPanel } from "./RoomInfoPanel";

const ME: SessionDTO = {
  userId: "@me:agency.gov",
  displayName: "Me",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function member(over: Partial<MemberDTO> & Pick<MemberDTO, "userId">): MemberDTO {
  return {
    displayName: over.userId,
    powerLevel: 0,
    role: "member",
    presence: "offline",
    ...over,
  };
}

function powerLevels(ownLevel: number, over: Partial<PowerLevelsDTO> = {}): PowerLevelsDTO {
  return {
    defaultUserLevel: 0,
    events: {},
    users: {},
    redact: 50,
    invite: 0,
    stateDefault: 50,
    ownLevel,
    ...over,
  };
}

function roomDetail(over: Partial<RoomDetailDTO> = {}): RoomDetailDTO {
  return {
    id: "!r:agency.gov",
    name: "General",
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    joinRule: "public",
    historyVisibility: "shared",
    spaceIds: [],
    ...over,
  };
}

function renderPanel(layer: Partial<MatrixDataLayer>, config: RuntimeConfig = DEFAULT_CONFIG) {
  const qc = createQueryClient();
  // Sensible defaults so the panel's session + power-level + room reads resolve;
  // tests override getPowerLevels / getRoom / the moderation methods as needed.
  const base: Partial<MatrixDataLayer> = {
    currentSession: () => Promise.resolve(ME),
    getPowerLevels: () => Promise.resolve(powerLevels(0)),
    getRoom: () => Promise.resolve(roomDetail()),
  };
  const result = render(
    <QueryClientProvider client={qc}>
      <ConfigProvider config={config}>
        <DataLayerProvider dataLayer={{ ...base, ...layer } as MatrixDataLayer}>
          <RoomInfoPanel roomId="!r:agency.gov" />
        </DataLayerProvider>
      </ConfigProvider>
    </QueryClientProvider>,
  );
  return result;
}

/**
 * Cross to the panel's second surface. Everything that CHANGES the room lives
 * there now, so most administration tests start with this.
 */
async function openManage(): Promise<void> {
  await userEvent.click(await screen.findByRole("button", { name: "Manage room" }));
}

/** Reveal the inline invite field, and hand back the field itself. */
async function openInvite(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole("button", { name: "Invite people" }));
  return screen.getByLabelText("Invite by user id");
}

describe("RoomInfoPanel", () => {
  it("lists the board service under Service, not among the people", async () => {
    // The service can read the room, so it is honestly LISTED — but it is
    // not a person, and sitting among them it reads like a stranger in the
    // room. Its own section says what it is.
    const listMembers = vi.fn().mockResolvedValue({
      items: [
        member({ userId: "@alice:agency.gov", displayName: "Alice" }),
        member({ userId: "@jam-sync:agency.gov", displayName: "jam-sync" }),
      ],
    });
    renderPanel({ listMembers }, { ...DEFAULT_CONFIG, boardServiceUserId: "@jam-sync:agency.gov" });

    expect(await screen.findByRole("heading", { name: /Services · 1/ })).toBeInTheDocument();
    // The people count excludes it, and the explainer says what it is.
    expect(screen.getByRole("heading", { name: /Members · 1/ })).toBeInTheDocument();
    expect(screen.getByText(/not a person/i)).toBeInTheDocument();
    const serviceSection = screen.getByRole("region", { name: "Services" });
    expect(serviceSection).toContainElement(screen.getByText("jam-sync"));
  });

  it("keeps every member among the people when no service is configured", async () => {
    const listMembers = vi.fn().mockResolvedValue({
      items: [
        member({ userId: "@alice:agency.gov", displayName: "Alice" }),
        member({ userId: "@jam-sync:agency.gov", displayName: "jam-sync" }),
      ],
    });
    renderPanel({ listMembers });

    expect(await screen.findByRole("heading", { name: /Members · 2/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Services/ })).toBeNull();
  });

  it("gathers BOTH the board and design services under Services, off the people count", async () => {
    // The two services are separate principals (jam relay + design gateway) and
    // both are members; neither is a person. Both belong under Services, and the
    // people count is the humans only.
    const listMembers = vi.fn().mockResolvedValue({
      items: [
        member({ userId: "@alice:agency.gov", displayName: "Alice" }),
        member({ userId: "@bob:agency.gov", displayName: "Bob" }),
        member({ userId: "@jam-sync:agency.gov", displayName: "jam-sync" }),
        member({ userId: "@design-sync:agency.gov", displayName: "design-sync" }),
      ],
    });
    renderPanel(
      { listMembers },
      {
        ...DEFAULT_CONFIG,
        boardServiceUserId: "@jam-sync:agency.gov",
        designServiceUserId: "@design-sync:agency.gov",
      },
    );

    expect(await screen.findByRole("heading", { name: /Services · 2/ })).toBeInTheDocument();
    const services = screen.getByRole("region", { name: "Services" });
    expect(services).toContainElement(screen.getByText("jam-sync"));
    expect(services).toContainElement(screen.getByText("design-sync"));
    // The two humans, and nothing counting a service among them.
    expect(screen.getByRole("heading", { name: /Members · 2/ })).toBeInTheDocument();
  });

  it("lists a design service under Services when only it is configured", async () => {
    const listMembers = vi.fn().mockResolvedValue({
      items: [
        member({ userId: "@alice:agency.gov", displayName: "Alice" }),
        member({ userId: "@design-sync:agency.gov", displayName: "design-sync" }),
      ],
    });
    renderPanel(
      { listMembers },
      { ...DEFAULT_CONFIG, designServiceUserId: "@design-sync:agency.gov" },
    );

    expect(await screen.findByRole("heading", { name: /Services · 1/ })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Services" })).toContainElement(
      screen.getByText("design-sync"),
    );
    expect(screen.getByRole("heading", { name: /Members · 1/ })).toBeInTheDocument();
  });

  it("removes a service through the Services section, like any member", async () => {
    // Transparency without a way to act on it is half the feature: an admin who
    // can see the service listed can also take it out, via the same kick the
    // roster's manage menu uses.
    const kickMember = vi.fn().mockResolvedValue(undefined);
    renderPanel(
      {
        listMembers: vi.fn().mockResolvedValue({
          items: [
            member({ userId: "@me:agency.gov", displayName: "Me", powerLevel: 100, role: "admin" }),
            member({ userId: "@jam-sync:agency.gov", displayName: "jam-sync" }),
          ],
        }),
        getPowerLevels: () => Promise.resolve(powerLevels(100)),
        kickMember,
      },
      { ...DEFAULT_CONFIG, boardServiceUserId: "@jam-sync:agency.gov" },
    );

    await userEvent.click(await screen.findByRole("button", { name: "Manage jam-sync" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Remove from room" }));
    // Inline confirm — the kick only fires on the confirm click.
    expect(kickMember).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(kickMember).toHaveBeenCalledWith("!r:agency.gov", "@jam-sync:agency.gov", null);
  });

  it("groups members by role with section headings and counts", async () => {
    const listMembers = vi.fn().mockResolvedValue({
      items: [
        member({
          userId: "@alice:agency.gov",
          displayName: "Alice",
          powerLevel: 100,
          role: "admin",
        }),
        member({
          userId: "@dave:agency.gov",
          displayName: "Dave",
          powerLevel: 50,
          role: "moderator",
        }),
        member({ userId: "@bob:agency.gov", displayName: "Bob" }),
        member({ userId: "@carol:agency.gov", displayName: "Carol" }),
      ],
    });
    renderPanel({ listMembers });

    expect(await screen.findByText("Alice")).toBeInTheDocument();
    // Section headings carry their group counts.
    expect(screen.getByRole("heading", { name: /Admins · 1/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Moderators · 1/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Members · 2/ })).toBeInTheDocument();
  });

  const READY_E2EE = {
    available: true,
    crossSigningReady: true,
    keyBackupEnabled: true,
    needsRecovery: false,
  };

  it("states end-to-end encryption on the posture row of an encrypted room", async () => {
    renderPanel({
      getRoom: () =>
        Promise.resolve(
          roomDetail({ encryption: { kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" } }),
        ),
      getEncryptionState: () => Promise.resolve(READY_E2EE),
    });
    expect(await screen.findByText(/end-to-end encrypted/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /enable encryption/i })).toBeNull();
  });

  it("enables encryption on an unencrypted room after a confirm (privileged + E2EE ready)", async () => {
    const user = userEvent.setup();
    const enableRoomEncryption = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getEncryptionState: () => Promise.resolve(READY_E2EE),
      enableRoomEncryption,
    });
    // Irreversible administration, so it lives behind Manage room…
    await openManage();
    // …then the first click reveals the confirm; the confirm fires it.
    await user.click(await screen.findByRole("button", { name: /^enable encryption$/i }));
    expect(screen.getByText(/can.t be undone/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^enable encryption$/i }));
    expect(enableRoomEncryption).toHaveBeenCalledWith("!r:agency.gov");
  });

  it("disables enabling encryption with a hint when the user's own E2EE isn't set up", async () => {
    renderPanel({
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getEncryptionState: () =>
        Promise.resolve({ ...READY_E2EE, keyBackupEnabled: false, needsRecovery: true }),
    });
    await openManage();
    const btn = await screen.findByRole("button", { name: /^enable encryption$/i });
    expect(btn).toBeDisabled();
    expect(screen.getByText(/finish setting up encryption on your account/i)).toBeInTheDocument();
  });

  it("omits role sections that have no members", async () => {
    const listMembers = vi.fn().mockResolvedValue({
      items: [member({ userId: "@bob:agency.gov", displayName: "Bob" })],
    });
    renderPanel({ listMembers });

    expect(await screen.findByText("Bob")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Admins/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /Moderators/ })).toBeNull();
  });

  it("renders a presence indicator with an accessible label", async () => {
    const listMembers = vi.fn().mockResolvedValue({
      items: [member({ userId: "@bob:agency.gov", displayName: "Bob", presence: "online" })],
    });
    renderPanel({ listMembers });

    expect(await screen.findByRole("img", { name: "Online" })).toBeInTheDocument();
  });

  it("shows an empty state when the room has no members", async () => {
    const listMembers = vi.fn().mockResolvedValue({ items: [] });
    renderPanel({ listMembers });

    expect(await screen.findByText("No members.")).toBeInTheDocument();
  });

  it("shows the room's description (topic)", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      getRoom: () => Promise.resolve(roomDetail({ topic: "Org-wide announcements" })),
    });
    expect(await screen.findByText("Org-wide announcements")).toBeInTheDocument();
  });

  it("shows 'No description' when the room has no topic", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      getRoom: () => Promise.resolve(roomDetail()),
    });
    expect(await screen.findByText(/no description/i)).toBeInTheDocument();
    // Stated, not offered: this viewer cannot write one.
    expect(screen.queryByText(/add a description/i)).toBeNull();
  });

  it("invites whoever can edit the room to write a description", async () => {
    // An empty screen is an invitation — but only to someone who can accept it.
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail()),
    });
    expect(await screen.findByText(/add a description/i)).toBeInTheDocument();
    expect(screen.queryByText("No description.")).toBeNull();
  });
});

describe("RoomInfoPanel posture row", () => {
  const noMembers = { listMembers: vi.fn().mockResolvedValue({ items: [] }) };

  it("states the room's visibility, encryption and size", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [
          member({ userId: "@alice:agency.gov", displayName: "Alice" }),
          member({ userId: "@bob:agency.gov", displayName: "Bob" }),
        ],
      }),
      getRoom: () => Promise.resolve(roomDetail({ joinRule: "invite" })),
    });

    const posture = await screen.findByRole("list", { name: "Room at a glance" });
    expect(within(posture).getByText("Private")).toBeInTheDocument();
    expect(within(posture).getByText("Not encrypted")).toBeInTheDocument();
    await waitFor(() => {
      expect(within(posture).getByText("2 members")).toBeInTheDocument();
    });
  });

  it("leaves services out of the member count", async () => {
    // "3 members" over two humans and a relay is the panel miscounting the room:
    // the service is a member the homeserver knows, but it is not a person.
    renderPanel(
      {
        listMembers: vi.fn().mockResolvedValue({
          items: [
            member({ userId: "@alice:agency.gov", displayName: "Alice" }),
            member({ userId: "@bob:agency.gov", displayName: "Bob" }),
            member({ userId: "@jam-sync:agency.gov", displayName: "jam-sync" }),
          ],
        }),
        getRoom: () => Promise.resolve(roomDetail({ joinRule: "invite" })),
      },
      { ...DEFAULT_CONFIG, boardServiceUserId: "@jam-sync:agency.gov" },
    );

    const posture = await screen.findByRole("list", { name: "Room at a glance" });
    await waitFor(() => {
      expect(within(posture).getByText("2 members")).toBeInTheDocument();
    });
    expect(within(posture).queryByText("3 members")).toBeNull();
  });

  it("counts the room as the roster does, so the two can never disagree", async () => {
    // The room summary says 2; the roster is the panel's own answer, and one
    // number above the other one is a panel arguing with itself.
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [member({ userId: "@alice:agency.gov", displayName: "Alice" })],
      }),
      getRoom: () => Promise.resolve(roomDetail({ memberCount: 2 })),
    });

    const posture = await screen.findByRole("list", { name: "Room at a glance" });
    await waitFor(() => {
      expect(within(posture).getByText("1 member")).toBeInTheDocument();
    });
    expect(within(posture).queryByText("2 members")).toBeNull();
  });

  it("omits the size when the roster can't be read, and still states the rest", async () => {
    // A chip states a REAL state or it isn't there. Defaulting the size to zero
    // — or to a summary the roster contradicts — would be a guess about the room.
    renderPanel({
      listMembers: vi.fn().mockRejectedValue(new Error("nope")),
      getRoom: () => Promise.resolve(roomDetail({ joinRule: "public" })),
    });

    expect(await screen.findByText("Couldn't load members")).toBeInTheDocument();
    const posture = screen.getByRole("list", { name: "Room at a glance" });
    expect(within(posture).getByText("Public")).toBeInTheDocument();
    expect(within(posture).getByText("Not encrypted")).toBeInTheDocument();
    expect(within(posture).queryByText(/member/)).toBeNull();
  });

  it("omits the size when the roster filled its page", async () => {
    // `useMembers` reads ONE page and never asks for the next, so a full page is
    // a lower bound rather than a count — a room of six thousand would be
    // reported as "500 members".
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: Array.from({ length: MEMBER_PAGE_LIMIT }, (_, i) =>
          member({ userId: `@u${String(i)}:agency.gov`, displayName: `Person ${String(i)}` }),
        ),
      }),
    });

    await screen.findByText("Person 0");
    const posture = screen.getByRole("list", { name: "Room at a glance" });
    expect(within(posture).queryByText(/member/)).toBeNull();
    // The rest of the row still states what it knows.
    expect(within(posture).getByText("Public")).toBeInTheDocument();
  });

  it("omits visibility for a join rule that is neither private nor public", async () => {
    // "knock" means anyone may ASK to be let in. Calling that "Private" would
    // tell the reader the room is invite-only when it isn't, and this row exists
    // to answer how to behave here.
    renderPanel({
      ...noMembers,
      getRoom: () => Promise.resolve(roomDetail({ joinRule: "knock" })),
    });

    const posture = await screen.findByRole("list", { name: "Room at a glance" });
    expect(within(posture).queryByText("Private")).toBeNull();
    expect(within(posture).queryByText("Public")).toBeNull();
    expect(within(posture).getByText("Not encrypted")).toBeInTheDocument();
  });
});

describe("RoomInfoPanel surfaces", () => {
  const noMembers = { listMembers: vi.fn().mockResolvedValue({ items: [] }) };

  it("gives an ordinary member no way into administration", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [member({ userId: "@bob:agency.gov", displayName: "Bob" })],
      }),
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
    });

    expect(await screen.findByText("Bob")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage room" })).toBeNull();
  });

  it("opens for someone who can edit the settings", async () => {
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(50)) });
    await openManage();
    expect(await screen.findByLabelText("Room name")).toBeInTheDocument();
  });

  it("opens for someone who can only set the invite policy", async () => {
    // The whole editor is above them, but the policy is theirs to set — and a
    // panel that hides the entry would hide the one thing they can do.
    renderPanel({
      ...noMembers,
      getPowerLevels: () =>
        Promise.resolve(
          powerLevels(50, {
            events: {
              "m.room.name": 100,
              "m.room.topic": 100,
              "m.room.join_rules": 100,
              "m.room.avatar": 100,
              "m.room.encryption": 100,
              "m.room.power_levels": 50,
            },
          }),
        ),
    });
    await openManage();
    expect(await screen.findByText("Who can invite")).toBeInTheDocument();
    expect(screen.queryByLabelText("Room name")).toBeNull();
  });

  it("opens for someone who can only turn on encryption", async () => {
    renderPanel({
      ...noMembers,
      getEncryptionState: () => Promise.resolve(READY_STATE),
      getPowerLevels: () =>
        Promise.resolve(
          powerLevels(50, {
            events: {
              "m.room.name": 100,
              "m.room.topic": 100,
              "m.room.join_rules": 100,
              "m.room.avatar": 100,
              "m.room.power_levels": 100,
              "m.room.encryption": 50,
            },
          }),
        ),
    });
    await openManage();
    expect(await screen.findByRole("button", { name: /^enable encryption$/i })).toBeInTheDocument();
    expect(screen.queryByText("Who can invite")).toBeNull();
  });

  it("opens for an admin, with the room's own record of itself", async () => {
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      listBannedMembers: vi
        .fn()
        .mockResolvedValue({ items: [member({ userId: "@bad:agency.gov", displayName: "Bad" })] }),
    });
    await openManage();
    expect(await screen.findByRole("heading", { name: /Banned · 1/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /audit log/i })).toBeInTheDocument();
  });

  it("returns to the people through the back control", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [member({ userId: "@bob:agency.gov", displayName: "Bob" })],
      }),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
    });
    await openManage();
    expect(screen.queryByText("Bob")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "← Back to people" }));

    expect(await screen.findByText("Bob")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Manage room" })).toBeInTheDocument();
  });

  it("crossfades the surface it swaps to, opacity only", async () => {
    // Motion models the state change and nothing else: no list animation, no
    // stagger, nothing that moves the roster.
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(100)) });
    await openManage();

    const back = await screen.findByRole("button", { name: "← Back to people" });
    const surface = back.closest("div.animate-in");
    expect(surface).toHaveClass("fade-in-0", "duration-fast", "ease-out");
  });
});

const READY_STATE = {
  available: true,
  crossSigningReady: true,
  keyBackupEnabled: true,
  needsRecovery: false,
};

describe("RoomInfoPanel moderation", () => {
  const adminLayer = (extra: Partial<MatrixDataLayer> = {}): Partial<MatrixDataLayer> => ({
    listMembers: vi.fn().mockResolvedValue({
      items: [
        member({ userId: "@me:agency.gov", displayName: "Me", powerLevel: 100, role: "admin" }),
        member({ userId: "@bob:agency.gov", displayName: "Bob" }),
      ],
    }),
    getPowerLevels: () => Promise.resolve(powerLevels(100)),
    ...extra,
  });

  it("shows a manage menu for outranked members but not for yourself", async () => {
    renderPanel(adminLayer());
    expect(await screen.findByRole("button", { name: "Manage Bob" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage Me" })).toBeNull();
  });

  it("offers role changes + remove/ban in the menu", async () => {
    renderPanel(adminLayer());
    await userEvent.click(await screen.findByRole("button", { name: "Manage Bob" }));
    expect(screen.getByRole("menuitem", { name: "Make admin" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Make moderator" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Remove from room" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Ban from room" })).toBeInTheDocument();
    // Bob is already a member, so "Make member" is omitted.
    expect(screen.queryByRole("menuitem", { name: "Make member" })).toBeNull();
  });

  it("promotes via setPowerLevel", async () => {
    const setPowerLevel = vi.fn().mockResolvedValue(undefined);
    renderPanel(adminLayer({ setPowerLevel }));
    await userEvent.click(await screen.findByRole("button", { name: "Manage Bob" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Make moderator" }));
    expect(setPowerLevel).toHaveBeenCalledWith("!r:agency.gov", "@bob:agency.gov", 50);
  });

  it("removes via kick after an inline confirm", async () => {
    const kickMember = vi.fn().mockResolvedValue(undefined);
    renderPanel(adminLayer({ kickMember }));
    await userEvent.click(await screen.findByRole("button", { name: "Manage Bob" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Remove from room" }));
    // Inline confirm — kick only fires after the confirm click.
    expect(kickMember).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(kickMember).toHaveBeenCalledWith("!r:agency.gov", "@bob:agency.gov", null);
  });

  it("shows no manage menu for a non-privileged viewer", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [member({ userId: "@bob:agency.gov", displayName: "Bob" })],
      }),
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
    });
    expect(await screen.findByText("Bob")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage Bob" })).toBeNull();
  });

  it("a level-50 moderator can Remove but not Ban or change roles", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [member({ userId: "@bob:agency.gov", displayName: "Bob" })],
      }),
      // Moderator: outranks Bob (kick allowed at 50) but below the ban/role bar.
      getPowerLevels: () => Promise.resolve(powerLevels(50)),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Manage Bob" }));
    expect(screen.getByRole("menuitem", { name: "Remove from room" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Ban from room" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /^Make / })).toBeNull();
  });
});

describe("RoomInfoPanel people filter", () => {
  const crowd = (count: number): MemberDTO[] =>
    Array.from({ length: count }, (_, i) =>
      member({ userId: `@u${String(i)}:agency.gov`, displayName: `Person ${String(i)}` }),
    );

  it("stays out of the way for a roster you can read at a glance", async () => {
    renderPanel({ listMembers: vi.fn().mockResolvedValue({ items: crowd(12) }) });
    expect(await screen.findByText("Person 0")).toBeInTheDocument();
    expect(screen.queryByLabelText("Filter people")).toBeNull();
  });

  it("narrows a long roster by display name", async () => {
    renderPanel({ listMembers: vi.fn().mockResolvedValue({ items: crowd(13) }) });
    await screen.findByText("Person 0");

    await userEvent.type(screen.getByLabelText("Filter people"), "PERSON 1");

    // Case-insensitive, and only the matches remain.
    expect(screen.getByText("Person 1")).toBeInTheDocument();
    expect(screen.getByText("Person 12")).toBeInTheDocument();
    expect(screen.queryByText("Person 2")).toBeNull();
  });

  it("narrows by user id too", async () => {
    const items = [
      ...crowd(12),
      member({ userId: "@quartermaster:agency.gov", displayName: "Dana" }),
    ];
    renderPanel({ listMembers: vi.fn().mockResolvedValue({ items }) });
    await screen.findByText("Dana");

    await userEvent.type(screen.getByLabelText("Filter people"), "quarterm");

    expect(screen.getByText("Dana")).toBeInTheDocument();
    expect(screen.queryByText("Person 0")).toBeNull();
  });

  it("stays on screen while its text is still narrowing the list", async () => {
    // The roster can shrink under the threshold — someone leaves — while a
    // filter is typed. Withdrawing the control then leaves a partial roster
    // with nothing on screen to explain or undo it.
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail()),
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
      listMembers: vi.fn().mockResolvedValue({ items: crowd(13) }),
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );

    await userEvent.type(await screen.findByLabelText("Filter people"), "Person 1");
    act(() => {
      qc.setQueryData(QUERY_KEYS.members("!r:agency.gov"), crowd(12));
    });

    const field = await screen.findByLabelText("Filter people");
    expect(field).toHaveValue("Person 1");
    await userEvent.clear(field);
    expect(screen.getByText("Person 2")).toBeInTheDocument();
  });

  it("says what it is searching when the roster is only the first page", async () => {
    // `useMembers` reads one page and never asks for the next, so past the cap
    // "no one matches" would be a claim about people the panel has never seen.
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: Array.from({ length: MEMBER_PAGE_LIMIT }, (_, i) =>
          member({ userId: `@u${String(i)}:agency.gov`, displayName: `Person ${String(i)}` }),
        ),
      }),
    });
    await screen.findByText("Person 0");

    expect(screen.getByText(/showing the first 500 people/i)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Filter people"), "zzz");
    expect(screen.getByText(/no one here matches/i)).toBeInTheDocument();
    // …with the bound still on screen next to that claim.
    expect(screen.getByText(/showing the first 500 people/i)).toBeInTheDocument();
  });

  it("says so when nothing matches", async () => {
    renderPanel({ listMembers: vi.fn().mockResolvedValue({ items: crowd(13) }) });
    await screen.findByText("Person 0");

    await userEvent.type(screen.getByLabelText("Filter people"), "nobody");

    expect(screen.getByText(/no one here matches/i)).toBeInTheDocument();
    expect(screen.queryByText("Person 0")).toBeNull();
  });

  it("narrows what is listed and nothing about who may act on whom", async () => {
    // The filter is presentational. A filtered row keeps exactly the moderation
    // it had, and the viewer never becomes manageable by themselves.
    const items = [
      member({ userId: "@me:agency.gov", displayName: "Me", powerLevel: 100, role: "admin" }),
      member({ userId: "@bob:agency.gov", displayName: "Bob" }),
      ...crowd(12),
    ];
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({ items }),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
    });
    await screen.findByText("Bob");

    await userEvent.type(screen.getByLabelText("Filter people"), "bob");
    expect(screen.getByRole("button", { name: "Manage Bob" })).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText("Filter people"));
    await userEvent.type(screen.getByLabelText("Filter people"), "me");
    expect(screen.getByText("Me")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage Me" })).toBeNull();
  });
});

describe("RoomInfoPanel settings editing", () => {
  const noMembers = { listMembers: vi.fn().mockResolvedValue({ items: [] }) };

  it("puts the editor on the manage surface, already open", async () => {
    // The surface IS the editor — there is no second "Edit settings" click.
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(100)) });
    await openManage();
    expect(await screen.findByLabelText("Room name")).toBeInTheDocument();
  });

  it("does not offer the editor to a non-privileged user", async () => {
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(0)) });
    expect(await screen.findByText(/no description/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage room" })).toBeNull();
    expect(screen.queryByLabelText("Room name")).toBeNull();
  });

  it("respects a per-event power-level override above the user's level", async () => {
    renderPanel({
      ...noMembers,
      // Moderator-level (50) viewer, but editing name + avatar requires 100 here.
      getPowerLevels: () =>
        Promise.resolve({
          ...powerLevels(50),
          events: { "m.room.name": 100, "m.room.avatar": 100 },
        }),
    });
    await openManage();
    expect(await screen.findByText("Who can invite")).toBeInTheDocument();
    expect(screen.queryByLabelText("Room name")).toBeNull();
    expect(screen.queryByLabelText("Room image")).toBeNull();
  });

  it("hides the image picker when only the avatar is locked above the user", async () => {
    // Can edit name/topic (default 50) but not the avatar (raised to 100).
    renderPanel({
      ...noMembers,
      getPowerLevels: () =>
        Promise.resolve({ ...powerLevels(50), events: { "m.room.avatar": 100 } }),
    });
    // The editor is still reachable — the whole thing isn't gated on the avatar.
    await openManage();
    expect(await screen.findByLabelText("Room name")).toBeInTheDocument();
    expect(screen.queryByLabelText("Room image")).toBeNull();
  });

  it("shows only the image picker when only the avatar is editable", async () => {
    // Can change the image (default 50) and nothing else — no text fields, and
    // no Save, because the upload commits on pick and there is nothing to save.
    renderPanel({
      ...noMembers,
      getPowerLevels: () =>
        Promise.resolve({
          ...powerLevels(50),
          events: {
            "m.room.name": 100,
            "m.room.topic": 100,
            "m.room.join_rules": 100,
            "m.room.power_levels": 100,
          },
        }),
    });
    await openManage();
    expect(await screen.findByLabelText("Room image")).toBeInTheDocument();
    expect(screen.queryByLabelText("Room name")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("seeds the editor fields from the current room", async () => {
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () =>
        Promise.resolve(roomDetail({ name: "General", topic: "Old topic", joinRule: "public" })),
    });
    await openManage();

    expect(await screen.findByLabelText("Room name")).toHaveValue("General");
    expect(screen.getByLabelText("Room description")).toHaveValue("Old topic");
    expect(screen.getByRole("button", { name: "Public" })).toHaveAttribute("aria-pressed", "true");
    // Nothing changed yet → Save is disabled.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("uploads a chosen room image via setRoomAvatar", async () => {
    const setRoomAvatar = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      setRoomAvatar,
    });
    await openManage();

    const file = new File(["img"], "room.png", { type: "image/png" });
    await userEvent.upload(await screen.findByLabelText("Room image"), file);

    expect(setRoomAvatar).toHaveBeenCalledWith("!r:agency.gov", file);
  });

  it("saves only the changed fields", async () => {
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () =>
        Promise.resolve(roomDetail({ name: "General", topic: "Old topic", joinRule: "public" })),
      updateRoom,
    });
    await openManage();

    const description = await screen.findByLabelText("Room description");
    await userEvent.clear(description);
    await userEvent.type(description, "New topic");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(updateRoom).toHaveBeenCalledWith("!r:agency.gov", { topic: "New topic" });
  });

  it("saves name + visibility changes together", async () => {
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () =>
        Promise.resolve(roomDetail({ name: "General", topic: "Keep", joinRule: "public" })),
      updateRoom,
    });
    await openManage();

    const nameField = await screen.findByLabelText("Room name");
    await userEvent.clear(nameField);
    await userEvent.type(nameField, "Renamed");
    await userEvent.click(screen.getByRole("button", { name: "Private" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(updateRoom).toHaveBeenCalledWith("!r:agency.gov", {
      name: "Renamed",
      visibility: "private",
    });
  });

  it("blocks Save on a blank name", async () => {
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      updateRoom,
    });
    await openManage();

    await userEvent.clear(await screen.findByLabelText("Room name"));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(updateRoom).not.toHaveBeenCalled();
  });

  it("says what landed when a Save succeeds", async () => {
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      updateRoom: vi.fn().mockResolvedValue(undefined),
    });
    await openManage();

    await userEvent.type(await screen.findByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    // The editor stays on screen, so it has to say the write landed.
    expect(await screen.findByText("Saved the room settings.")).toBeInTheDocument();
  });

  it("follows a rename that lands while the editor is open, without touching a draft", async () => {
    // The editor now sits open for as long as the surface does, so the room can
    // change underneath it — another admin renames it, or our own save comes
    // back through the cache. An untouched field that kept its first value would
    // read as an unsaved edit and the next Save would write it back OVER the
    // newer name, undoing someone else's change without saying so.
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail({ name: "General", topic: "Old topic" })),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      updateRoom,
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );
    await openManage();

    const description = await screen.findByLabelText("Room description");
    await userEvent.clear(description);
    await userEvent.type(description, "My draft");
    act(() => {
      qc.setQueryData(
        QUERY_KEYS.room("!r:agency.gov"),
        roomDetail({ name: "Renamed", topic: "Old topic" }),
      );
    });

    await waitFor(() => {
      expect(screen.getByLabelText("Room name")).toHaveValue("Renamed");
    });
    // …and the draft the user is in the middle of is left alone.
    expect(description).toHaveValue("My draft");

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(updateRoom).toHaveBeenCalledWith("!r:agency.gov", { topic: "My draft" });
  });

  it("lets the room's own record catch up to a write the server accepted", async () => {
    // The SDK doesn't update local room state until sync lands, and this editor
    // stays open across that gap. Left saying "General", the form would keep
    // offering to write the rename that already landed.
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      updateRoom,
    });
    await openManage();

    await userEvent.type(await screen.findByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved the room settings.");

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Discard" })).toBeDisabled();
  });

  it("re-sends nothing that already landed when the next edit is another field", async () => {
    // The rename is accepted but the room's own data lags it, so the next Save
    // would carry the rename along with the description — a second state event,
    // and a chance to undo another admin's rename in between.
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail({ name: "General", topic: "Old topic" })),
      updateRoom,
    });
    await openManage();

    await userEvent.type(await screen.findByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved the room settings.");

    const description = screen.getByLabelText("Room description");
    await userEvent.clear(description);
    await userEvent.type(description, "New topic");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(updateRoom).toHaveBeenCalledTimes(2);
    });
    expect(updateRoom).toHaveBeenLastCalledWith("!r:agency.gov", { topic: "New topic" });
  });

  it("can set a name again after the room has moved somewhere else", async () => {
    // Nothing may permanently suppress a value just because this form wrote it
    // once: rename to X, let it land, let another admin rename to Y, and X has
    // to be settable again — with no dead Save and nothing to explain it.
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      updateRoom,
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );
    await openManage();

    await userEvent.type(await screen.findByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved the room settings.");

    // Another admin renames it out from under us. The untouched field follows.
    act(() => {
      qc.setQueryData(QUERY_KEYS.room("!r:agency.gov"), roomDetail({ name: "Zed" }));
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Room name")).toHaveValue("Zed");
    });

    const nameField = screen.getByLabelText("Room name");
    await userEvent.clear(nameField);
    await userEvent.type(nameField, "General!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(updateRoom).toHaveBeenCalledTimes(2);
    expect(updateRoom).toHaveBeenLastCalledWith("!r:agency.gov", { name: "General!" });
  });

  it("does not stamp what it wrote over a newer record that arrived meanwhile", async () => {
    // Another admin's rename can land WHILE our request is in flight. Writing
    // our submitted value over it afterwards would leave the whole app — the
    // room header included — showing a name we cannot prove is current, and
    // nothing is owed a refetch to correct it.
    let release: (() => void) | undefined;
    const updateRoom = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      updateRoom,
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );
    await openManage();

    await userEvent.type(await screen.findByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    act(() => {
      qc.setQueryData(QUERY_KEYS.room("!r:agency.gov"), roomDetail({ name: "Zed" }));
    });
    release?.();

    await screen.findByText("Saved the room settings.");
    // The room's record is read by the header and every other room view, so the
    // assertion is on the record itself.
    expect(qc.getQueryData<RoomDetailDTO>(QUERY_KEYS.room("!r:agency.gov"))?.name).toBe("Zed");
  });

  it("drops a draft whose field the viewer has lost the power to write", async () => {
    // A demotion mid-edit takes the fields away. The draft they held must go
    // with them: saving what is no longer on screen writes something the user
    // can't see, and the homeserver would refuse it anyway.
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      updateRoom,
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );
    await openManage();
    await userEvent.type(await screen.findByLabelText("Room name"), "!");

    // Demoted to a level that still lets them set the policy — so the surface
    // stays — but no longer lets them write name / description / visibility.
    act(() => {
      qc.setQueryData(
        QUERY_KEYS.powerLevels("!r:agency.gov"),
        powerLevels(50, {
          events: { "m.room.name": 100, "m.room.topic": 100, "m.room.join_rules": 100 },
        }),
      );
    });

    await waitFor(() => {
      expect(screen.queryByLabelText("Room name")).toBeNull();
    });
    expect(screen.getByText("Who can invite")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(updateRoom).not.toHaveBeenCalled();

    // …and the draft does not come BACK with the power. Values the user last saw
    // before a demotion are not a pending edit minutes later.
    act(() => {
      qc.setQueryData(QUERY_KEYS.powerLevels("!r:agency.gov"), powerLevels(100));
    });

    await waitFor(() => {
      expect(screen.getByLabelText("Room name")).toHaveValue("General");
    });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps its buttons inside a panel this narrow", async () => {
    // The room view gives this panel 256px. A footer row that cannot wrap makes
    // the WHOLE panel scroll sideways — every row in it, to reach one button.
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(100)) });
    await openManage();

    const save = await screen.findByRole("button", { name: "Save" });
    expect(save.parentElement).toHaveClass("flex", "flex-wrap");
  });

  it("discards edits back to what the room says", async () => {
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail({ name: "General", topic: "Old topic" })),
      updateRoom: vi.fn().mockResolvedValue(undefined),
    });
    await openManage();

    const nameField = await screen.findByLabelText("Room name");
    await userEvent.clear(nameField);
    await userEvent.type(nameField, "Renamed");
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(nameField).toHaveValue("General");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});

describe("RoomInfoPanel banned section", () => {
  const BANNED = member({ userId: "@bad:agency.gov", displayName: "Bad Actor" });

  it("shows banned members with an Unban button to an admin", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      listBannedMembers: vi.fn().mockResolvedValue({ items: [BANNED] }),
    });
    await openManage();
    expect(await screen.findByRole("heading", { name: /Banned · 1/ })).toBeInTheDocument();
    expect(screen.getByText("Bad Actor")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unban" })).toBeInTheDocument();
  });

  it("unbans a member via the Unban button", async () => {
    const unbanMember = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      listBannedMembers: vi.fn().mockResolvedValue({ items: [BANNED] }),
      unbanMember,
    });
    await openManage();
    await userEvent.click(await screen.findByRole("button", { name: "Unban" }));
    expect(unbanMember).toHaveBeenCalledWith("!r:agency.gov", "@bad:agency.gov");
  });

  it("does not show the banned section to a non-admin (and does not fetch it)", async () => {
    const listBannedMembers = vi.fn();
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [member({ userId: "@bob:agency.gov", displayName: "Bob" })],
      }),
      getPowerLevels: () => Promise.resolve(powerLevels(50)),
      listBannedMembers,
    });
    expect(await screen.findByText("Bob")).toBeInTheDocument();
    await openManage();
    expect(await screen.findByLabelText("Room name")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Banned/ })).toBeNull();
    expect(listBannedMembers).not.toHaveBeenCalled();
  });
});

describe("RoomInfoPanel audit section", () => {
  it("offers the audit log to an admin, collapsed (no fetch until opened)", async () => {
    const getAuditLog = vi.fn().mockResolvedValue({ items: [] });
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getAuditLog,
    });
    await openManage();
    expect(await screen.findByRole("button", { name: /audit log/i })).toBeInTheDocument();
    // Collapsed → not fetched yet.
    expect(getAuditLog).not.toHaveBeenCalled();
  });

  it("fetches and shows entries when the admin opens the audit log", async () => {
    const getAuditLog = vi.fn().mockResolvedValue({
      items: [
        {
          ts: "2026-06-25T00:00:00.000Z",
          version: 1,
          requestId: "r1",
          actor: { userId: "@admin:agency.gov", deviceId: "DEV1" },
          action: "ban_member",
          result: "success",
          sessionId: "s1",
          prevHash: "sha256:0",
          target: { roomId: "!r:agency.gov", userId: "@bob:agency.gov" },
        },
      ],
    });
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getAuditLog,
    });
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: /audit log/i }));
    expect(await screen.findByText(/Banned a member/)).toBeInTheDocument();
    expect(getAuditLog).toHaveBeenCalledWith("!r:agency.gov", null, expect.any(Number));
  });

  it("does not offer the audit log to a non-admin", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [member({ userId: "@bob:agency.gov", displayName: "Bob" })],
      }),
      getPowerLevels: () => Promise.resolve(powerLevels(50)),
    });
    await openManage();
    expect(await screen.findByLabelText("Room name")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /audit log/i })).toBeNull();
  });
});

describe("RoomInfoPanel invite people", () => {
  const noMembers = { listMembers: vi.fn().mockResolvedValue({ items: [] }) };

  it("offers the invite affordance to anyone who meets the room's invite level", async () => {
    // Matrix's default invite level is 0, so an ordinary member of an
    // unconfigured room can invite — and the control has to say so.
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(0)) });
    expect(await openInvite()).toBeInTheDocument();
  });

  it("hides the invite affordance from someone below the room's invite level", async () => {
    // The homeserver would refuse this invite, and a control that always fails
    // reads as broken.
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(50, { invite: 100 })),
    });
    expect(await screen.findByRole("region", { name: "People" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Invite people" })).toBeNull();
    expect(screen.queryByLabelText("Invite by user id")).toBeNull();
  });

  it("reveals the field inline, without rebuilding the roster under it", async () => {
    renderPanel({
      listMembers: vi.fn().mockResolvedValue({
        items: [member({ userId: "@bob:agency.gov", displayName: "Bob" })],
      }),
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
    });
    const bob = await screen.findByText("Bob");
    const people = screen.getByRole("region", { name: "People" });

    const field = await openInvite();

    // Inline: the field belongs to the People section, above the roster.
    expect(people).toContainElement(field);
    expect(field.compareDocumentPosition(bob) & Node.DOCUMENT_POSITION_FOLLOWING).toBeGreaterThan(
      0,
    );
    // The roster is the SAME DOM it was — the reveal doesn't rebuild the list.
    expect(screen.getByText("Bob")).toBe(bob);
    // …and the reveal moves transform + opacity inside a box that already has
    // its height. A height animation would drag every row below it for 150ms.
    const revealed = field.closest("div.animate-in");
    expect(revealed).toHaveClass("fade-in-0", "slide-in-from-top-1", "duration-fast", "ease-out");
  });

  it("lets the field shrink to the panel instead of widening it", async () => {
    // An input's intrinsic width is about twenty characters — wider, with the
    // button beside it, than the 256px this panel gets. Without `min-w-0` it
    // refuses to shrink and the whole panel scrolls sideways.
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(0)) });

    const field = await openInvite();
    // The flex item is the people picker's wrapper; the input fills it.
    expect(field.parentElement).toHaveClass("min-w-0", "flex-1");
    expect(field).toHaveClass("w-full");
    expect(screen.getByRole("button", { name: "Invite" })).toHaveClass("shrink-0");
  });

  it("invites each id in a comma-separated list and reports the outcome per id", async () => {
    // A batch has no single outcome: one id can land while the next is refused.
    const inviteUser = vi.fn((_roomId: string, userId: string) =>
      userId === "@carol:agency.gov"
        ? Promise.reject(new Error("There is no such user."))
        : Promise.resolve(undefined),
    );
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
      inviteUser,
    });

    await userEvent.type(await openInvite(), "@bob:agency.gov, @carol:agency.gov");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));

    expect(inviteUser).toHaveBeenCalledWith("!r:agency.gov", "@bob:agency.gov");
    expect(inviteUser).toHaveBeenCalledWith("!r:agency.gov", "@carol:agency.gov");
    // The one that failed is named, with the layer's reason — not one blanket
    // "couldn't invite" that hides which id it was about.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("@carol:agency.gov");
    expect(alert).toHaveTextContent("There is no such user.");
    // …and the one that landed is confirmed rather than left ambiguous.
    expect(screen.getByText("Invited @bob:agency.gov")).toBeInTheDocument();
  });

  it("invites a repeated id once", async () => {
    // Sent twice, the second attempt comes back "already invited" — the same id
    // reported as both a success and a failure.
    const inviteUser = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
      inviteUser,
    });

    await userEvent.type(await openInvite(), "@bob:agency.gov, @bob:agency.gov");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));

    expect(inviteUser).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("Invited @bob:agency.gov")).toHaveLength(1);
  });

  it("keeps only the failed ids in the field, so a retry is one edit", async () => {
    const inviteUser = vi.fn((_roomId: string, userId: string) =>
      userId === "@carol:agency.gov"
        ? Promise.reject(new Error("There is no such user."))
        : Promise.resolve(undefined),
    );
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
      inviteUser,
    });

    const field = await openInvite();
    await userEvent.type(field, "@bob:agency.gov, @carol:agency.gov");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));

    expect(field).toHaveValue("@carol:agency.gov");
  });

  it("locks the field while a batch is in flight, so nothing typed is discarded", async () => {
    // send() rewrites this field with whatever failed. Editable during the round
    // trip, anything typed meanwhile would vanish the moment the batch returned.
    let release: (() => void) | undefined;
    const inviteUser = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
      inviteUser,
    });

    const field = await openInvite();
    await userEvent.type(field, "@bob:agency.gov");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));

    expect(field).toBeDisabled();
    release?.();
    await waitFor(() => {
      expect(field).toBeEnabled();
    });
  });

  it("clears the field when every id lands", async () => {
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
      inviteUser: vi.fn().mockResolvedValue(undefined),
    });

    const field = await openInvite();
    await userEvent.type(field, "@bob:agency.gov");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));

    expect(field).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("RoomInfoPanel who-can-invite", () => {
  const noMembers = { listMembers: vi.fn().mockResolvedValue({ items: [] }) };

  it("shows the field to someone who can rewrite the power levels", async () => {
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(100)) });
    await openManage();
    expect(await screen.findByText("Who can invite")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Anyone" })).toHaveAttribute("aria-pressed", "true");
  });

  it("hides the field from someone who cannot change it", async () => {
    // Can invite (level 0 floor) but nowhere near the bar for sending
    // m.room.power_levels — so the invite affordance shows and the manage
    // surface, which is where the policy lives, is not offered at all.
    renderPanel({ ...noMembers, getPowerLevels: () => Promise.resolve(powerLevels(0)) });
    expect(await screen.findByRole("button", { name: "Invite people" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage room" })).toBeNull();
    expect(screen.queryByText("Who can invite")).toBeNull();
  });

  it("hides the field when the CURRENT level outranks the viewer", async () => {
    // The second room-version check: a moderator may send m.room.power_levels
    // and still not be allowed to reopen an admins-only room.
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(50, { invite: 100 })),
    });
    await openManage();
    expect(await screen.findByLabelText("Room name")).toBeInTheDocument();
    expect(screen.queryByText("Who can invite")).toBeNull();
  });

  it("offers the field in a room whose state_default lets ordinary members write", async () => {
    // A hardcoded 50 hid this control from a member the homeserver would have
    // allowed. The room's own state_default is the bar.
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(0, { stateDefault: 0 })),
    });
    await openManage();
    expect(await screen.findByText("Who can invite")).toBeInTheDocument();
  });

  it("hides the field in a room whose state_default outranks the viewer", async () => {
    // …and the other direction: a moderator in a room that reserves state
    // events for admins would have been shown a control that always fails.
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(50, { stateDefault: 100 })),
    });
    expect(await screen.findByRole("button", { name: "Invite people" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage room" })).toBeNull();
  });

  it("writes nothing until Save", async () => {
    // Picking an option is an edit to the FORM. A live control made a policy
    // change — a state event, an audit entry — as cheap as a mis-click.
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      setInvitePowerLevel,
    });
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    expect(setInvitePowerLevel).not.toHaveBeenCalled();
    // The pick is visible, so the user can see what Save would commit.
    expect(screen.getByRole("button", { name: "Admins only" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(setInvitePowerLevel).toHaveBeenCalledWith("!r:agency.gov", 100);
  });

  it("sends no power-levels write when the selection didn't change", async () => {
    // Saving the name is not a policy change. A no-op write is still a real
    // state event in the room's history and a real line in its audit log.
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 50 })),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      updateRoom,
      setInvitePowerLevel,
    });
    await openManage();

    // Click the option the room is ALREADY on, then change something else.
    await userEvent.click(await screen.findByRole("button", { name: "Admins and moderators" }));
    await userEvent.type(screen.getByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(updateRoom).toHaveBeenCalledWith("!r:agency.gov", { name: "General!" });
    expect(setInvitePowerLevel).not.toHaveBeenCalled();
  });

  it("treats a pick of the level the room already has as no edit at all", async () => {
    // Otherwise the form sits dirty after it, offering to discard nothing — and
    // the stale pick would mask a later policy change by another admin.
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 50 })),
    });
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins and moderators" }));

    expect(screen.getByRole("button", { name: "Admins and moderators" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Discard" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("drops a pick the room has meanwhile moved to on its own", async () => {
    // Another admin sets the very level sitting picked in this form. Saving must
    // write nothing: the room is already there, and a write would be a no-op
    // state event that also outranks whatever they did next.
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail()),
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 0 })),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      setInvitePowerLevel,
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    act(() => {
      qc.setQueryData(QUERY_KEYS.powerLevels("!r:agency.gov"), powerLevels(100, { invite: 100 }));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    });
    expect(setInvitePowerLevel).not.toHaveBeenCalled();
  });

  it("drops a pick the room has reached, so a later change isn't masked by it", async () => {
    // 0 → the user picks 100 → another admin sets 100 → and then sets 50. A pick
    // kept past the moment it was satisfied would show "Admins only" over a room
    // that says moderators, and would be savable again out of nowhere.
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail()),
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 0 })),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      setInvitePowerLevel,
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    act(() => {
      qc.setQueryData(QUERY_KEYS.powerLevels("!r:agency.gov"), powerLevels(100, { invite: 100 }));
    });
    act(() => {
      qc.setQueryData(QUERY_KEYS.powerLevels("!r:agency.gov"), powerLevels(100, { invite: 50 }));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Admins and moderators" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });
    expect(screen.getByRole("button", { name: "Admins only" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(setInvitePowerLevel).not.toHaveBeenCalled();
  });

  it("retires a pick for good once the room's policy has moved under it", async () => {
    // Hiding it is not enough: a room that wanders away and back (0 → 50 → 0)
    // would light the old choice up again and offer to save it, with the user
    // never having touched the control since.
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail()),
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 0 })),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      setInvitePowerLevel,
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    act(() => {
      qc.setQueryData(QUERY_KEYS.powerLevels("!r:agency.gov"), powerLevels(100, { invite: 50 }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Admins and moderators" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });
    // …and back to where the pick was made.
    act(() => {
      qc.setQueryData(QUERY_KEYS.powerLevels("!r:agency.gov"), powerLevels(100, { invite: 0 }));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Anyone" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });
    expect(screen.getByRole("button", { name: "Admins only" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(setInvitePowerLevel).not.toHaveBeenCalled();
  });

  it("discards a selection like any other field", async () => {
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      setInvitePowerLevel,
    });
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));

    // Back to what the room says, and nothing was written.
    expect(screen.getByRole("button", { name: "Anyone" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(setInvitePowerLevel).not.toHaveBeenCalled();
  });

  it("offers only the levels within the viewer's own", async () => {
    // Offering "Admins only" to a moderator would offer a write the room
    // refuses: the new value may not outrank the sender.
    renderPanel({
      ...noMembers,
      getPowerLevels: () =>
        Promise.resolve(powerLevels(50, { events: { "m.room.power_levels": 50 } })),
    });
    await openManage();
    expect(await screen.findByRole("button", { name: "Anyone" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Admins and moderators" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Admins only" })).toBeNull();
  });

  it("takes one commit at a time, so two policy writes can't race", async () => {
    // Each write is a read-modify-write of the room's power levels. Two in
    // flight can be applied in either order, letting the FIRST win — so the room
    // would settle on a policy the user had already moved on from.
    let release: (() => void) | undefined;
    const setInvitePowerLevel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      setInvitePowerLevel,
    });
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    // The commit is in flight, so the form refuses another one — including the
    // Enter-key submit, which is a disabled button's business too.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    release?.();
    await waitFor(() => {
      expect(setInvitePowerLevel).toHaveBeenCalledTimes(1);
    });
  });

  it("locks the fields while a commit is in flight, so nothing typed meanwhile is lost", async () => {
    // The same rule the invite field follows. Left live, an edit made during the
    // round trip races the answer to the one that was sent: a policy chosen
    // meanwhile is tagged against a level the accepted write is about to
    // replace, and a name typed back to its old value looks untouched to the
    // refresh that follows. Both end as a change the user made and the form
    // quietly dropped.
    let release: (() => void) | undefined;
    const setInvitePowerLevel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 0 })),
      setInvitePowerLevel,
    });
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(screen.getByLabelText("Room name")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Admins and moderators" })).toBeDisabled();

    release?.();
    await waitFor(() => {
      expect(screen.getByLabelText("Room name")).toBeEnabled();
    });
    expect(screen.getByRole("button", { name: "Admins and moderators" })).toBeEnabled();
  });

  it("keeps the field on the room's value rather than the one just written", async () => {
    // sendStateEvent does not update the SDK's local room state, so the layer
    // still reports the OLD level until sync lands. The field reports what the
    // room reports — never a value the room has not confirmed, and never one
    // that could overwrite a concurrent change by another admin.
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 0 })),
      setInvitePowerLevel,
    });
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(setInvitePowerLevel).toHaveBeenCalledWith("!r:agency.gov", 100);
    expect(await screen.findByText("Saved who can invite.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Anyone" })).toHaveAttribute("aria-pressed", "true");
  });

  it("does not wedge when the reported level never moves", async () => {
    // Every "has the room caught up?" tracker waits for the reported level to
    // change — and another admin restoring the previous value means it never
    // does. That wedged the old control on "Saving…", refusing every later click.
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      ...noMembers,
      // The room keeps answering 0, whatever is written.
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 0 })),
      setInvitePowerLevel,
    });
    await openManage();

    await userEvent.click(await screen.findByRole("button", { name: "Admins only" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved who can invite.");

    // …and the field still works.
    await userEvent.click(screen.getByRole("button", { name: "Admins and moderators" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(setInvitePowerLevel).toHaveBeenLastCalledWith("!r:agency.gov", 50);
  });

  it("reports each half of a Save on its own, and keeps the refused one selected", async () => {
    // Two state events under two different power levels: the homeserver can
    // accept one and refuse the other. One blanket "Couldn't save" would claim
    // the rename never landed and send the user back to redo it.
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    const setInvitePowerLevel = vi.fn().mockRejectedValue(new Error("You don't have permission."));
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      updateRoom,
      setInvitePowerLevel,
    });
    await openManage();

    await userEvent.type(await screen.findByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Admins only" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(updateRoom).toHaveBeenCalledWith("!r:agency.gov", { name: "General!" });
    expect(await screen.findByText("Saved the room settings.")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("You don't have permission.");
    // The refused half is still selected, so the retry is one click.
    expect(screen.getByRole("button", { name: "Admins only" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("does not re-send the settings that already landed when the retry is the policy's", async () => {
    // The room's data lags an accepted write, so `hasChanges` still says
    // "changed" — and the retry would rewrite a name the homeserver already
    // took, costing a second state event and a chance to step on another
    // admin's edit in the window.
    const updateRoom = vi.fn().mockResolvedValue(undefined);
    const setInvitePowerLevel = vi.fn().mockRejectedValue(new Error("You don't have permission."));
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100)),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      updateRoom,
      setInvitePowerLevel,
    });
    await openManage();

    await userEvent.type(await screen.findByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Admins only" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved the room settings.");

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(setInvitePowerLevel).toHaveBeenCalledTimes(2);
    });
    expect(updateRoom).toHaveBeenCalledTimes(1);
  });

  it("does not write a policy the room moved on from while the save was running", async () => {
    // The policy write queues behind the settings one, and that round trip is
    // long enough for another admin to move the policy. Sending the level
    // captured at submit would overwrite a change the user never saw — and by
    // then cannot see, because the draft is already retired on screen.
    let release: (() => void) | undefined;
    const updateRoom = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const setInvitePowerLevel = vi.fn().mockResolvedValue(undefined);
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail({ name: "General" })),
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 0 })),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      updateRoom,
      setInvitePowerLevel,
    } as unknown as MatrixDataLayer;
    render(
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId="!r:agency.gov" />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>,
    );
    await openManage();

    await userEvent.type(await screen.findByLabelText("Room name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Admins only" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    // Someone else moves the policy while the settings write is still out.
    act(() => {
      qc.setQueryData(QUERY_KEYS.powerLevels("!r:agency.gov"), powerLevels(100, { invite: 50 }));
    });
    release?.();

    expect(await screen.findByText(/someone else changed it/i)).toBeInTheDocument();
    expect(setInvitePowerLevel).not.toHaveBeenCalled();
    // The room's own value is what the field shows, so the user can see what
    // they are choosing against.
    expect(screen.getByRole("button", { name: "Admins and moderators" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // …and the half that did land still says so.
    expect(screen.getByText("Saved the room settings.")).toBeInTheDocument();
  });

  it("reports a custom stored level instead of rounding it into an option", async () => {
    // 25 is a level another client can set. Rounding it down to "Anyone" would
    // show a policy this room does not have — and Save would rewrite it silently.
    renderPanel({
      ...noMembers,
      getPowerLevels: () => Promise.resolve(powerLevels(100, { invite: 25 })),
    });
    await openManage();

    expect(await screen.findByText(/Set to level 25/)).toBeInTheDocument();
    for (const label of ["Admins only", "Admins and moderators", "Anyone"]) {
      expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-pressed", "false");
    }
  });
});

describe("RoomInfoPanel invite state is room-scoped", () => {
  it("drops one room's invite state when the panel is pointed at another", async () => {
    // The manage console renders this same panel for whichever room is selected,
    // and `useAllMembers` has already cached power levels for every room in the
    // list — so the second room's data is there on the first render and the
    // section never unmounts on its own. Without a per-room key the instance
    // survives the switch, and the previous room's failures (and half-typed
    // ids) read as this room's.
    const inviteUser = vi.fn().mockRejectedValue(new Error("There is no such user."));
    const qc = createQueryClient();
    qc.setQueryData(QUERY_KEYS.powerLevels("!a:agency.gov"), powerLevels(0));
    qc.setQueryData(QUERY_KEYS.powerLevels("!b:agency.gov"), powerLevels(0));
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail()),
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
      listMembers: vi.fn().mockResolvedValue({ items: [] }),
      inviteUser,
    } as unknown as MatrixDataLayer;
    const tree = (roomId: string) => (
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId={roomId} />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(tree("!a:agency.gov"));

    await userEvent.type(await openInvite(), "@carol:agency.gov");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("@carol:agency.gov");

    rerender(tree("!b:agency.gov"));

    // The whole invite section is new: no stale failures, and the field it
    // reveals is empty rather than carrying the other room's ids.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText("Invite by user id")).toBeNull();
    expect(await openInvite()).toHaveValue("");
  });

  it("drops one room's people filter when the panel is pointed at another", async () => {
    // Same hazard, same fix: a filter typed for one room would silently hide
    // most of the next one's roster.
    const qc = createQueryClient();
    const layer = {
      currentSession: () => Promise.resolve(ME),
      getRoom: () => Promise.resolve(roomDetail()),
      getPowerLevels: () => Promise.resolve(powerLevels(0)),
      listMembers: (roomId: string) =>
        Promise.resolve({
          items: Array.from({ length: 13 }, (_, i) =>
            member({
              userId: `@u${String(i)}:agency.gov`,
              displayName: roomId === "!a:agency.gov" ? `Alpha ${String(i)}` : `Bravo ${String(i)}`,
            }),
          ),
        }),
    } as unknown as MatrixDataLayer;
    const tree = (roomId: string) => (
      <QueryClientProvider client={qc}>
        <ConfigProvider config={DEFAULT_CONFIG}>
          <DataLayerProvider dataLayer={layer}>
            <RoomInfoPanel roomId={roomId} />
          </DataLayerProvider>
        </ConfigProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(tree("!a:agency.gov"));

    await userEvent.type(await screen.findByLabelText("Filter people"), "Alpha 1");
    expect(screen.queryByText("Alpha 2")).toBeNull();

    rerender(tree("!b:agency.gov"));

    expect(await screen.findByText("Bravo 2")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter people")).toHaveValue("");
  });
});
