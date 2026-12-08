import { describe, it, expect, vi, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { createCaptureSink, createLogger } from "../../lib/log";
import { LoggerProvider } from "../../lib/log-provider";
import { createQueryClient } from "../../lib/query";
import { useLoginSso } from "./useLoginSso";

function harness() {
  const dataLayer = new InMemoryDataLayer();
  const queryClient = createQueryClient();
  const logger = createLogger({ sinks: [createCaptureSink()] });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <LoggerProvider logger={logger}>
          <DataLayerProvider dataLayer={dataLayer}>{children}</DataLayerProvider>
        </LoggerProvider>
      </QueryClientProvider>
    );
  }
  return { dataLayer, queryClient, Wrapper };
}

/** A stand-in popup window; never "closed" until the hook closes it. */
function fakePopup() {
  const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
  popup.close.mockImplementation(() => {
    popup.closed = true;
  });
  return popup;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useLoginSso", () => {
  it("opens the SSO popup, completes on the callback message, and primes the session", async () => {
    const { Wrapper, queryClient } = harness();
    let openedUrl = "";
    const popup = fakePopup();
    vi.spyOn(window, "open").mockImplementation((url) => {
      openedUrl = String(url);
      return popup as unknown as Window;
    });

    const { result } = renderHook(() => useLoginSso(), { wrapper: Wrapper });
    act(() => {
      result.current.mutate({ server: "https://chat.agency.gov" });
    });

    // loginSsoStart ran → the popup opened with an authorize URL carrying state.
    await waitFor(() => {
      expect(openedUrl).not.toBe("");
    });
    const state = new URL(openedUrl).searchParams.get("state");

    // The callback page posts {state, loginToken} back to the opener.
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "matrix-sso-callback", state, loginToken: "tok-1" },
      }),
    );

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.data?.userId).toBe("@sso-user:example.org");
    // Session cache primed, like a password login.
    expect(queryClient.getQueryData<{ userId: string } | null>(["session"])?.userId).toBe(
      "@sso-user:example.org",
    );
    expect(popup.close).toHaveBeenCalled();
  });

  it("ignores a callback message from a foreign origin", async () => {
    const { Wrapper } = harness();
    let openedUrl = "";
    const popup = fakePopup();
    vi.spyOn(window, "open").mockImplementation((url) => {
      openedUrl = String(url);
      return popup as unknown as Window;
    });

    const { result } = renderHook(() => useLoginSso(), { wrapper: Wrapper });
    act(() => {
      result.current.mutate({ server: "https://chat.agency.gov" });
    });
    await waitFor(() => {
      expect(openedUrl).not.toBe("");
    });
    const state = new URL(openedUrl).searchParams.get("state");

    // A cross-origin postMessage must not complete the login.
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://evil.example",
        data: { type: "matrix-sso-callback", state, loginToken: "stolen" },
      }),
    );
    // Give the (ignored) message a tick; the mutation stays pending.
    await Promise.resolve();
    expect(result.current.isSuccess).toBe(false);
  });

  it("errors when the pop-up is blocked", async () => {
    const { Wrapper } = harness();
    vi.spyOn(window, "open").mockReturnValue(null);

    const { result } = renderHook(() => useLoginSso(), { wrapper: Wrapper });
    await act(async () => {
      await expect(
        result.current.mutateAsync({ server: "https://chat.agency.gov" }),
      ).rejects.toThrow(/pop-up blocked/i);
    });
  });
});
