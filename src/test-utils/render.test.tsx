import { describe, it, expect, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { InMemoryDataLayer } from "../data/in-memory-data-layer";
import { useSession } from "../hooks/auth/useSession";
import { renderWithProviders } from "./render";

function Probe() {
  const session = useSession();
  return <span data-testid="user">{session.data?.userId ?? "none"}</span>;
}

describe("renderWithProviders", () => {
  it("provides the data layer to consumers", () => {
    const dataLayer = new InMemoryDataLayer();
    const result = renderWithProviders(<Probe />, { dataLayer });
    expect(result.dataLayer).toBe(dataLayer);
  });

  it("returns the QueryClient so tests can inspect the cache", () => {
    const result = renderWithProviders(<Probe />);
    expect(result.queryClient).toBeDefined();
  });

  it("installs the central event router by default — session.state invalidates the session query", async () => {
    const dataLayer = new InMemoryDataLayer();
    const { queryClient, getByTestId } = renderWithProviders(<Probe />, { dataLayer });
    await waitFor(() => {
      expect(getByTestId("user").textContent).toBe("none");
    });

    // Drive the data layer's session forward, then fire the event that the
    // central router should react to.
    await dataLayer.loginPassword("https://chat.agency.gov", "@alice:agency.gov", "secret");
    dataLayer.simulate({ type: "session.state", state: "online" });

    // Cache invalidation triggers a re-fetch; the Probe re-renders with the
    // new session.
    await waitFor(() => {
      expect(getByTestId("user").textContent).toBe("@alice:agency.gov");
    });
    // And the cache reflects the new state.
    expect(queryClient.getQueryData<{ userId: string } | null>(["session"])).toMatchObject({
      userId: "@alice:agency.gov",
    });
  });

  it("skipEventHandlers=true disables the central event router", async () => {
    const dataLayer = new InMemoryDataLayer();
    const invalidateSpy = vi.fn();
    const { queryClient, getByTestId } = renderWithProviders(<Probe />, {
      dataLayer,
      skipEventHandlers: true,
    });
    queryClient.invalidateQueries = invalidateSpy;

    await waitFor(() => {
      expect(getByTestId("user").textContent).toBe("none");
    });
    dataLayer.simulate({ type: "session.state", state: "online" });

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("detaches event handlers when the rendered tree unmounts", async () => {
    const dataLayer = new InMemoryDataLayer();
    const { queryClient, getByTestId, unmount } = renderWithProviders(<Probe />, { dataLayer });
    await waitFor(() => {
      expect(getByTestId("user").textContent).toBe("none");
    });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    // While still mounted, simulate once to confirm the spy intercepts the
    // handler's call. (The handler captures the queryClient by reference;
    // calling .invalidateQueries(...) goes through the now-spied method.)
    // session.state invalidates two keys (session + encryption).
    dataLayer.simulate({ type: "session.state", state: "online" });
    expect(invalidateSpy).toHaveBeenCalledTimes(2);

    unmount();

    // Post-unmount, the useEffect cleanup has fired and the subscription is
    // detached. Subsequent events are no-ops (count unchanged).
    dataLayer.simulate({ type: "session.state", state: "offline" });
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
  });
});
