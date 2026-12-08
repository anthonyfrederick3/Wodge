import { describe, it, expect, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Dialog } from "./Dialog";

describe("Dialog", () => {
  it("renders nothing when closed", () => {
    render(
      <Dialog open={false} onClose={vi.fn()} title="Add a room">
        <button>Inside</button>
      </Dialog>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders an accessible modal with the title and children when open", () => {
    render(
      <Dialog open onClose={vi.fn()} title="Add a room">
        <button>Inside</button>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    // The title labels the dialog.
    expect(dialog).toHaveAccessibleName("Add a room");
    expect(screen.getByRole("button", { name: /inside/i })).toBeInTheDocument();
  });

  it("focuses the first field on open", () => {
    render(
      <Dialog open onClose={vi.fn()} title="T">
        <input aria-label="Room name" />
      </Dialog>,
    );
    expect(screen.getByRole("textbox", { name: /room name/i })).toHaveFocus();
  });

  it("closes on Escape", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T">
        <button>Inside</button>
      </Dialog>,
    );
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes via the header ✕", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T">
        <button>Inside</button>
      </Dialog>,
    );
    await user.click(screen.getByRole("button", { name: /^close$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a backdrop click but not when the panel is clicked", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T">
        <button>Inside</button>
      </Dialog>,
    );
    // Clicking inside the panel must not close (stopPropagation).
    await user.click(screen.getByRole("button", { name: /inside/i }));
    expect(onClose).not.toHaveBeenCalled();
    // Clicking the backdrop (the overlay wrapping the panel) closes.
    const backdrop = screen.getByRole("dialog").parentElement;
    if (backdrop === null) throw new Error("expected a backdrop element");
    await user.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("when not dismissible, ignores Escape + backdrop and renders no ✕", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="T" dismissible={false}>
        <button>Inside</button>
      </Dialog>,
    );
    expect(screen.queryByRole("button", { name: /^close$/i })).toBeNull();
    await user.keyboard("{Escape}");
    const backdrop = screen.getByRole("dialog").parentElement;
    if (backdrop === null) throw new Error("expected a backdrop element");
    await user.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("plays the exit animation on close: stays mounted ~150ms, then unmounts", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <Dialog open onClose={vi.fn()} title="T">
          <button>Inside</button>
        </Dialog>,
      );
      rerender(
        <Dialog open={false} onClose={vi.fn()} title="T">
          <button>Inside</button>
        </Dialog>,
      );
      // Still mounted, with exit classes on both backdrop and panel.
      const dialog = screen.getByRole("dialog");
      expect(dialog.className).toContain("animate-out");
      expect(dialog.className).toContain("zoom-out-95");
      expect(dialog.parentElement?.className).toContain("fade-out-0");
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-opening mid-exit cancels the exit and snaps back to the enter state", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <Dialog open onClose={vi.fn()} title="T">
          <button>Inside</button>
        </Dialog>,
      );
      rerender(
        <Dialog open={false} onClose={vi.fn()} title="T">
          <button>Inside</button>
        </Dialog>,
      );
      act(() => {
        vi.advanceTimersByTime(75);
      });
      rerender(
        <Dialog open onClose={vi.fn()} title="T">
          <button>Inside</button>
        </Dialog>,
      );
      const dialog = screen.getByRole("dialog");
      expect(dialog.className).toContain("animate-dialog-in");
      // The cancelled exit timer must not unmount the dialog later.
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
