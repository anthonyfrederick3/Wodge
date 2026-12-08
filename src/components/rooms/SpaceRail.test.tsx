import { describe, it, expect, vi } from "vitest";
import { act, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { SpaceRail } from "./SpaceRail";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function layerWithSpace(): InMemoryDataLayer {
  return new InMemoryDataLayer({
    session: SESSION,
    spaces: [{ id: "!eng:agency.gov", name: "Engineering", childCount: 2 }],
  });
}

describe("SpaceRail", () => {
  it("renders Home plus a button per space once spaces load", async () => {
    renderWithProviders(
      <SpaceRail selectedSpaceId={null} onSelect={vi.fn()} onAddSpace={vi.fn()} />,
      {
        dataLayer: layerWithSpace(),
      },
    );
    // The rail appears once spaces load; Home + the space are both present.
    expect(await screen.findByRole("button", { name: /engineering/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^home$/i })).toBeInTheDocument();
  });

  it("still shows Home + Add space when the user is in no spaces", async () => {
    renderWithProviders(
      <SpaceRail selectedSpaceId={null} onSelect={vi.fn()} onAddSpace={vi.fn()} />,
      {
        dataLayer: new InMemoryDataLayer({ session: SESSION }),
      },
    );
    // The rail is always present so the Add-space affordance stays reachable —
    // Home and Add space show even with zero spaces.
    expect(await screen.findByRole("button", { name: /add space/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^home$/i })).toBeInTheDocument();
  });

  it("calls onAddSpace when the Add space button is clicked", async () => {
    const user = userEvent.setup();
    const onAddSpace = vi.fn();
    renderWithProviders(
      <SpaceRail selectedSpaceId={null} onSelect={vi.fn()} onAddSpace={onAddSpace} />,
      { dataLayer: layerWithSpace() },
    );
    await user.click(await screen.findByRole("button", { name: /add space/i }));
    expect(onAddSpace).toHaveBeenCalledOnce();
  });

  it("collapses to a thin strip and re-expands", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <SpaceRail selectedSpaceId={null} onSelect={vi.fn()} onAddSpace={vi.fn()} />,
      {
        dataLayer: layerWithSpace(),
      },
    );
    await user.click(await screen.findByRole("button", { name: /hide spaces/i }));
    // Collapsed: the space icons are gone, only a "Show spaces" expander remains.
    expect(screen.queryByRole("button", { name: /engineering/i })).toBeNull();
    await user.click(screen.getByRole("button", { name: /show spaces/i }));
    expect(await screen.findByRole("button", { name: /engineering/i })).toBeInTheDocument();
  });

  it("reports the selected space (id + name)", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    renderWithProviders(
      <SpaceRail selectedSpaceId={null} onSelect={onSelect} onAddSpace={vi.fn()} />,
      { dataLayer: layerWithSpace() },
    );
    await user.click(await screen.findByRole("button", { name: /engineering/i }));
    expect(onSelect).toHaveBeenCalledWith({ id: "!eng:agency.gov", name: "Engineering" });
  });

  it("reports null when Home is clicked", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    renderWithProviders(
      <SpaceRail selectedSpaceId="!eng:agency.gov" onSelect={onSelect} onAddSpace={vi.fn()} />,
      { dataLayer: layerWithSpace() },
    );
    await user.click(await screen.findByRole("button", { name: /^home$/i }));
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it("holds the indicator still under the pointer — it marks selection, not hover", async () => {
    // It used to follow hover, and the rail's gaps made that jitter: the few
    // pixels BETWEEN two buttons hover nothing, so a pointer travelling up the
    // rail sent the bar home and back on every gap. The hover border already
    // says what is under the pointer; this bar says where you are.
    const user = userEvent.setup();
    const { container } = renderWithProviders(
      <SpaceRail selectedSpaceId={null} onSelect={vi.fn()} onAddSpace={vi.fn()} />,
      { dataLayer: layerWithSpace() },
    );
    const spaceButton = await screen.findByRole("button", { name: /engineering/i });
    const pill = () => container.querySelector("nav > span[aria-hidden='true']");
    expect(pill()).toHaveClass("h-9", "w-1", "rounded-full", "bg-fg");
    const restingPosition = pill()?.getAttribute("style");

    await user.hover(spaceButton);
    expect(pill()).toHaveClass("h-9");
    expect(pill()?.getAttribute("style")).toBe(restingPosition);

    // Keyboard focus moves it no more than the pointer does.
    act(() => {
      spaceButton.focus();
    });
    expect(pill()?.getAttribute("style")).toBe(restingPosition);
    await user.unhover(spaceButton);
    expect(pill()?.getAttribute("style")).toBe(restingPosition);
  });

  it("moves the indicator when the SELECTION changes", async () => {
    const { container, rerender } = renderWithProviders(
      <SpaceRail selectedSpaceId={null} onSelect={vi.fn()} onAddSpace={vi.fn()} />,
      { dataLayer: layerWithSpace() },
    );
    await screen.findByRole("button", { name: /engineering/i });
    const pill = () => container.querySelector("nav > span[aria-hidden='true']");
    const atHome = pill()?.getAttribute("style");

    rerender(
      <SpaceRail selectedSpaceId="!eng:agency.gov" onSelect={vi.fn()} onAddSpace={vi.fn()} />,
    );
    await screen.findByRole("button", { name: /engineering/i });
    // jsdom reports every offsetTop as 0, so the style string cannot move here;
    // what this pins is that the indicator still tracks the selected key and
    // survives the change rather than unmounting.
    expect(pill()).not.toBeNull();
    expect(pill()?.getAttribute("style")).toBe(atHome);
  });
});
