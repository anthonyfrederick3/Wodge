import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { App } from "../../App";
import { RoomView } from "./RoomView";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
// The timeline is virtualized; jsdom has no layout, so @tanstack/react-virtual is
// aliased to a render-all double (vite.config test.alias) whose scrollToIndex is a
// spy — that's what the scroll/jump assertions target now (not scrollIntoView).
import { scrollToIndexSpy } from "../../test-utils/react-virtual-mock";
import { at } from "../../test-utils/at";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const GENERAL: RoomDetailDTO = {
  id: "!general:agency.gov",
  name: "general",
  memberCount: 12,
  topic: "Org-wide chat",
  unread: { total: 0, highlight: 0, notification: 0 },
  isDm: false,
  isSpace: false,
  encryption: { kind: "off" },
  powerLevel: 0,
  lastActivityTs: 1_700_000_000_000,
  joinRule: "public",
  historyVisibility: "shared",
  spaceIds: [],
};

const EVENT_FIRST: EventDTO = {
  id: "$1",
  roomId: GENERAL.id,
  senderId: "@bob:agency.gov",
  senderDisplayName: "Bob",
  ts: 1_700_000_000_000,
  content: { kind: "text", plain: "Welcome to the team" },
  reactions: [],
  status: "sent",
};

const EVENT_SECOND: EventDTO = {
  id: "$2",
  roomId: GENERAL.id,
  senderId: "@alice:agency.gov",
  senderDisplayName: "Alice",
  ts: 1_700_000_001_000,
  content: { kind: "text", plain: "Thanks!" },
  reactions: [],
  status: "sent",
};

function buildLayer(): InMemoryDataLayer {
  const layer = new InMemoryDataLayer({
    session: SESSION,
    rooms: [GENERAL],
    timelines: { [GENERAL.id]: [EVENT_FIRST, EVENT_SECOND] },
    members: {
      [GENERAL.id]: [
        {
          userId: "@alice:agency.gov",
          displayName: "Alice",
          powerLevel: 100,
          role: "admin",
          presence: "online",
        },
        {
          userId: "@bob:agency.gov",
          displayName: "Bob",
          powerLevel: 0,
          role: "member",
          presence: "offline",
        },
      ],
    },
  });
  return layer;
}

/**
 * Open the "general" room from a fresh render. On Home the Rooms section is
 * visible alongside Direct messages, so the room can be opened directly.
 */
async function openGeneral(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(await screen.findByRole("button", { name: /general/i }));
}

