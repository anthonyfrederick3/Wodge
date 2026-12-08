import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { DataLayerEvent } from "@chat/contracts/events";
import { createQueryClient, installDataLayerEventHandlers } from "../../lib/query";
import { ConnectionBanner } from "./ConnectionBanner";

function fakeLayer() {
  const handlers = new Map<string, Set<(e: DataLayerEvent) => void>>();
  const layer = {
    subscribe(event: string, handler: (e: DataLayerEvent) => void) {
      const set = handlers.get(event) ?? new Set<(e: DataLayerEvent) => void>();
      set.add(handler);
      handlers.set(event, set);
      return () => {
        set.delete(handler);
      };
    },
  } as unknown as MatrixDataLayer;
  const emit = (event: DataLayerEvent) => {
    for (const h of handlers.get(event.type) ?? []) h(event);
  };
  return { layer, emit };
}

function harness() {
  const queryClient = createQueryClient();
  const { layer, emit } = fakeLayer();
  installDataLayerEventHandlers(layer, queryClient);
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return { Wrapper, emit };
}

describe("ConnectionBanner", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders nothing while connecting (boot) or online", () => {
    const { Wrapper, emit } = harness();
    const { container } = render(<ConnectionBanner />, { wrapper: Wrapper });
    // connecting (initial): empty
    expect(container).toBeEmptyDOMElement();
    act(() => {
      emit({ type: "session.state", state: "online" });
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the offline notice when offline", async () => {
    const { Wrapper, emit } = harness();
    const { container } = render(<ConnectionBanner />, { wrapper: Wrapper });
    act(() => {
      emit({ type: "session.state", state: "offline" });
    });
    expect(await screen.findByText(/you're offline/i)).toBeInTheDocument();
    // The grid-rows collapse wrapper opens on the next frame (grow transition).
    await waitFor(() => {
      expect(container.querySelector(".grid")).toHaveClass("[grid-template-rows:1fr]");
    });
  });

  it("shows the error notice with the underlying message on error", async () => {
    const { Wrapper, emit } = harness();
    render(<ConnectionBanner />, { wrapper: Wrapper });
    act(() => {
      emit({
        type: "session.state",
        state: "error",
        error: { code: "NetworkError", message: "Sync failed", recoverable: true },
      });
    });
    expect(await screen.findByText(/connection problem: sync failed/i)).toBeInTheDocument();
  });

  it("flashes 'Back online.' on recovery, then collapses and unmounts", async () => {
    vi.useFakeTimers();
    const { Wrapper, emit } = harness();
    const { container } = render(<ConnectionBanner />, { wrapper: Wrapper });
    await act(async () => {
      emit({ type: "session.state", state: "offline" });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/you're offline/i)).toBeInTheDocument();
    await act(async () => {
      emit({ type: "session.state", state: "online" });
      await vi.advanceTimersByTimeAsync(0);
    });
    // Recovery flash in the online tone.
    expect(screen.getByText(/back online\./i)).toBeInTheDocument();
    // After the flash dwell, the banner collapses; the content stays mounted
    // until the 240ms height transition has finished, then unmounts.
    act(() => {
      vi.advanceTimersByTime(1300);
    });
    expect(container.querySelector(".grid")).toHaveClass("[grid-template-rows:0fr]");
    expect(screen.getByText(/back online\./i)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(240);
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("does not flash 'Back online.' when online arrives without an outage", () => {
    const { Wrapper, emit } = harness();
    const { container } = render(<ConnectionBanner />, { wrapper: Wrapper });
    act(() => {
      emit({ type: "session.state", state: "online" });
    });
    expect(container).toBeEmptyDOMElement();
  });
});
