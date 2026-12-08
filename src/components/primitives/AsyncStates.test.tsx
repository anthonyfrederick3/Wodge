import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { AsyncStates } from "./AsyncStates";

const BASE = {
  isError: false,
  isEmpty: false,
  loadingLabel: "Loading rooms…",
  errorLabel: "Couldn't load rooms",
  emptyLabel: "No rooms yet",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("AsyncStates", () => {
  it("renders children once populated", () => {
    render(
      <AsyncStates {...BASE} isLoading={false}>
        <div>rows</div>
      </AsyncStates>,
    );
    expect(screen.getByText("rows")).toBeInTheDocument();
  });

  it("renders the error as an alert, appending the query message", () => {
    render(
      <AsyncStates {...BASE} isLoading={false} isError errorMessage="timeout">
        <div>rows</div>
      </AsyncStates>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load rooms: timeout");
  });

  it("renders the empty label when empty", () => {
    render(
      <AsyncStates {...BASE} isLoading={false} isEmpty>
        <div>rows</div>
      </AsyncStates>,
    );
    expect(screen.getByText("No rooms yet")).toBeInTheDocument();
  });

  it("reserves the loading slot from frame 0 but shows no shimmer before 500ms", () => {
    vi.useFakeTimers();
    render(
      <AsyncStates {...BASE} isLoading>
        <div>rows</div>
      </AsyncStates>,
    );
    const line = screen.getByText("Loading rooms…");
    // The slot exists (space reserved via visibility) and stays a polite live
    // region, but the signal itself hasn't appeared.
    expect(line).toHaveAttribute("aria-live", "polite");
    expect(line).toHaveClass("invisible");
    expect(line).not.toHaveClass("shimmer-text");

    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(line).toHaveClass("invisible");
    expect(line).not.toHaveClass("shimmer-text");
  });

  it("shows the shimmer-text label once loading has lasted 500ms", () => {
    vi.useFakeTimers();
    render(
      <AsyncStates {...BASE} isLoading>
        <div>rows</div>
      </AsyncStates>,
    );
    act(() => {
      vi.advanceTimersByTime(500);
    });
    const line = screen.getByText("Loading rooms…");
    expect(line).toHaveClass("shimmer-text");
    expect(line).not.toHaveClass("invisible");
    expect(line).toHaveAttribute("aria-live", "polite");
  });

  it("a load that finishes under 500ms never flashes the signal", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <AsyncStates {...BASE} isLoading>
        <div>rows</div>
      </AsyncStates>,
    );
    act(() => {
      vi.advanceTimersByTime(300);
    });
    rerender(
      <AsyncStates {...BASE} isLoading={false}>
        <div>rows</div>
      </AsyncStates>,
    );
    expect(screen.getByText("rows")).toBeInTheDocument();
    expect(screen.queryByText("Loading rooms…")).toBeNull();
  });

  it("holds the shimmer through a load that ends inside the min-dwell window", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <AsyncStates {...BASE} isLoading>
        <div>rows</div>
      </AsyncStates>,
    );
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByText("Loading rooms…")).toHaveClass("shimmer-text");
    // Loading ends at 600ms: the shimmer must dwell to >= 1s before the
    // content swaps in (anti-flicker — no single-beat flash).
    act(() => {
      vi.advanceTimersByTime(100);
    });
    rerender(
      <AsyncStates {...BASE} isLoading={false}>
        <div>rows</div>
      </AsyncStates>,
    );
    expect(screen.getByText("Loading rooms…")).toHaveClass("shimmer-text");
    expect(screen.queryByText("rows")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(screen.getByText("rows")).toBeInTheDocument();
    expect(screen.queryByText("Loading rooms…")).toBeNull();
  });

  it("restarts the delay only after the dwell fully hides the signal", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <AsyncStates {...BASE} isLoading>
        <div>rows</div>
      </AsyncStates>,
    );
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByText("Loading rooms…")).toHaveClass("shimmer-text");
    // Off and back on WITHIN the dwell: the shimmer never hid — it stays
    // visible through the restart (the dwell exists to prevent that flash).
    rerender(
      <AsyncStates {...BASE} isLoading={false}>
        <div>rows</div>
      </AsyncStates>,
    );
    act(() => {
      vi.advanceTimersByTime(100);
    });
    rerender(
      <AsyncStates {...BASE} isLoading>
        <div>rows</div>
      </AsyncStates>,
    );
    expect(screen.getByText("Loading rooms…")).toHaveClass("shimmer-text");
    // Off long enough for the dwell to elapse, then on again: fresh 500ms delay.
    rerender(
      <AsyncStates {...BASE} isLoading={false}>
        <div>rows</div>
      </AsyncStates>,
    );
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender(
      <AsyncStates {...BASE} isLoading>
        <div>rows</div>
      </AsyncStates>,
    );
    expect(screen.getByText("Loading rooms…")).toHaveClass("invisible");
  });
});