describe("RoomView via App", () => {
  it("opens the room view when a room row is clicked", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    // Wait for the room list to render, then open the room.
    await openGeneral(user);

    // Room view header surfaces the room name and member count. Scope to the
    // room pane: the rail's room row also shows a member count.
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2, name: /^general$/i })).toBeInTheDocument();
    });
    const pane = screen.getByRole("region", { name: /^general$/i });
    expect(within(pane).getByText(/12 members/i)).toBeInTheDocument();
    // The topic moved out of the header into the Room info panel.
    expect(within(pane).queryByText(/org-wide chat/i)).toBeNull();
    // Unencrypted room → no lock indicator.
    expect(within(pane).queryByRole("img", { name: /end-to-end encrypted/i })).toBeNull();
  });

  it("marks an encrypted room with a lock + 'End-to-end encrypted' in the header", async () => {
    const user = userEvent.setup();
    const encrypted: RoomDetailDTO = {
      ...GENERAL,
      encryption: { kind: "e2ee", algorithm: "m.megolm.v1.aes-sha2" },
    };
    renderWithProviders(<App />, {
      dataLayer: new InMemoryDataLayer({
        session: SESSION,
        rooms: [encrypted],
        timelines: { [encrypted.id]: [] },
      }),
    });
    await openGeneral(user);

    const heading = await screen.findByRole("heading", { level: 2, name: /general/i });
    expect(within(heading).getByRole("img", { name: /end-to-end encrypted/i })).toBeInTheDocument();
    expect(await screen.findByText(/· end-to-end encrypted/i)).toBeInTheDocument();
  });

  it("renders timeline events as message bubbles in chronological order", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);

    await waitFor(() => {
      expect(screen.getByText("Welcome to the team")).toBeInTheDocument();
    });
    expect(screen.getByText("Thanks!")).toBeInTheDocument();

    // Bubbles render the sender's display name.
    expect(screen.getByText("Bob")).toBeInTheDocument();
    // Alice appears both in the signed-in header and the bubble; we just
    // assert at least one occurrence (the bubble) is in the document.
    expect(screen.getAllByText("Alice").length).toBeGreaterThan(0);
  });

  it("returns to the room list when Back is clicked", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2, name: /^general$/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /back to room list/i }));

    // No room selected → the main pane returns to the placeholder.
    await waitFor(() => {
      expect(screen.getByText(/select a conversation/i)).toBeInTheDocument();
    });
    // The room view header is gone.
    expect(screen.queryByRole("heading", { level: 2, name: /^general$/i })).toBeNull();
  });

  it("shows the no-messages placeholder when the room has no timeline events", async () => {
    const layer = new InMemoryDataLayer({
      session: SESSION,
      rooms: [GENERAL],
      timelines: { [GENERAL.id]: [] },
    });
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);

    await waitFor(() => {
      expect(screen.getByText(/no messages yet/i)).toBeInTheDocument();
    });
  });

  it("shows the redacted placeholder for redacted messages", async () => {
    const redacted: EventDTO = {
      id: "$r",
      roomId: GENERAL.id,
      senderId: "@bob:agency.gov",
      senderDisplayName: "Bob",
      ts: 1_700_000_002_000,
      content: { kind: "redacted", reason: "spam" },
      reactions: [],
      status: "sent",
    };
    const layer = new InMemoryDataLayer({
      session: SESSION,
      rooms: [GENERAL],
      timelines: { [GENERAL.id]: [redacted] },
    });
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);

    await waitFor(() => {
      expect(screen.getByText(/message deleted \(spam\)/i)).toBeInTheDocument();
    });
  });

  it("sends a message via the composer, clears the input, AND renders the message in the timeline", async () => {
    // Coverage for the data-layer ↔ cache contract: sendMessage must emit
    // timeline.event so the central router invalidates
    // QUERY_KEYS.timeline(roomId), useTimeline refetches, and the new
    // message appears in the UI. A previous version of this test
    // asserted only against the data layer directly, which let a
    // missing emit slip through (timeline staleTime is Infinity, so
    // nothing else would trigger a refetch).
    const user = userEvent.setup();
    const { dataLayer } = renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    const textbox = await screen.findByRole("textbox", { name: "Message" });
    await user.type(textbox, "hello room");
    await user.click(screen.getByRole("button", { name: /^send$/i }));

    // Input clears…
    await waitFor(() => {
      expect((textbox as HTMLTextAreaElement).value).toBe("");
    });
    // …and the message renders in the timeline (this is what closes the
    // contract loop: emit → invalidate → refetch → DOM).
    await waitFor(() => {
      expect(screen.getByText("hello room")).toBeInTheDocument();
    });

    // Belt-and-suspenders: the data layer also recorded it with the right
    // sender.
    const tl = await dataLayer.getTimeline(GENERAL.id, null, 50);
    const sent = tl.events.find(
      (e) => e.content.kind === "text" && e.content.plain === "hello room",
    );
    expect(sent).toBeDefined();
    expect(sent?.senderId).toBe(SESSION.userId);
  });

  it("sends on Enter and inserts a newline on Shift+Enter", async () => {
    const user = userEvent.setup();
    const { dataLayer } = renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    // findByRole returns HTMLElement; the .value reads below need the
    // textarea type. ESLint's type narrowing sees the cast as redundant
    // because RTL augments the return type at runtime, but the
    // production `tsc -b` step is stricter and demands it.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const textbox = (await screen.findByRole("textbox", {
      name: "Message",
    })) as HTMLTextAreaElement;

    // Shift+Enter inserts a newline, doesn't send.
    await user.click(textbox);
    await user.keyboard("line one{Shift>}{Enter}{/Shift}line two");
    expect(textbox.value).toBe("line one\nline two");

    // Plain Enter sends.
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(textbox.value).toBe("");
    });
    const tl = await dataLayer.getTimeline(GENERAL.id, null, 50);
    const sent = tl.events.find(
      (e) => e.content.kind === "text" && e.content.plain.includes("line two"),
    );
    expect(sent).toBeDefined();
  });

  it("disables the Send button while the input is empty or whitespace", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    const send = await screen.findByRole("button", { name: /^send$/i });
    expect(send).toBeDisabled();

    const textbox = screen.getByRole("textbox", { name: "Message" });
    await user.type(textbox, "   ");
    expect(send).toBeDisabled();

    await user.type(textbox, "real text");
    expect(send).not.toBeDisabled();
  });

  it("renders every message uniformly left-aligned with its sender's name", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    await screen.findByText("Welcome to the team");

    // EVENT_FIRST is from Bob; EVENT_SECOND is from Alice (== SESSION).
    const otherRow = screen.getByText("Welcome to the team").closest("li");
    const ownRow = screen.getByText("Thanks!").closest("li");
    expect(otherRow).not.toBeNull();
    expect(ownRow).not.toBeNull();

    // No own/other side-alignment — both rows are the same left-aligned layout.
    expect(ownRow?.className).not.toMatch(/items-end/);
    expect(otherRow?.className).not.toMatch(/items-end/);

    // Both rows label their sender (own messages now show the name too).
    expect(otherRow?.textContent).toContain("Bob");
    expect(ownRow?.textContent).toContain("Alice");
  });

  it("clicking Edit on an own message puts the composer into edit mode, prefilled", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    await screen.findByText("Thanks!");

    // Edit lives in the ⋯ menu. Every text message has a ⋯ (for Copy), so scope
    // to the own message's bubble (Alice's "Thanks!").
    const ownBubble = screen.getByText("Thanks!").closest("li");
    if (!ownBubble) throw new Error("own bubble not found");
    await user.click(within(ownBubble).getByRole("button", { name: /more actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /edit/i }));

    expect(screen.getByText(/editing message/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Message")).toHaveValue("Thanks!");

    // Cancel exits edit mode.
    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(screen.queryByText(/editing message/i)).toBeNull();
  });

  it("opens the room-info panel (description + members) from the room-actions menu", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    await screen.findByRole("heading", { level: 2, name: /^general$/i });

    // Panel is closed initially.
    expect(screen.queryByRole("complementary", { name: /room information/i })).toBeNull();

    // Open it from the ⋯ room-actions menu.
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /room info/i }));

    const panel = await screen.findByRole("complementary", { name: /room information/i });
    // The room's description (topic) now lives here, not in the header.
    expect(within(panel).getByText(/org-wide chat/i)).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: /Admins · 1/ })).toBeInTheDocument();
    expect(within(panel).getByText("Alice")).toBeInTheDocument();
    expect(within(panel).getByText("Bob")).toBeInTheDocument();

    // Close it via the panel's own button.
    await user.click(within(panel).getByRole("button", { name: /close room info/i }));
    expect(screen.queryByRole("complementary", { name: /room information/i })).toBeNull();
  });

  it("toggles the room-info panel closed from the menu when it is already open", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    await screen.findByRole("heading", { level: 2, name: /^general$/i });

    // Open via the menu.
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /^room info$/i }));
    await screen.findByRole("complementary", { name: /room information/i });

    // Re-open the menu — the item now reads "Hide room info" — and close it.
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /hide room info/i }));
    expect(screen.queryByRole("complementary", { name: /room information/i })).toBeNull();
  });

  it("loads older messages on demand, growing the window", async () => {
    const user = userEvent.setup();
    const many: EventDTO[] = Array.from({ length: 60 }, (_, i) => ({
      id: `$m${String(i)}`,
      roomId: GENERAL.id,
      senderId: "@bob:agency.gov",
      senderDisplayName: "Bob",
      ts: 1_700_000_000_000 + i * 1000,
      content: { kind: "text", plain: `msg ${String(i)}` },
      reactions: [],
      status: "sent",
    }));
    const layer = new InMemoryDataLayer({
      session: SESSION,
      rooms: [GENERAL],
      timelines: { [GENERAL.id]: many },
    });
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);

    // The latest page (50) shows the newest message but not the oldest.
    await screen.findByText("msg 59");
    expect(screen.queryByText("msg 0")).toBeNull();

    // Loading older grows the window so the oldest message appears.
    await user.click(screen.getByRole("button", { name: /load older messages/i }));
    await screen.findByText("msg 0");

    // Window is fully grown — no more to load.
    expect(screen.queryByRole("button", { name: /load older messages/i })).toBeNull();
  });

  it("marks the room read (up to the newest message) when opened", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    const markRead = vi.spyOn(layer, "markRead");
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByText("Thanks!");

    // EVENT_SECOND ("$2") is the newest delivered message.
    await waitFor(() => {
      expect(markRead).toHaveBeenCalledWith(GENERAL.id, "$2", { receiptType: "read" });
    });
  });

  it("does not mark read while the tab is hidden, then does on becoming visible", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      const user = userEvent.setup();
      const layer = buildLayer();
      const markRead = vi.spyOn(layer, "markRead");
      renderWithProviders(<App />, { dataLayer: layer });

      await openGeneral(user);
      await screen.findByText("Thanks!");
      // Hidden tab: opening shouldn't clear unreads.
      expect(markRead).not.toHaveBeenCalled();

      // Returning to the tab marks read up to the newest message.
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => {
        expect(markRead).toHaveBeenCalledWith(GENERAL.id, "$2", { receiptType: "read" });
      });
    } finally {
      visibility.mockRestore();
    }
  });

  it("stops advancing read state once the user scrolls up (away from the bottom)", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    const markRead = vi.spyOn(layer, "markRead");
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByText("Thanks!");
    // Opened at the bottom → marked read once.
    await waitFor(() => {
      expect(markRead).toHaveBeenCalledWith(GENERAL.id, "$2", { receiptType: "read" });
    });
    markRead.mockClear();

    // Simulate the user scrolling up: the timeline container reports it's well
    // above the bottom.
    const region = screen.getByRole("region", { name: /^general$/i });
    const container = within(region).getByTestId("timeline-scroll");
    Object.defineProperty(container, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 100, configurable: true });
    container.scrollTop = 0;
    fireEvent.scroll(container);

    // While scrolled up, a tab refocus must NOT advance the read marker.
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(markRead).not.toHaveBeenCalled();
  });

  it("offers a 'since you left' catch-up jump and jumps to the first unread on click", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    // Read up to $1 before opening → $2 is unread ("since you left").
    await layer.markRead(GENERAL.id, "$1");
    renderWithProviders(<App />, { dataLayer: layer });
    await openGeneral(user);

    const jump = await screen.findByRole("button", {
      name: /1 new message since you left/i,
    });
    scrollToIndexSpy.mockClear();
    await user.click(jump);

    // Jumped to the first unread message (by INDEX — the row may be windowed out of
    // the DOM), and the prompt retires.
    expect(scrollToIndexSpy).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /since you left/i })).toBeNull();
  });

  it("groups consecutive messages from the same sender (one header for the run)", async () => {
    const user = userEvent.setup();
    const mk = (id: string, ts: number, plain: string): EventDTO => ({
      id,
      roomId: GENERAL.id,
      senderId: "@bob:agency.gov",
      senderDisplayName: "Bob",
      ts,
      content: { kind: "text", plain },
      reactions: [],
      status: "sent",
    });
    const layer = new InMemoryDataLayer({
      session: SESSION,
      rooms: [GENERAL],
      timelines: {
        [GENERAL.id]: [mk("$a", 1000, "first"), mk("$b", 2000, "second"), mk("$c", 3000, "third")],
      },
    });
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByText("first");

    const pane = screen.getByRole("region", { name: /^general$/i });
    // Three messages from Bob in one run → his name + an always-visible
    // timestamp render once (continuations' times are hover-only in the gutter).
    expect(within(pane).getAllByText("Bob")).toHaveLength(1);
    expect(pane.querySelectorAll("time:not(.hidden)")).toHaveLength(1);
  });

  it("does NOT group a message under a preceding membership notice from the same sender", async () => {
    const user = userEvent.setup();
    const layer = new InMemoryDataLayer({
      session: SESSION,
      rooms: [GENERAL],
      timelines: {
        [GENERAL.id]: [
          {
            id: "$join",
            roomId: GENERAL.id,
            senderId: "@bob:agency.gov",
            senderDisplayName: "Bob",
            ts: 1000,
            content: {
              kind: "membership",
              change: "joined",
              userId: "@bob:agency.gov",
              displayName: "Bob",
            },
            reactions: [],
            status: "sent",
          },
          {
            id: "$msg",
            roomId: GENERAL.id,
            senderId: "@bob:agency.gov",
            senderDisplayName: "Bob",
            ts: 2000,
            content: { kind: "text", plain: "first real message" },
            reactions: [],
            status: "sent",
          },
        ],
      },
    });
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByText("first real message");

    const pane = screen.getByRole("region", { name: /^general$/i });
    // The system notice renders as a centered line; the message below it must still show its OWN
    // sender header (exact "Bob"), not group headerless under the notice ("Bob joined the room").
    expect(within(pane).getByText("Bob joined the room")).toBeInTheDocument();
    expect(within(pane).getByText("Bob")).toBeInTheDocument();
  });

  it("inserts a date divider between messages from different days", async () => {
    const user = userEvent.setup();
    const day1 = new Date(2020, 0, 1, 12, 0, 0).getTime();
    const day2 = new Date(2020, 0, 2, 12, 0, 0).getTime();
    const mk = (id: string, ts: number, plain: string): EventDTO => ({
      id,
      roomId: GENERAL.id,
      senderId: "@bob:agency.gov",
      senderDisplayName: "Bob",
      ts,
      content: { kind: "text", plain },
      reactions: [],
      status: "sent",
    });
    const layer = new InMemoryDataLayer({
      session: SESSION,
      rooms: [GENERAL],
      timelines: { [GENERAL.id]: [mk("$d1", day1, "earlier"), mk("$d2", day2, "later")] },
    });
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByText("later");

    const pane = screen.getByRole("region", { name: /^general$/i });
    // One divider at the top of each day → two for two distinct days.
    const dividers = within(pane).getAllByRole("separator");
    expect(dividers).toHaveLength(2);
    // The second day's divider precedes the "later" message.
    const later = screen.getByText("later");
    expect(at(dividers, 1).compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("uses a single date divider when all messages are on the same day", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    await screen.findByText("Thanks!");

    const pane = screen.getByRole("region", { name: /^general$/i });
    // GENERAL's two seed messages share a day → just the top divider.
    expect(within(pane).getAllByRole("separator")).toHaveLength(1);
  });

  it("renders a 'New messages' divider above the first unread message", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    await layer.markRead(GENERAL.id, "$1"); // $2 ("Thanks!") is unread
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);

    const divider = await screen.findByText("New messages");
    const firstUnread = screen.getByText("Thanks!");
    // The divider sits before the first unread message in the DOM.
    expect(divider.compareDocumentPosition(firstUnread) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("renders no 'New messages' divider when the room is fully read", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    await layer.markRead(GENERAL.id, "$2"); // caught up to the latest
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByText("Thanks!");
    expect(screen.queryByText("New messages")).toBeNull();
  });

  it("does not show the catch-up prompt for your own just-sent message", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    // Enter fully caught up (read up to the latest message).
    await layer.markRead(GENERAL.id, "$2");
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByText("Thanks!");
    expect(screen.queryByRole("button", { name: /since you left/i })).toBeNull();

    // Sending a message must not arm the "since you left" prompt.
    const textbox = await screen.findByRole("textbox", { name: "Message" });
    await user.type(textbox, "hello there");
    await user.click(screen.getByRole("button", { name: /^send$/i }));
    await screen.findByText("hello there");

    expect(screen.queryByRole("button", { name: /since you left/i })).toBeNull();
  });

  it("scrolls to the latest message when a room opens", async () => {
    const user = userEvent.setup();
    scrollToIndexSpy.mockClear();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    await screen.findByText("Thanks!");

    // Initial land-at-bottom scrolls the newest row fully into view (virtualizer-backed).
    await waitFor(() => {
      expect(scrollToIndexSpy).toHaveBeenCalled();
    });
  });

  it("leaves the room after confirm and returns to the list", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    const leaveRoom = vi.spyOn(layer, "leaveRoom");
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByRole("heading", { level: 2, name: /^general$/i });

    // Leave lives in the ⋯ menu; selecting it opens a two-step confirm.
    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /leave room/i }));
    await user.click(screen.getByRole("button", { name: /confirm leave/i }));

    await waitFor(() => {
      expect(leaveRoom).toHaveBeenCalledWith(GENERAL.id);
    });
    // Back at the conversation list: no room open, so the placeholder shows.
    expect(await screen.findByText(/select a conversation/i)).toBeInTheDocument();
  });

  it("Cancel dismisses the leave confirm without leaving", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    const leaveRoom = vi.spyOn(layer, "leaveRoom");
    renderWithProviders(<App />, { dataLayer: layer });

    await openGeneral(user);
    await screen.findByRole("heading", { level: 2, name: /^general$/i });

    await user.click(screen.getByRole("button", { name: /room actions/i }));
    await user.click(await screen.findByRole("menuitem", { name: /leave room/i }));
    await user.click(screen.getByRole("button", { name: /cancel/i }));

    expect(leaveRoom).not.toHaveBeenCalled();
    // Back to the ⋯ menu (the confirm bar is gone).
    expect(screen.getByRole("button", { name: /room actions/i })).toBeInTheDocument();
  });

  it("searches messages from the header icon and closes on selecting a result", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { dataLayer: buildLayer() });

    await openGeneral(user);
    await screen.findByRole("heading", { level: 2, name: /^general$/i });

    // The header search icon opens the in-room search overlay.
    await user.click(screen.getByRole("button", { name: /search messages/i }));
    const box = await screen.findByRole("searchbox", { name: /search messages/i });
    await user.type(box, "Welcome");

    // The matching message (EVENT_FIRST) shows in the results; selecting it
    // closes the search overlay.
    await user.click(await screen.findByRole("button", { name: /welcome to the team/i }));
    expect(screen.queryByRole("searchbox", { name: /search messages/i })).toBeNull();
  });
});

