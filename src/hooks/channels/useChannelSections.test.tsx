import { describe, it, expect } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createQueryClient, installDataLayerEventHandlers, QUERY_KEYS } from "../../lib/query";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { CHANNEL_SECTIONS_TYPE } from "../../lib/channelSections";
import { decodeStore } from "../../lib/channelSectionsStore";
import { useChannelSections } from "./useChannelSections";

const USER_ID = "@alice:agency.gov";

/**
 * A signed-in InMemory layer with the REAL central router installed, so a write
 * to global account data drives the hook through the same
 * `account_data.updated` → invalidate(`channelSections`) → refetch path the app
 * uses. Fresh layer + queryClient per call so nothing leaks between tests.
 */
function harness() {
  const queryClient = createQueryClient();
  const layer = new InMemoryDataLayer({
    session: {
      userId: USER_ID,
      displayName: "Alice",
      serverUrl: "https://chat.agency.gov",
      deviceId: "DEV1",
    },
  });
  installDataLayerEventHandlers(layer, queryClient);
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <DataLayerProvider dataLayer={layer}>{children}</DataLayerProvider>
      </QueryClientProvider>
    );
  }
  return { Wrapper, layer, queryClient };
}

const ACCOUNT_KEY = [...QUERY_KEYS.channelSections, USER_ID] as const;

describe("useChannelSections", () => {
  it("creates a category and reads it back (persisted to account data)", async () => {
    const { Wrapper, layer, queryClient } = harness();
    const { result } = renderHook(() => useChannelSections(), { wrapper: Wrapper });

    // Let the initial fetch actually SETTLE (not just show a loading-state empty
    // store) before mutating, so the optimistic patch is not clobbered by the
    // in-flight read resolving to null.
    await waitFor(() => {
      expect(queryClient.getQueryState(ACCOUNT_KEY)?.status).toBe("success");
    });
    expect(result.current.store.categories).toEqual([]);

    act(() => {
      result.current.createCategory("Team");
    });

    // Optimistic cache patch surfaces immediately on the account-scoped key.
    await waitFor(() => {
      expect(result.current.store.categories.map((c) => c.name)).toEqual(["Team"]);
    });

    // …and the writer persists it to the per-account global account data blob
    // (debounced), keyed by the same id the optimistic patch used.
    await waitFor(
      async () => {
        const raw = await layer.getGlobalAccountData(CHANNEL_SECTIONS_TYPE, USER_ID);
        expect(decodeStore(raw).store.categories.map((c) => c.name)).toEqual(["Team"]);
      },
      { timeout: 3000 },
    );
  });

  it("reflects a second-device write live via account_data.updated", async () => {
    const { Wrapper, layer } = harness();
    const { result } = renderHook(() => useChannelSections(), { wrapper: Wrapper });

    await waitFor(() => {
      expect(result.current.store.categories).toEqual([]);
    });

    // A different device writes the account-data blob directly; the router
    // invalidation must pull it into this hook's cache.
    await act(async () => {
      await layer.setGlobalAccountData(
        CHANNEL_SECTIONS_TYPE,
        { version: 1, categories: [{ id: "x", name: "Remote", order: 0 }], assignments: {} },
        USER_ID,
      );
    });

    await waitFor(() => {
      expect(result.current.store.categories.map((c) => c.name)).toEqual(["Remote"]);
    });
  });
});
