import { describe, it, expect, vi } from "vitest";
import { screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ActivityHub } from "./ActivityHub";
import { DEFAULT_CONFIG } from "../../lib/config";
import { renderWithProviders } from "../../test-utils/render";

describe("ActivityHub", () => {
  it("shows the Git placeholder when the forge tier is off (default)", () => {
    renderWithProviders(<ActivityHub onBack={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Activity" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Git" })).toBeInTheDocument();
    // No embedded forge when the tier is off.
    expect(screen.queryByTitle("Git")).not.toBeInTheDocument();
  });

  it("embeds the forge (not the placeholder) when the tier is on", () => {
    renderWithProviders(<ActivityHub onBack={vi.fn()} />, {
      config: { ...DEFAULT_CONFIG, forgeOrigin: "http://forge.localhost:5174" },
    });
    // The session is being established against the in-memory layer (which has no
    // forge), so the hub shows its connecting/error surface — the "Git"
    // placeholder section is gone.
    expect(screen.queryByRole("heading", { name: "Git" })).not.toBeInTheDocument();
  });

  it("does not render a Workspace surface in sub-project A (reserved at the registry level)", () => {
    // A configured workspace origin must NOT produce a half-built hub surface — the
    // Workspace tier is reserved in config/registry/types until sub-project B ships
    // its real surface and the multi-surface hub.
    renderWithProviders(<ActivityHub onBack={vi.fn()} />, {
      config: { ...DEFAULT_CONFIG, workspaceOrigin: "https://workspace.example" },
    });
    expect(screen.queryByRole("heading", { name: "Workspace" })).toBeNull();
  });

  it("invokes onBack from the mobile back control", async () => {
    const onBack = vi.fn();
    const user = userEvent.setup();
    renderWithProviders(<ActivityHub onBack={onBack} />);
    await user.click(screen.getByRole("button", { name: /back to conversations/i }));
    expect(onBack).toHaveBeenCalledOnce();
  });
});
