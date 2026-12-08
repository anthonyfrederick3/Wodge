import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import type { PowerLevelsDTO } from "@chat/contracts/dtos/admin";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { renderWithProviders } from "../../test-utils/render";
import { SpaceActionsMenu } from "./SpaceActionsMenu";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

const SPACE = "!space:agency.gov";

function powerLevels(ownLevel: number): PowerLevelsDTO {
  return {
    defaultUserLevel: 0,
    events: {},
    users: {},
    redact: 50,
    invite: 0,
    stateDefault: 50,
    ownLevel,
  };
}

function layerWith(ownLevel: number): InMemoryDataLayer {
  const layer = new InMemoryDataLayer({ session: SESSION });
  layer.seed({
    spaces: [{ id: SPACE, name: "Field Office", childCount: 0 }],
    powerLevels: { [SPACE]: powerLevels(ownLevel) },
  });
  return layer;
}

describe("SpaceActionsMenu", () => {
  it("offers Leave space to any member and Manage space to a manager", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SpaceActionsMenu spaceId={SPACE} onLeft={vi.fn()} />, {
      dataLayer: layerWith(100),
    });

    await user.click(await screen.findByRole("button", { name: /space actions/i }));
    expect(screen.getByRole("menuitem", { name: /manage space/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /leave space/i })).toBeInTheDocument();
  });

  it("hides Manage space from a non-manager but still offers Leave", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SpaceActionsMenu spaceId={SPACE} onLeft={vi.fn()} />, {
      dataLayer: layerWith(0),
    });

    await user.click(await screen.findByRole("button", { name: /space actions/i }));
    expect(screen.queryByRole("menuitem", { name: /manage space/i })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /leave space/i })).toBeInTheDocument();
  });

  it("leaves the space and notifies onLeft", async () => {
    const user = userEvent.setup();
    const layer = layerWith(0);
    const leaveRoom = vi.spyOn(layer, "leaveRoom");
    const onLeft = vi.fn();
    renderWithProviders(<SpaceActionsMenu spaceId={SPACE} onLeft={onLeft} />, { dataLayer: layer });

    await user.click(await screen.findByRole("button", { name: /space actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /leave space/i }));

    await waitFor(() => {
      expect(leaveRoom).toHaveBeenCalledWith(SPACE);
    });
    await waitFor(() => {
      expect(onLeft).toHaveBeenCalled();
    });
  });
});
