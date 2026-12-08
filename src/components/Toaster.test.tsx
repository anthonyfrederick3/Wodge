import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Toaster } from "./Toaster";
import { pushToast, resetToasts, TOAST_EXIT_MS } from "../lib/toast";

// Reset only before each test — it runs after the previous test's RTL cleanup
// has unmounted the Toaster, so there are no subscribers and no act() warning.
// (An afterEach reset would fire while the Toaster is still mounted.)
beforeEach(() => {
  resetToasts();
});

describe("Toaster", () => {
  it("renders nothing when there are no toasts", () => {
    const { container } = render(<Toaster />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a pushed toast as an alert", () => {
    render(<Toaster />);
    act(() => {
      pushToast("Something went wrong");
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
  });

  it("plays the exit transition before removing a dismissed toast", async () => {
    render(<Toaster />);
    act(() => {
      pushToast("Dismiss me");
    });
    await userEvent.click(screen.getByRole("button", { name: /dismiss notification/i }));
    // Exit-pending: the alert is still mounted, now in its exiting state.
    expect(screen.getByRole("alert")).toHaveClass("opacity-0", "translate-x-3");
    // Removed once the exit transition has had its 180ms.
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("auto-dismisses after the TTL, then exits before removal", () => {
    vi.useFakeTimers();
    try {
      render(<Toaster />);
      act(() => {
        pushToast("Temporary");
      });
      expect(screen.getByRole("alert")).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(6000);
      });
      // TTL fired: exiting, but still mounted until the exit transition ends.
      expect(screen.getByRole("alert")).toHaveClass("opacity-0");
      act(() => {
        vi.advanceTimersByTime(TOAST_EXIT_MS);
      });
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders error toasts with the shake animation and the '!' badge", () => {
    render(<Toaster />);
    act(() => {
      pushToast("Couldn't join the room", "error");
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveClass("animate-toast-error", "bg-danger-bg", "text-danger");
    expect(screen.getByText("!")).toHaveClass("bg-danger", "rounded-full");
  });

  it("renders info toasts with the slide-in animation and no badge", () => {
    render(<Toaster />);
    act(() => {
      pushToast("Invite sent", "info");
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveClass("animate-toast-in", "bg-surface", "text-fg");
    expect(alert.querySelector("[aria-hidden='true']")).toBeNull();
  });
});
