import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { UnreadBadge } from "./UnreadBadge";

afterEach(() => {
  vi.useRealTimers();
});

describe("UnreadBadge", () => {
  it("renders nothing when there is nothing unread", () => {
    const { container } = render(<UnreadBadge total={0} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders the count with an accessible label", () => {
    render(<UnreadBadge total={3} />);
    expect(screen.getByLabelText("3 unread")).toHaveTextContent("3");
  });

  it("does not pop on first mount", () => {
    render(<UnreadBadge total={3} />);
    expect(screen.getByLabelText("3 unread")).not.toHaveClass("animate-badge-pop");
  });

  it("pops when the count increases", () => {
    const { rerender } = render(<UnreadBadge total={3} />);
    rerender(<UnreadBadge total={4} />);
    expect(screen.getByLabelText("4 unread")).toHaveClass("animate-badge-pop");
  });

  it("re-triggers the pop on consecutive increases", () => {
    const { rerender } = render(<UnreadBadge total={3} />);
    rerender(<UnreadBadge total={4} />);
    const first = screen.getByLabelText("4 unread");
    rerender(<UnreadBadge total={5} />);
    const second = screen.getByLabelText("5 unread");
    // The span is remounted per increment, so the animation restarts.
    expect(second).not.toBe(first);
    expect(second).toHaveClass("animate-badge-pop");
  });

  it("does not pop when the count decreases", () => {
    const { rerender } = render(<UnreadBadge total={5} />);
    rerender(<UnreadBadge total={4} />);
    expect(screen.getByLabelText("4 unread")).not.toHaveClass("animate-badge-pop");
  });

  it("shows the mention variant as danger tone plus a literal @", () => {
    render(<UnreadBadge total={5} highlight={2} />);
    const badge = screen.getByLabelText("5 unread, 2 mentions");
    expect(badge).toHaveTextContent("@ 5");
    expect(badge).toHaveClass("bg-danger");
    expect(badge).toHaveClass("text-white");
  });

  it("keeps the plain variant when highlight is 0", () => {
    render(<UnreadBadge total={5} highlight={0} />);
    const badge = screen.getByLabelText("5 unread");
    expect(badge).toHaveTextContent("5");
    expect(badge).toHaveClass("bg-primary");
  });

  it("collapses on clear: last value lingers ~140ms, then unmounts", () => {
    vi.useFakeTimers();
    const { rerender } = render(<UnreadBadge total={3} />);
    rerender(<UnreadBadge total={0} />);
    // Still mounted, mid-collapse.
    const badge = screen.getByLabelText("3 unread");
    expect(badge).toHaveClass("scale-0");
    expect(badge).toHaveClass("opacity-0");
    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(screen.queryByLabelText("3 unread")).toBeNull();
  });

  it("a new unread during the collapse cancels it", () => {
    vi.useFakeTimers();
    const { rerender } = render(<UnreadBadge total={3} />);
    rerender(<UnreadBadge total={0} />);
    rerender(<UnreadBadge total={1} />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const badge = screen.getByLabelText("1 unread");
    expect(badge).toBeInTheDocument();
    expect(badge).not.toHaveClass("scale-0");
  });

  it("dot mode renders a plain dot for unread with no mention", () => {
    render(<UnreadBadge total={3} variant="dot" />);
    expect(screen.getByLabelText("Unread")).toBeEmptyDOMElement();
    expect(screen.queryByLabelText("3 unread")).toBeNull();
  });

  it("dot mode keeps the mention pill when highlight is present", () => {
    render(<UnreadBadge total={5} highlight={2} variant="dot" />);
    const badge = screen.getByLabelText("5 unread, 2 mentions");
    expect(badge).toHaveTextContent("@ 5");
    expect(screen.queryByLabelText("Unread")).toBeNull();
  });
});
