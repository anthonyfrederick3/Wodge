import { describe, it, expect, vi } from "vitest";
import { screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { Page } from "@chat/contracts/dtos/page";
import type { SearchHitDTO } from "@chat/contracts/dtos/search";
import { renderWithProviders } from "../../test-utils/render";
import { GlobalSearch } from "./GlobalSearch";

function hit(over: Partial<SearchHitDTO> & Pick<SearchHitDTO, "eventId" | "roomId">): SearchHitDTO {
  return {
    roomName: "general",
    senderId: "@bob:agency.gov",
    senderDisplayName: "Bob",
    ts: 1,
    snippet: "a message",
    msgType: "m.room.message",
    hasAttachment: false,
    encryptedNoKeys: false,
    ...over,
  };
}

function layerWith(search: MatrixDataLayer["search"]): MatrixDataLayer {
  return { search, subscribe: () => () => undefined } as unknown as MatrixDataLayer;
}

describe("GlobalSearch", () => {
  it("stays idle until you type (no query fired on open)", () => {
    const search = vi.fn();
    renderWithProviders(<GlobalSearch onSelect={vi.fn()} />, { dataLayer: layerWith(search) });

    expect(screen.getByText(/search your rooms/i)).toBeInTheDocument();
    expect(search).not.toHaveBeenCalled();
  });

  it("searches all rooms and shows each hit's room; picking one opens it", async () => {
    const user = userEvent.setup();
    const page: Page<SearchHitDTO> = {
      items: [
        hit({
          eventId: "$1",
          roomId: "!a:agency.gov",
          roomName: "general",
          snippet: "the budget is set",
        }),
        hit({
          eventId: "$2",
          roomId: "!b:agency.gov",
          roomName: "ops",
          snippet: "ops budget review",
        }),
      ],
    };
    const search = vi.fn().mockResolvedValue(page);
    const onSelect = vi.fn();
    renderWithProviders(<GlobalSearch onSelect={onSelect} />, { dataLayer: layerWith(search) });

    await user.type(screen.getByLabelText("Search messages"), "budget");

    // The snippet is split across <mark>/text nodes by highlighting, so match on
    // the wrapper's full textContent.
    const snippet = (full: string) => (_content: string, el: Element | null) =>
      el?.classList.contains("line-clamp-2") === true && el.textContent === full;
    expect(await screen.findByText(snippet("the budget is set"))).toBeInTheDocument();
    expect(screen.getByText("general")).toBeInTheDocument();
    expect(screen.getByText("ops")).toBeInTheDocument();
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ raw: "budget", scope: { kind: "global" } }),
      null,
      50,
    );
    // The matched term is highlighted in both snippets.
    expect(screen.getAllByText("budget").every((el) => el.tagName === "MARK")).toBe(true);

    await user.click(screen.getByText(snippet("the budget is set")));
    // Hands back the room id + the matched event id (the jump target).
    expect(onSelect).toHaveBeenCalledWith("!a:agency.gov", "$1");
  });

  it("labels fuzzy (typo-fallback) results as similar, not exact", async () => {
    const user = userEvent.setup();
    const page: Page<SearchHitDTO> = {
      items: [
        hit({ eventId: "$1", roomId: "!a:agency.gov", snippet: "the budget is set", fuzzy: true }),
      ],
    };
    const search = vi.fn().mockResolvedValue(page);
    renderWithProviders(<GlobalSearch onSelect={vi.fn()} />, { dataLayer: layerWith(search) });

    await user.type(screen.getByLabelText("Search messages"), "buget");
    expect(await screen.findByText(/showing similar results/i)).toBeInTheDocument();
  });
});
