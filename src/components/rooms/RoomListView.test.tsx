import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { RoomListView } from "./RoomListView";

/** A full `RoomDTO` (incl. the `joinRule` the sidebar glyph reads) for row tests. */
function roomFixture(overrides: Partial<RoomDTO> = {}): RoomDTO {
  return {
    id: "!r:agency.gov",
    name: "General",
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: false,
    isSpace: false,
    joinRule: "public",
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    ...overrides,
  };
}

/**
 * Renders the view through the default `RoomRow`. A bare object stands in for
 * the data layer: `RoomRow` reaches it only via `useRetroLive`, which returns
 * `false` (no ceremony client) without touching any method.
 */
function renderView(items: RoomDTO[], opts: { selectedRoomId?: string | null } = {}) {
  render(
    <DataLayerProvider dataLayer={{} as unknown as MatrixDataLayer}>
      <RoomListView
        isLoading={false}
        isError={false}
        errorMessage={undefined}
        items={items}
        onSelect={vi.fn()}
        loadingLabel="Loading channels…"
        errorLabel="Couldn't load channels"
        emptyMessage="No channels yet"
        selectedRoomId={opts.selectedRoomId ?? null}
      />
    </DataLayerProvider>,
  );
}

describe("RoomListView row leading glyph", () => {
  it("renders a lock for invite-only channels", () => {
    renderView([roomFixture({ joinRule: "invite" })]);
    expect(screen.getByTitle("Invite-only channel")).toBeInTheDocument();
  });

  it("renders # for public channels", () => {
    renderView([roomFixture({ joinRule: "public" })]);
    const glyph = screen.getByTitle("Public channel");
    expect(glyph).toBeInTheDocument();
    expect(glyph).toHaveTextContent("#");
  });

  it("treats knock/restricted as public (# glyph, no lock)", () => {
    renderView([roomFixture({ joinRule: "restricted" })]);
    expect(screen.getByTitle("Public channel")).toBeInTheDocument();
    expect(screen.queryByTitle("Invite-only channel")).toBeNull();
  });
});

describe("RoomListView active highlight", () => {
  it("marks the active row with aria-current", () => {
    renderView([roomFixture({ id: "!a", name: "Active" })], { selectedRoomId: "!a" });
    expect(screen.getByRole("button")).toHaveAttribute("aria-current", "true");
  });

  it("leaves non-active rows without aria-current", () => {
    renderView(
      [roomFixture({ id: "!a", name: "Active" }), roomFixture({ id: "!b", name: "Other" })],
      { selectedRoomId: "!a" },
    );
    expect(screen.getByRole("button", { name: /other/i })).not.toHaveAttribute("aria-current");
  });
});

describe("RoomListView unread weight", () => {
  it("bolds the name of an unread, non-active row", () => {
    renderView([
      roomFixture({
        id: "!u",
        name: "Buzzing",
        unread: { total: 3, highlight: 0, notification: 3 },
      }),
    ]);
    expect(screen.getByText("Buzzing")).toHaveClass("font-semibold");
  });

  it("does not bold an unread row that is the active row", () => {
    renderView(
      [
        roomFixture({
          id: "!u",
          name: "Buzzing",
          unread: { total: 3, highlight: 0, notification: 3 },
        }),
      ],
      { selectedRoomId: "!u" },
    );
    const name = screen.getByText("Buzzing");
    expect(name).toHaveClass("font-medium");
    expect(name).not.toHaveClass("font-semibold");
  });

  it("keeps a read row at font-medium", () => {
    renderView([roomFixture({ id: "!r", name: "Quiet" })]);
    const name = screen.getByText("Quiet");
    expect(name).toHaveClass("font-medium");
    expect(name).not.toHaveClass("font-semibold");
  });
});
