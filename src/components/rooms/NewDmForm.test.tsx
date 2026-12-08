import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { RoomDTO } from "@chat/contracts/dtos/rooms";
import { createQueryClient } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { NewDmForm } from "./NewDmForm";

const DM: RoomDTO = {
  id: "!dm:agency.gov",
  name: "@bob:agency.gov",
  memberCount: 2,
  unread: { total: 0, highlight: 0, notification: 0 },
  isDm: true,
  isSpace: false,
  joinRule: "invite",
  encryption: { kind: "off" },
  powerLevel: 100,
  lastActivityTs: 1,
};

function renderForm(layer: Partial<MatrixDataLayer>) {
  const qc = createQueryClient();
  const onCreated = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <DataLayerProvider dataLayer={layer as MatrixDataLayer}>
        <NewDmForm onCreated={onCreated} />
      </DataLayerProvider>
    </QueryClientProvider>,
  );
  return { onCreated };
}

describe("NewDmForm", () => {
  it("disables Message until a user id is entered", () => {
    renderForm({ createDm: vi.fn() });
    expect(screen.getByRole("button", { name: "Message" })).toBeDisabled();
  });

  it("creates the DM and hands the room id to onCreated, clearing the field", async () => {
    const createDm = vi.fn().mockResolvedValue(DM);
    const { onCreated } = renderForm({ createDm });
    const input = screen.getByRole("combobox", { name: /user id to message/i });
    await userEvent.type(input, "@bob:agency.gov");
    await userEvent.click(screen.getByRole("button", { name: "Message" }));
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith("!dm:agency.gov");
    });
    expect(createDm).toHaveBeenCalledWith("@bob:agency.gov");
    expect(input).toHaveValue("");
  });

  it("surfaces a failure inline and does not navigate", async () => {
    const createDm = vi.fn().mockRejectedValue(new Error("Invalid user"));
    const { onCreated } = renderForm({ createDm });
    await userEvent.type(
      screen.getByRole("combobox", { name: /user id to message/i }),
      "@bad:agency.gov",
    );
    await userEvent.click(screen.getByRole("button", { name: "Message" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't start dm: invalid user/i);
    expect(onCreated).not.toHaveBeenCalled();
  });
});
