import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { MemberDTO } from "@chat/contracts/dtos/admin";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { Page } from "@chat/contracts/dtos/page";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { DmList } from "./DmList";

const ME: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function dm(over: Partial<RoomDTO> & Pick<RoomDTO, "id" | "name">): RoomDTO {
  return {
    memberCount: 2,
    unread: { total: 0, highlight: 0, notification: 0 },
    isDm: true,
    isSpace: false,
    joinRule: "invite",
    encryption: { kind: "off" },
    powerLevel: 0,
    lastActivityTs: 1,
    ...over,
  };
}

function renderList(
  items: RoomDTO[],
  opts: { onSelect?: (id: string) => void; members?: MemberDTO[]; filter?: string } = {},
) {
  const qc = createQueryClient();
  const listDms = vi.fn().mockResolvedValue(items);
  const listMembers = vi
    .fn()
    .mockResolvedValue({ items: opts.members ?? [] } satisfies Page<MemberDTO>);
  const currentSession = vi.fn().mockResolvedValue(ME);
  render(
    <QueryClientProvider client={qc}>
      <DataLayerProvider
        dataLayer={{ listDms, listMembers, currentSession } as unknown as MatrixDataLayer}
      >
        <DmList
          {...(opts.onSelect ? { onSelect: opts.onSelect } : {})}
          {...(opts.filter ? { filter: opts.filter } : {})}
        />
      </DataLayerProvider>
    </QueryClientProvider>,
  );
  return { listDms, listMembers };
}

describe("DmList", () => {
  it("reads from listDms and renders DM rows", async () => {
    const { listDms } = renderList([dm({ id: "!d:agency.gov", name: "Bob" })]);
    expect(await screen.findByText("Bob")).toBeInTheDocument();
    expect(listDms).toHaveBeenCalledWith();
  });

  it("calls onSelect with the room id when a DM row is clicked", async () => {
    const onSelect = vi.fn();
    renderList([dm({ id: "!d:agency.gov", name: "Bob" })], { onSelect });
    await userEvent.click(await screen.findByRole("button", { name: /bob/i }));
    expect(onSelect).toHaveBeenCalledWith("!d:agency.gov");
  });

  it("shows the empty state when there are no DMs", async () => {
    renderList([]);
    expect(await screen.findByText(/no direct messages yet/i)).toBeInTheDocument();
  });

  it("renders a DM row from room-level data only — no per-row member fetch (N8)", async () => {
    const { listMembers } = renderList([
      dm({ id: "!d:agency.gov", name: "Bob", lastActivityTs: 1_700_000_000_000 }),
    ]);
    // Name + last-activity render straight from the DTO; no "N members" line for DMs.
    expect(await screen.findByText("Bob")).toBeInTheDocument();
    expect(screen.queryByText(/members/)).toBeNull();
    // The row must NOT fetch members (that fired N queries on the home screen, defeating lazy-load).
    expect(listMembers).not.toHaveBeenCalled();
  });

  it("narrows to DMs whose name matches the filter", async () => {
    renderList(
      [dm({ id: "!b:agency.gov", name: "Bob" }), dm({ id: "!c:agency.gov", name: "Carol" })],
      {
        filter: "car",
      },
    );
    expect(await screen.findByText("Carol")).toBeInTheDocument();
    expect(screen.queryByText("Bob")).toBeNull();
  });
});
