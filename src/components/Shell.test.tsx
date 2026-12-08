import { describe, it, expect, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { App } from "../App";
import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import { DataLayerError } from "../data/errors";
import { renderWithProviders } from "../test-utils/render";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
  authType: "password",
};

const GENERAL: RoomDetailDTO = {
  id: "!general:agency.gov",
  name: "general",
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
};

describe("Shell", () => {
  it("renders Home with both conversation sections and an empty-state placeholder", async () => {
    renderWithProviders(<App />, { dataLayer: new InMemoryDataLayer({ session: SESSION }) });

    // The rail is a navigation landmark; DMs and Channels show together as sections.
    expect(await screen.findByRole("navigation", { name: /conversations/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /direct messages/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Channels" })).toBeInTheDocument();

    // No conversation selected → the main pane shows the placeholder.
    expect(screen.getByText(/select a conversation/i)).toBeInTheDocument();
  });

  it("opens the Activity hub from the entry above the Home chats", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: new InMemoryDataLayer({ session: SESSION }) });
    await screen.findByRole("navigation", { name: /conversations/i });

    // The Activity entry sits above the conversation sections on Home.
    await user.click(screen.getByRole("button", { name: "Activity" }));

    // The main pane swaps the placeholder for the Activity hub (with its Git section).
    expect(screen.getByRole("heading", { name: "Activity" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Git" })).toBeInTheDocument();
    expect(screen.queryByText(/select a conversation/i)).not.toBeInTheDocument();
  });

  it("uploads a profile image via the account avatar picker", async () => {
    URL.createObjectURL = vi.fn(() => "blob:me");
    URL.revokeObjectURL = vi.fn();
    const user = userEvent.setup();
    const { container } = renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION }),
    });
    await screen.findByRole("navigation", { name: /conversations/i });

    const file = new File(["img"], "me.png", { type: "image/png" });
    await user.upload(screen.getByLabelText("Profile image"), file);

    // setProfileAvatar → session.state → session refetch → the account avatar
    // resolves to a blob (IL-4-clean), not a plain https <img>.
    await waitFor(() => {
      expect(container.querySelector('img[src="blob:me"]')).not.toBeNull();
    });
  });

  it("swaps the placeholder for the conversation when a room is opened", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });

    // Rooms are visible on Home (no tab to switch) — open it directly.
    await user.click(await screen.findByRole("button", { name: /general/i }));

    // The room pane appears; the placeholder is gone.
    expect(await screen.findByRole("region", { name: /^general$/i })).toBeInTheDocument();
    expect(screen.queryByText(/select a conversation/i)).toBeNull();
    // The rail stays mounted alongside the open conversation.
    expect(screen.getByRole("navigation", { name: /conversations/i })).toBeInTheDocument();
  });

  it("shows Direct messages and Channels together on Home, under one filter", async () => {
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });

    // Both sections render at once — the channel is visible without switching tabs.
    expect(await screen.findByRole("heading", { name: /direct messages/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Channels" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /general/i })).toBeInTheDocument();

    // One unified filter box across both sections (no per-tab filters).
    expect(screen.getByRole("searchbox", { name: /filter conversations/i })).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: /filter direct messages/i })).toBeNull();
  });

  it("collapses to one empty state when the filter matches no conversations", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });

    await user.type(
      await screen.findByRole("searchbox", { name: /filter conversations/i }),
      "zzz-no-match",
    );

    // One combined message — not a "no match" per section.
    expect(await screen.findByText(/no conversations match your filter/i)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /direct messages/i })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Rooms" })).toBeNull();
  });

  it("opens the create/join flow in a modal from + and closes it", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });

    // No dialog until the Channels section's quick-add "+" is pressed; then it
    // opens on Create.
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(await screen.findByRole("button", { name: /add channel to channels/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("textbox", { name: /channel name/i })).toBeInTheDocument();

    // Switching to the Join tab reveals the directory search inside the dialog.
    await user.click(within(dialog).getByRole("button", { name: /^join$/i }));
    expect(
      await within(dialog).findByRole("textbox", { name: /search public channels/i }),
    ).toBeInTheDocument();

    // The header ✕ closes the modal (after its brief exit animation).
    await user.click(within(dialog).getByRole("button", { name: /^close$/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("creates a space from the space rail's Add space affordance", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });

    // Space creation lives in the always-present space rail, not the room header.
    const rail = await screen.findByRole("navigation", { name: /^spaces$/i });
    await user.click(within(rail).getByRole("button", { name: /add space/i }));
    const dialog = await screen.findByRole("dialog");

    // The "Add space" modal opens on Create; name it and create.
    await user.type(within(dialog).getByRole("textbox", { name: /space name/i }), "Field Office");
    await user.click(within(dialog).getByRole("button", { name: /create space/i }));

    // Dialog closes and the new space appears in the (now-rendered) space rail.
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const spaceRail = await screen.findByRole("navigation", { name: /^spaces$/i });
    expect(within(spaceRail).getByRole("button", { name: "Field Office" })).toBeInTheDocument();

    // The space starts with a "general" channel — a real, chattable room.
    const conversations = screen.getByRole("navigation", { name: /conversations/i });
    const channel = await within(conversations).findByRole("button", { name: /^general/i });
    await user.click(channel);
    expect(await screen.findByPlaceholderText(/type a message/i)).toBeInTheDocument();
  });

  it("adds a channel from inside a space and labels it with its space on Home", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });

    const rail = await screen.findByRole("navigation", { name: /^spaces$/i });
    await user.click(within(rail).getByRole("button", { name: /add space/i }));
    const addSpace = await screen.findByRole("dialog");
    // The dialog says what a space is.
    expect(within(addSpace).getByText(/groups the channels and people/i)).toBeInTheDocument();
    await user.type(within(addSpace).getByRole("textbox", { name: /space name/i }), "Field Office");
    await user.click(within(addSpace).getByRole("button", { name: /create space/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Whoever runs the space can add a channel from inside it.
    const conversations = screen.getByRole("navigation", { name: /conversations/i });
    await user.click(await within(conversations).findByRole("button", { name: /add channel/i }));
    const addChannel = await screen.findByRole("dialog", {
      name: /add a channel to field office/i,
    });
    await user.type(within(addChannel).getByRole("textbox", { name: /channel name/i }), "ops");
    await user.click(within(addChannel).getByRole("button", { name: /create channel/i }));

    // The new channel opens, and it's in the space's list.
    expect(await screen.findByPlaceholderText(/type a message/i)).toBeInTheDocument();
    expect(await within(conversations).findByRole("button", { name: /^ops/i })).toBeInTheDocument();

    // On Home, each channel says which space it's in; one outside any space doesn't.
    await user.click(within(rail).getByRole("button", { name: "Home" }));
    expect(
      await within(conversations).findByRole("button", { name: /^ops\s*in Field Office/i }),
    ).toBeInTheDocument();
    const home = within(conversations).getAllByRole("button", { name: /^general/i });
    expect(home.map((b) => b.textContent.includes("in Field Office"))).toEqual(
      expect.arrayContaining([true, false]),
    );
  });

  it("drills into a sub-space and navigates back up via the breadcrumb", async () => {
    const user = userEvent.setup();
    const layer = new InMemoryDataLayer({ session: SESSION });
    layer.seed({
      spaces: [
        { id: "!org:agency.gov", name: "Org", childCount: 1 },
        { id: "!eng:agency.gov", name: "Engineering", childCount: 0 },
      ],
      spaceChildren: {
        "!org:agency.gov": [
          { id: "!eng:agency.gov", name: "Engineering", kind: "space", suggested: false },
        ],
      },
    });
    renderWithProviders(<App />, { dataLayer: layer });

    // Open the Org space from the far-left rail. The rail renders immediately
    // (Home + Add space), so await the space button itself, not just the rail.
    const rail = await screen.findByRole("navigation", { name: /^spaces$/i });
    await user.click(await within(rail).findByRole("button", { name: "Org" }));

    // Drill into the Engineering sub-space listed under Org.
    const subspaces = await screen.findByRole("region", { name: /sub-spaces/i });
    await user.click(within(subspaces).getByRole("button", { name: /Engineering/ }));

    // Breadcrumb now reads Org › Engineering (Org navigable, Engineering current).
    const path = await screen.findByRole("navigation", { name: /space path/i });
    expect(within(path).getByRole("button", { name: "Org" })).toBeInTheDocument();
    expect(within(path).getByText("Engineering")).toHaveAttribute("aria-current", "page");

    // Click the Org crumb to go back up; Engineering is offered as a sub-space again.
    await user.click(within(path).getByRole("button", { name: "Org" }));
    await waitFor(() => {
      expect(
        within(screen.getByRole("navigation", { name: /space path/i })).queryByRole("button", {
          name: "Org",
        }),
      ).toBeNull();
    });
    expect(
      within(await screen.findByRole("region", { name: /sub-spaces/i })).getByRole("button", {
        name: /Engineering/,
      }),
    ).toBeInTheDocument();
  });

  it("offers Manage only to a user who administers a room, and swaps in/out", async () => {
    const user = userEvent.setup();
    // A room the user administers (powerLevel >= moderator) unlocks the toggle.
    const managed: RoomDetailDTO = { ...GENERAL, powerLevel: 100 };
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [managed] }),
    });

    // Manage console lives in the account ⋯ menu now, not as a footer button.
    await user.click(await screen.findByRole("button", { name: /account menu/i }));
    await user.click(await screen.findByRole("menuitem", { name: /manage console/i }));
    // Manage mode replaces the chat shell with the console.
    expect(await screen.findByRole("heading", { name: "Manage" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: /conversations/i })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Done" }));
    // Back to the chat shell.
    expect(await screen.findByRole("navigation", { name: /conversations/i })).toBeInTheDocument();
  });

  it("hides Manage console from a user who administers nothing", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      // GENERAL has powerLevel 0 — a plain member, not a manager.
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });
    await user.click(await screen.findByRole("button", { name: /account menu/i }));
    // Sign out is always present (so the menu has loaded); Manage console is not.
    expect(await screen.findByRole("menuitem", { name: /sign out/i })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /manage console/i })).toBeNull();
  });

  it("offers Manage console to a space manager who administers no chat room", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({
        session: SESSION,
        rooms: [GENERAL], // powerLevel 0 — not a room manager
        spaces: [{ id: "!org:agency.gov", name: "Org", childCount: 0, canManage: true }],
      }),
    });
    // Space power alone unlocks the console — not just room power.
    await user.click(await screen.findByRole("button", { name: /account menu/i }));
    expect(await screen.findByRole("menuitem", { name: /manage console/i })).toBeInTheDocument();
  });

  it("offers Manage console to a server admin who administers no room/space (P1)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      // Plain member of GENERAL (powerLevel 0), no managed space — but a
      // homeserver server admin, who gets the console for the server sections.
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL], serverAdmin: true }),
    });
    await user.click(await screen.findByRole("button", { name: /account menu/i }));
    expect(await screen.findByRole("menuitem", { name: /manage console/i })).toBeInTheDocument();
  });

  it("exposes Change profile image and Sign out in the account menu", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: new InMemoryDataLayer({ session: SESSION }) });

    await user.click(await screen.findByRole("button", { name: /account menu/i }));
    expect(
      await screen.findByRole("menuitem", { name: /change profile image/i }),
    ).toBeInTheDocument();

    // Sign out is accessible from the menu and clears the session (login returns).
    await user.click(screen.getByRole("menuitem", { name: /sign out/i }));
    await waitFor(() => {
      expect(screen.queryByRole("navigation", { name: /conversations/i })).toBeNull();
    });
  });

  it("opens device management inside the Settings surface (account menu → Settings)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({
        session: SESSION,
        devices: [{ deviceId: "LAPTOP", displayName: "Laptop", verified: false }],
      }),
    });

    await user.click(await screen.findByRole("button", { name: /account menu/i }));
    await user.click(await screen.findByRole("menuitem", { name: /^settings$/i }));

    const dialog = await screen.findByRole("dialog", { name: /settings/i });
    // Current device shows; the other session is behind "show more" (compact by default).
    // findBy, not getBy: the Settings surface is a lazy chunk (see Shell.tsx), so its
    // sections mount a tick after the dialog frame appears.
    expect(await within(dialog).findByText(/this device/i)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: /show 1 other device/i }));
    expect(within(dialog).getByText("Laptop")).toBeInTheDocument();
    expect(within(dialog).getByText(/not verified/i)).toBeInTheDocument();
  });

  it("opens cross-room search from the header search icon", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });

    await user.click(await screen.findByRole("button", { name: /search all messages/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("searchbox", { name: /search messages/i })).toBeInTheDocument();
  });

  it("surfaces a pending invite in the rail and opens the room when accepted", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({
        session: SESSION,
        invites: [
          {
            roomId: "!inv:agency.gov",
            name: "Project X",
            isDm: false,
            inviterId: "@admin:agency.gov",
          },
        ],
      }),
    });

    // The invite shows above the lists regardless of the active view.
    expect(await screen.findByRole("heading", { name: /invites/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^accept$/i }));

    // Accepting joins the room and navigates into it.
    expect(await screen.findByRole("region", { name: /project x/i })).toBeInTheDocument();
  });

  it("accepting a space invite selects it and opens the suggested landing chat", async () => {
    const user = userEvent.setup();
    const landing: RoomDetailDTO = {
      ...GENERAL,
      id: "!landing:agency.gov",
      name: "FirstSpace",
      joinRule: "restricted",
      spaceIds: ["!space:agency.gov"],
    };
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({
        session: SESSION,
        rooms: [landing],
        invites: [
          {
            roomId: "!space:agency.gov",
            name: "FirstSpace",
            isDm: false,
            isSpace: true,
            inviterId: "@admin:agency.gov",
          },
        ],
        spaceChildren: {
          "!space:agency.gov": [
            { id: landing.id, name: landing.name, kind: "room", suggested: true },
          ],
        },
      }),
    });

    await user.click(await screen.findByRole("button", { name: /^accept$/i }));

    // The space appears in the rail and the actual chat surface is the
    // suggested default child room, not the timeline-less space room.
    const spaceRail = await screen.findByRole("navigation", { name: /^spaces$/i });
    expect(within(spaceRail).getByRole("button", { name: "FirstSpace" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: /^firstspace$/i })).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/type a message/i)).toBeInTheDocument();
  });

  it("scopes the rail to a space's rooms, and Home restores the views", async () => {
    const user = userEvent.setup();
    const other: RoomDetailDTO = { ...GENERAL, id: "!other:agency.gov", name: "other" };
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({
        session: SESSION,
        rooms: [GENERAL, other],
        spaces: [{ id: "!eng:agency.gov", name: "Engineering", childCount: 1 }],
        spaceChildren: {
          "!eng:agency.gov": [{ id: GENERAL.id, name: "general", kind: "room", suggested: false }],
        },
      }),
    });

    // Home: both rooms are visible under the Rooms section (no tab to switch).
    expect(await screen.findByRole("button", { name: /general/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /other/i })).toBeInTheDocument();

    // Select the space → only its rooms show, and the Home sections are gone.
    // The rail icon, not the "general · in Engineering" row.
    await user.click(screen.getByRole("button", { name: "Engineering" }));
    expect(await screen.findByRole("button", { name: /general/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /other/i })).toBeNull();
    expect(screen.queryByRole("heading", { name: /direct messages/i })).toBeNull();

    // Home restores the unified sections.
    await user.click(screen.getByRole("button", { name: /^home$/i }));
    expect(await screen.findByRole("heading", { name: /direct messages/i })).toBeInTheDocument();
  });

  it("filters the rail's room list as you type", async () => {
    const user = userEvent.setup();
    const random: RoomDetailDTO = { ...GENERAL, id: "!random:agency.gov", name: "random" };
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL, random] }),
    });

    // Both rooms show initially under the Rooms section.
    expect(await screen.findByRole("button", { name: /general/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /random/i })).toBeInTheDocument();

    await user.type(screen.getByRole("searchbox", { name: /filter conversations/i }), "rand");

    // Only the matching room remains.
    expect(screen.getByRole("button", { name: /random/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /general/i })).toBeNull();
  });

  it("collapses and re-expands the Channels section from its chevron", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });

    expect(await screen.findByRole("button", { name: /general/i })).toBeInTheDocument();

    // Collapse the Channels catch-all → the channel list is hidden, DMs stay. The
    // section title is one disclosure button (name = title, aria-expanded reflects state).
    await user.click(screen.getByRole("button", { name: "Channels", expanded: true }));
    expect(screen.queryByRole("button", { name: /general/i })).toBeNull();
    expect(screen.getByRole("heading", { name: /direct messages/i })).toBeInTheDocument();

    // Re-expand → the channel comes back.
    await user.click(screen.getByRole("button", { name: "Channels", expanded: false }));
    expect(screen.getByRole("button", { name: /general/i })).toBeInTheDocument();
  });

  it("keeps a collapsed section's matches visible while filtering", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({ session: SESSION, rooms: [GENERAL] }),
    });
    await screen.findByRole("button", { name: /general/i });

    await user.click(screen.getByRole("button", { name: "Channels", expanded: true }));
    expect(screen.queryByRole("button", { name: /general/i })).toBeNull();

    // Filtering force-expands so matches aren't hidden behind a collapsed section.
    await user.type(screen.getByRole("searchbox", { name: /filter conversations/i }), "gen");
    expect(screen.getByRole("button", { name: /general/i })).toBeInTheDocument();
  });

  it("shows the create-passphrase dialog on first run and reveals the escrow only under Advanced", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      // Crypto available but not yet bootstrapped → the passphrase dialog opens.
      dataLayer: new InMemoryDataLayer({ session: SESSION, encryption: { available: true } }),
    });

    const dialog = await screen.findByRole("dialog", { name: /create a recovery passphrase/i });

    // A weak passphrase keeps submit disabled.
    await user.type(within(dialog).getByLabelText("Recovery passphrase"), "weak");
    expect(within(dialog).getByRole("button", { name: /create passphrase/i })).toBeDisabled();

    // A strong passphrase with no/mismatched confirmation still keeps it disabled.
    await user.clear(within(dialog).getByLabelText("Recovery passphrase"));
    await user.type(
      within(dialog).getByLabelText("Recovery passphrase"),
      "correct horse battery staple vault 7",
    );
    await user.type(within(dialog).getByLabelText("Confirm recovery passphrase"), "does-not-match");
    expect(within(dialog).getByRole("button", { name: /create passphrase/i })).toBeDisabled();

    // Matching confirmation enables submit.
    await user.clear(within(dialog).getByLabelText("Confirm recovery passphrase"));
    await user.type(
      within(dialog).getByLabelText("Confirm recovery passphrase"),
      "correct horse battery staple vault 7",
    );
    await waitFor(() => {
      expect(within(dialog).getByRole("button", { name: /create passphrase/i })).toBeEnabled();
    });

    // The base58 escrow is never shown while collecting the passphrase.
    expect(within(dialog).queryByTestId("setup-recovery-key")).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: /create passphrase/i }));

    // Success view: the escrow is behind an "Advanced" disclosure, collapsed by default.
    const reveal = await within(dialog).findByRole("button", {
      name: /advanced: reveal recovery key/i,
    });
    expect(within(dialog).queryByTestId("setup-recovery-key")).toBeNull();

    await user.click(reveal);
    expect(within(dialog).getByTestId("setup-recovery-key")).toHaveTextContent("EsTa");

    // "Done" acknowledges and closes the blocking surface.
    await user.click(within(dialog).getByRole("button", { name: /^done$/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /create a recovery passphrase/i })).toBeNull();
    });
  });

  it("surfaces a retryable error when passphrase setup fails, and retrying recovers", async () => {
    const user = userEvent.setup();
    const dataLayer = new InMemoryDataLayer({ session: SESSION, encryption: { available: true } });
    vi.spyOn(dataLayer, "bootstrapEncryption")
      .mockRejectedValueOnce(DataLayerError.of("NetworkError", "boom"))
      .mockResolvedValueOnce({ recoveryKey: "EsRecoveredKey" });
    renderWithProviders(<App />, { dataLayer });

    const dialog = await screen.findByRole("dialog", { name: /create a recovery passphrase/i });
    await user.type(
      within(dialog).getByLabelText("Recovery passphrase"),
      "correct horse battery staple vault 7",
    );
    await user.type(
      within(dialog).getByLabelText("Confirm recovery passphrase"),
      "correct horse battery staple vault 7",
    );
    await user.click(await within(dialog).findByRole("button", { name: /create passphrase/i }));

    // The failure surfaces inline with a retry (the submit relabels to "Try again").
    const retry = await within(dialog).findByRole("button", { name: /try again/i });
    await user.click(retry);

    // Retry succeeds → the success view reveals the returned escrow under Advanced.
    await user.click(
      await within(dialog).findByRole("button", { name: /advanced: reveal recovery key/i }),
    );
    expect(within(dialog).getByTestId("setup-recovery-key")).toHaveTextContent("EsRecoveredKey");
  });

  it("prompts a new device to restore, and restoring closes the prompt", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, {
      // Account set up server-side, this device isn't → restore, don't bootstrap.
      dataLayer: new InMemoryDataLayer({
        session: SESSION,
        encryption: { available: true, needsRecovery: true },
      }),
    });

    const dialog = await screen.findByRole("dialog", {
      name: /restore your encrypted messages/i,
    });
    await user.type(within(dialog).getByLabelText(/recovery passphrase/i), "EsMyKey");
    await user.click(within(dialog).getByRole("button", { name: /^restore$/i }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /restore your encrypted messages/i })).toBeNull();
    });
  });

  it("does not expose the unsafe lost-code reset path from the restore prompt", async () => {
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({
        session: SESSION,
        encryption: { available: true, needsRecovery: true },
      }),
    });

    const restore = await screen.findByRole("dialog", { name: /restore your encrypted messages/i });
    expect(
      within(restore).queryByRole("button", { name: /lost your recovery passphrase/i }),
    ).toBeNull();
  });

  it("renders the window drag region + traffic-light clearance only for the macOS overlay titlebar", async () => {
    const w = window as unknown as Record<string, unknown>;
    const originalUA = navigator.userAgent;
    try {
      // Tauri on macOS → tauri.macos.conf.json's overlay titlebar applies.
      w.__TAURI_INTERNALS__ = {};
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        configurable: true,
      });

      const desktop = renderWithProviders(<App />, {
        dataLayer: new InMemoryDataLayer({ session: SESSION }),
      });
      await screen.findByRole("navigation", { name: /conversations/i });
      // The drag strip (rail top) + the conversation header are drag regions.
      expect(desktop.container.querySelectorAll("[data-tauri-drag-region]").length).toBe(2);
      desktop.unmount();

      // A plain browser keeps native chrome — no drag region, no clearance.
      delete w.__TAURI_INTERNALS__;
      Object.defineProperty(navigator, "userAgent", {
        value: originalUA,
        configurable: true,
      });
      const web = renderWithProviders(<App />, {
        dataLayer: new InMemoryDataLayer({ session: SESSION }),
      });
      await screen.findByRole("navigation", { name: /conversations/i });
      expect(web.container.querySelectorAll("[data-tauri-drag-region]").length).toBe(0);
    } finally {
      delete w.__TAURI_INTERNALS__;
      Object.defineProperty(navigator, "userAgent", {
        value: originalUA,
        configurable: true,
      });
    }
  });
});