describe("RoomView jump-to-event (from global search)", () => {
  it("signals onJumped once the target event is in the loaded timeline", async () => {
    const onJumped = vi.fn();
    renderWithProviders(
      <RoomView roomId={GENERAL.id} onBack={vi.fn()} jumpToEventId="$1" onJumped={onJumped} />,
      { dataLayer: buildLayer() },
    );
    // The timeline loads $1/$2; once $1 is present, RoomView scrolls + clears.
    await waitFor(() => {
      expect(onJumped).toHaveBeenCalled();
    });
  });

  it("does not signal onJumped when the target isn't in the loaded window", async () => {
    const onJumped = vi.fn();
    renderWithProviders(
      <RoomView
        roomId={GENERAL.id}
        onBack={vi.fn()}
        jumpToEventId="$missing"
        onJumped={onJumped}
      />,
      { dataLayer: buildLayer() },
    );
    // Let the timeline finish loading, then confirm no jump fired.
    await screen.findByText("Welcome to the team");
    expect(onJumped).not.toHaveBeenCalled();
  });

  it("flags the jumped-to row with a left accent bar + flash transition", async () => {
    renderWithProviders(
      <RoomView roomId={GENERAL.id} onBack={vi.fn()} jumpToEventId="$1" onJumped={vi.fn()} />,
      { dataLayer: buildLayer() },
    );
    const row = (await screen.findByText("Welcome to the team")).closest("li");
    await waitFor(() => {
      expect(row?.querySelector('span[aria-hidden="true"]')?.className).toContain("bg-primary");
    });
    // The bg flash fades over ~2s (the bar outlives it).
    expect(row).toHaveClass("duration-[2000ms]");
    // An un-jumped row carries no jump chrome.
    const other = screen.getByText("Thanks!").closest("li");
    expect(other?.querySelector('span[aria-hidden="true"]')).toBeNull();
  });
});

