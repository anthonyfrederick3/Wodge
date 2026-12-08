import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SpaceBreadcrumb } from "./SpaceBreadcrumb";

describe("SpaceBreadcrumb", () => {
  it("renders ancestors as buttons and the current space as plain text", () => {
    const onNavigate = vi.fn();
    render(
      <SpaceBreadcrumb
        path={[
          { id: "!org:agency.gov", name: "Org" },
          { id: "!eng:agency.gov", name: "Engineering" },
        ]}
        onNavigate={onNavigate}
      />,
    );

    // The current (last) space is not navigable.
    expect(screen.queryByRole("button", { name: "Engineering" })).toBeNull();
    expect(screen.getByText("Engineering")).toHaveAttribute("aria-current", "page");

    // The ancestor navigates back to its index.
    fireEvent.click(screen.getByRole("button", { name: "Org" }));
    expect(onNavigate).toHaveBeenCalledWith(0);
  });

  it("shows a single top-level space with no navigable ancestor", () => {
    render(
      <SpaceBreadcrumb path={[{ id: "!org:agency.gov", name: "Org" }]} onNavigate={vi.fn()} />,
    );
    expect(screen.getByText("Org")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
