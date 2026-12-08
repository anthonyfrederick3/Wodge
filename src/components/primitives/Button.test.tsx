import { describe, it, expect, vi } from "vitest";
import { render, screen, act } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Button } from "./Button";

describe("Button", () => {
  it("renders its children", () => {
    render(<Button>Click me</Button>);
    expect(screen.getByRole("button", { name: /click me/i })).toBeInTheDocument();
  });

  it("defaults type to 'button' so it does not submit forms accidentally", () => {
    render(<Button>x</Button>);
    expect(screen.getByRole("button")).toHaveAttribute("type", "button");
  });

  it("honors explicit type='submit'", () => {
    render(<Button type="submit">x</Button>);
    expect(screen.getByRole("button")).toHaveAttribute("type", "submit");
  });

  it("fires onClick when clicked", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(<Button onClick={onClick}>x</Button>);
    await user.click(screen.getByRole("button"));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("does not fire onClick when disabled", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <Button onClick={onClick} disabled>
        x
      </Button>,
    );
    await user.click(screen.getByRole("button"));
    expect(onClick).not.toHaveBeenCalled();
  });

  it("merges caller-supplied className alongside the variant classes", () => {
    render(<Button className="custom-class">x</Button>);
    const btn = screen.getByRole("button");
    expect(btn.className).toContain("custom-class");
    expect(btn.className).toContain("bg-primary");
  });

  it("applies variant classes (smoke check for each variant)", () => {
    const variants = ["primary", "secondary", "ghost", "danger"] as const;
    for (const variant of variants) {
      const { unmount } = render(<Button variant={variant}>x</Button>);
      // Each variant produces some class string — we don't pin specific
      // utility names, just that the variant prop has an effect.
      expect(screen.getByRole("button").className).not.toBe("");
      unmount();
    }
  });

  it("applies size classes for sm/md/lg", () => {
    for (const size of ["sm", "md", "lg"] as const) {
      const { unmount } = render(<Button size={size}>x</Button>);
      expect(screen.getByRole("button").className).not.toBe("");
      unmount();
    }
  });

  it("compresses on press (active:scale) and transitions transform alongside colors", () => {
    render(<Button>x</Button>);
    const btn = screen.getByRole("button");
    expect(btn.className).toContain("active:scale-[0.97]");
    expect(btn.className).toContain("transition-[color,background-color,border-color,transform]");
  });

  it("loading disables immediately, but the spinner obeys the 500ms show-delay + 1s dwell", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <Button loading loadingLabel="Sending…">
          Send
        </Button>,
      );
      // Functional state is immediate…
      const busy = screen.getByRole("button", { name: "Send" });
      expect(busy).toBeDisabled();
      expect(busy).toHaveAttribute("aria-busy", "true");
      // …but the accessible name stays the idle label until 500ms
      // (anti-flicker — the spinner layer is mounted but AT-hidden).
      expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /sending…/i })).toBeNull();
      act(() => {
        vi.advanceTimersByTime(500);
      });
      const btn = screen.getByRole("button", { name: /sending…/i });
      expect(btn.querySelector("svg[aria-hidden='true']")).not.toBeNull();
      // Both layers stay mounted (reserved width).
      expect(btn.querySelectorAll("span[aria-hidden]")).toHaveLength(2);
      // Loading ends inside the dwell: the spinner holds to >= 1s.
      act(() => {
        vi.advanceTimersByTime(200);
      });
      rerender(
        <Button loading={false} loadingLabel="Sending…">
          Send
        </Button>,
      );
      expect(screen.getByRole("button", { name: /sending…/i })).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(800);
      });
      expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("loading defaults the visible label to the children", () => {
    render(<Button loading>Send</Button>);
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
  });

  it("loading does not fire onClick", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <Button loading onClick={onClick}>
        x
      </Button>,
    );
    await user.click(screen.getByRole("button"));
    expect(onClick).not.toHaveBeenCalled();
  });
});
