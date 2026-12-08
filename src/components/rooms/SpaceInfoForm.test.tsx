import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { RoomDetailDTO } from "@chat/contracts/dtos/rooms";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { SpaceInfoForm } from "./SpaceInfoForm";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const SPACE: RoomDetailDTO = {
  id: "!space:agency.gov",
  name: "Field Office",
  topic: "Old topic",
  memberCount: 1,
  unread: { total: 0, highlight: 0, notification: 0 },
  isDm: false,
  isSpace: true,
  encryption: { kind: "off" },
  powerLevel: 100,
  lastActivityTs: 0,
  joinRule: "invite",
  historyVisibility: "shared",
  spaceIds: [],
};

function layer(): InMemoryDataLayer {
  return new InMemoryDataLayer({ session: SESSION });
}

describe("SpaceInfoForm", () => {
  it("prefills name + description + visibility and disables Save until something changes", () => {
    renderWithProviders(<SpaceInfoForm space={SPACE} />, { dataLayer: layer() });

    expect(screen.getByLabelText("Space name")).toHaveValue("Field Office");
    expect(screen.getByLabelText("Space description")).toHaveValue("Old topic");
    expect(screen.getByRole("button", { name: "Private" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("saves only the changed fields", async () => {
    const user = userEvent.setup();
    const dataLayer = layer();
    const updateRoom = vi.spyOn(dataLayer, "updateRoom");
    renderWithProviders(<SpaceInfoForm space={SPACE} />, { dataLayer });

    const description = screen.getByLabelText("Space description");
    await user.clear(description);
    await user.type(description, "New topic");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(updateRoom).toHaveBeenCalledWith("!space:agency.gov", { topic: "New topic" });
    });
  });

  it("saves a visibility change", async () => {
    const user = userEvent.setup();
    const dataLayer = layer();
    const updateRoom = vi.spyOn(dataLayer, "updateRoom");
    renderWithProviders(<SpaceInfoForm space={SPACE} />, { dataLayer });

    await user.click(screen.getByRole("button", { name: "Public" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(updateRoom).toHaveBeenCalledWith("!space:agency.gov", { visibility: "public" });
    });
  });

  it("uploads a chosen image via setRoomAvatar", async () => {
    const user = userEvent.setup();
    const dataLayer = layer();
    const setRoomAvatar = vi.spyOn(dataLayer, "setRoomAvatar");
    renderWithProviders(<SpaceInfoForm space={SPACE} />, { dataLayer });

    const file = new File(["img"], "logo.png", { type: "image/png" });
    await user.upload(screen.getByLabelText("Space image"), file);

    await waitFor(() => {
      expect(setRoomAvatar).toHaveBeenCalledWith(SPACE.id, file);
    });
  });

  it("blocks Save on a blank name", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SpaceInfoForm space={SPACE} />, { dataLayer: layer() });

    await user.clear(screen.getByLabelText("Space name"));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