describe("RoomView timeline motion (dossier demo 07 / roadmap 2b)", () => {
  const EVENT_THIRD: EventDTO = {
    id: "$3",
    roomId: GENERAL.id,
    senderId: "@bob:agency.gov",
    senderDisplayName: "Bob",
    ts: 1_700_000_002_000,
    content: { kind: "text", plain: "Late-breaking news" },
    reactions: [],
    status: "sent",
  };

  /** Append an incoming event to the store and emit the live signal (a sync arrival). */
  function injectIncoming(layer: InMemoryDataLayer, ev: EventDTO): void {
    layer.seed({ timelines: { [GENERAL.id]: [EVENT_FIRST, EVENT_SECOND, ev] } });
    layer.simulate({ type: "timeline.event", roomId: GENERAL.id, event: ev });
  }

  /** Fake jsdom scroll metrics on the timeline container and fire scroll. */
  function scrollTo(scrollTop: number): void {
    const region = screen.getByRole("region", { name: /^general$/i });
    const container = within(region).getByTestId("timeline-scroll");
    Object.defineProperty(container, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 100, configurable: true });
    container.scrollTop = scrollTop;
    fireEvent.scroll(container);
  }

  it("pops in a newly arriving tail message, while the initial page renders without the pop", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    renderWithProviders(<App />, { dataLayer: layer });
    await openGeneral(user);

    // The initial page: history, not arrivals — no pop.
    const firstRow = (await screen.findByText("Welcome to the team")).closest("li");
    expect(firstRow).not.toHaveClass("animate-msg-in");

    // A live tail arrival pops in…
    act(() => {
      injectIncoming(layer, EVENT_THIRD);
    });
    const newRow = (await screen.findByText("Late-breaking news")).closest("li");
    expect(newRow).toHaveClass("animate-msg-in");
    // …and the already-shown rows stay pop-less.
    expect(screen.getByText("Welcome to the team").closest("li")).not.toHaveClass("animate-msg-in");
    expect(screen.getByText("Thanks!").closest("li")).not.toHaveClass("animate-msg-in");
  });

  it("does NOT pop messages loaded via 'Load older' (pagination is history, not arrival)", async () => {
    const user = userEvent.setup();
    const many: EventDTO[] = Array.from({ length: 60 }, (_, i) => ({
      id: `$m${String(i)}`,
      roomId: GENERAL.id,
      senderId: "@bob:agency.gov",
      senderDisplayName: "Bob",
      ts: 1_700_000_000_000 + i * 1000,
      content: { kind: "text", plain: `msg ${String(i)}` },
      reactions: [],
      status: "sent",
    }));
    const layer = new InMemoryDataLayer({
      session: SESSION,
      rooms: [GENERAL],
      timelines: { [GENERAL.id]: many },
    });
    renderWithProviders(<App />, { dataLayer: layer });
    await openGeneral(user);
    await screen.findByText("msg 59");

    await user.click(screen.getByRole("button", { name: /load older messages/i }));
    const oldest = (await screen.findByText("msg 0")).closest("li");
    expect(oldest).not.toHaveClass("animate-msg-in");
  });

  it("shows '↓ New messages' when tail events arrive while scrolled up; clicking follows to the bottom and dismisses", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    renderWithProviders(<App />, { dataLayer: layer });
    await openGeneral(user);
    await screen.findByText("Thanks!");

    scrollTo(0); // scrolled up, away from the bottom

    act(() => {
      injectIncoming(layer, EVENT_THIRD);
    });
    const pill = await screen.findByRole("button", { name: /↓ New messages/i });
    expect(pill).toHaveClass("animate-msg-in");

    scrollToIndexSpy.mockClear();
    await user.click(pill);
    expect(scrollToIndexSpy).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /↓ New messages/i })).toBeNull();
  });

  it("shows no '↓ New messages' pill for a tail arrival while already at the bottom", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    renderWithProviders(<App />, { dataLayer: layer });
    await openGeneral(user);
    await screen.findByText("Thanks!");

    act(() => {
      injectIncoming(layer, EVENT_THIRD);
    });
    await screen.findByText("Late-breaking news");
    expect(screen.queryByRole("button", { name: /↓ New messages/i })).toBeNull();
  });

  it("does not count arrivals the user was following: scroll up AFTER an at-bottom arrival shows no pill", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    renderWithProviders(<App />, { dataLayer: layer });
    await openGeneral(user);
    await screen.findByText("Thanks!");

    // Arrival while at the bottom (followed into view — already "seen")…
    act(() => {
      injectIncoming(layer, EVENT_THIRD);
    });
    await screen.findByText("Late-breaking news");

    // …then scrolling up must NOT surface the pill for it.
    scrollTo(0);
    expect(screen.queryByRole("button", { name: /↓ New messages/i })).toBeNull();
  });

  it("auto-dismisses the pill when the user scrolls back to the bottom", async () => {
    const user = userEvent.setup();
    const layer = buildLayer();
    renderWithProviders(<App />, { dataLayer: layer });
    await openGeneral(user);
    await screen.findByText("Thanks!");

    scrollTo(0);
    act(() => {
      injectIncoming(layer, EVENT_THIRD);
    });
    await screen.findByRole("button", { name: /↓ New messages/i });

    scrollTo(1000); // 1000 - 1000 - 100 ≤ threshold → at the bottom
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /↓ New messages/i })).toBeNull();
    });
  });
});

describe("RoomView — typing indicator", () => {
  it("shows the typing status line above the composer when another member types", async () => {
    const layer = buildLayer();
    const { queryClient } = renderWithProviders(<RoomView roomId={GENERAL.id} onBack={vi.fn()} />, {
      dataLayer: layer,
    });
    await screen.findByRole("heading", { level: 2, name: /^general$/i });
    // Let the typing query's initial fetch settle — invalidating an in-flight
    // query would dedupe the refetch onto the stale promise and lose the
    // simulated set.
    await waitFor(() => {
      expect(queryClient.getQueryState(["typing", GENERAL.id])?.fetchStatus).toBe("idle");
    });

    act(() => {
      layer.simulateTyping(GENERAL.id, ["@bob:agency.gov"]);
    });
    await waitFor(() => {
      // Member-list display name resolution, not the raw user id.
      expect(screen.getByRole("status")).toHaveTextContent("Bob is typing…");
    });
  });
});
