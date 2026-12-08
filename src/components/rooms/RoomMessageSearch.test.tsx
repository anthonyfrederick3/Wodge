import { describe, it, expect, vi } from "vitest";
import { screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import type { EventDTO } from "@chat/contracts/dtos/timeline";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { RoomMessageSearch } from "./RoomMessageSearch";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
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

function msg(id: string, plain: string, ts: number): EventDTO {
  return {
    id,
    roomId: GENERAL.id,
    senderId: "@bob:agency.gov",
    senderDisplayName: "Bob",
    ts,
    content: { kind: "text", plain },
    reactions: [],
    status: "sent",
  };
}

function layer(): InMemoryDataLayer {
  return new InMemoryDataLayer({
    session: SESSION,
    rooms: [GENERAL],
    timelines: {
      [GENERAL.id]: [msg("$1", "the budget is set", 1), msg("$2", "lunch plans", 2)],
    },
  });
}

describe("RoomMessageSearch", () => {
  it("prompts before any term is typed", () => {
    renderWithProviders(
      <RoomMessageSearch roomId={GENERAL.id} onClose={vi.fn()} onJump={vi.fn()} />,
      { dataLayer: layer() },
    );
    expect(screen.getByText(/loaded messages/i)).toBeInTheDocument();
  });

  it("shows matching messages and jumps to one when clicked", async () => {
    const user = userEvent.setup();
    const onJump = vi.fn();
    renderWithProviders(
      <RoomMessageSearch roomId={GENERAL.id} onClose={vi.fn()} onJump={onJump} />,
      { dataLayer: layer() },
    );

    await user.type(screen.getByRole("searchbox", { name: /search messages/i }), "budget");

    // Highlighting splits the snippet across nodes — match the wrapper's text.
    const snippet = (full: string) => (_content: string, el: Element | null) =>
      el?.classList.contains("line-clamp-2") === true && el.textContent === full;
    const hit = await screen.findByText(snippet("the budget is set"));
    expect(screen.queryByText("lunch plans")).toBeNull();
    expect(screen.getByText("budget").tagName).toBe("MARK");

    await user.click(hit);
    expect(onJump).toHaveBeenCalledWith("$1");
  });

  it("shows an empty state when nothing matches", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <RoomMessageSearch roomId={GENERAL.id} onClose={vi.fn()} onJump={vi.fn()} />,
      { dataLayer: layer() },
    );
    await user.type(screen.getByRole("searchbox", { name: /search messages/i }), "zzz");
    expect(await screen.findByText(/no messages match/i)).toBeInTheDocument();
  });

  it("closes via the ✕", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWithProviders(
      <RoomMessageSearch roomId={GENERAL.id} onClose={onClose} onJump={vi.fn()} />,
      { dataLayer: layer() },
    );
    await user.click(screen.getByRole("button", { name: /close search/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
