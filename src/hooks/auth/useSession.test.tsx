import { describe, it, expect } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { SessionDTO } from "@chat/contracts/dtos/auth";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { createCaptureSink, createLogger } from "../../lib/log";
import { LoggerProvider } from "../../lib/log-provider";
import { createQueryClient, QUERY_KEYS } from "../../lib/query";
import { useLogout, useSession } from "./useSession";

const SESSION: SessionDTO = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function harness(initialSession: SessionDTO | null = null) {
  const dataLayer = new InMemoryDataLayer({ session: initialSession });
  const queryClient = createQueryClient();
  const captureSink = createCaptureSink();
  const logger = createLogger({ sinks: [captureSink] });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <LoggerProvider logger={logger}>
          <DataLayerProvider dataLayer={dataLayer}>{children}</DataLayerProvider>
        </LoggerProvider>
      </QueryClientProvider>
    );
  }
  return { dataLayer, queryClient, Wrapper, logEntries: captureSink.entries };
}

describe("useSession", () => {
  it("resolves to null when no session exists", async () => {
    const { Wrapper } = harness(null);
    const { result } = renderHook(() => useSession(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.data).toBeNull();
  });

  it("resolves to the SessionDTO when one is present", async () => {
    const { Wrapper } = harness(SESSION);
    const { result } = renderHook(() => useSession(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.data).toEqual(SESSION);
  });
});

describe("useLogout", () => {
  it("optimistically clears the session cache on success", async () => {
    const { Wrapper, queryClient } = harness(SESSION);
    const { result: sessionHook } = renderHook(() => useSession(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(sessionHook.current.data).toEqual(SESSION);
    });

    const { result: logoutHook } = renderHook(() => useLogout(), { wrapper: Wrapper });
    await act(async () => {
      await logoutHook.current.mutateAsync();
    });

    expect(queryClient.getQueryData(["session"])).toBeNull();
  });

  it("invalidates the session query so subsequent reads pull fresh state", async () => {
    const { Wrapper, dataLayer } = harness(SESSION);
    const { result: sessionHook } = renderHook(() => useSession(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(sessionHook.current.data).toEqual(SESSION);
    });

    const { result: logoutHook } = renderHook(() => useLogout(), { wrapper: Wrapper });
    await act(async () => {
      await logoutHook.current.mutateAsync();
    });

    // Data layer has actually been logged out — re-querying confirms it.
    await expect(dataLayer.currentSession()).resolves.toBeNull();
    await waitFor(() => {
      expect(sessionHook.current.data).toBeNull();
    });
  });

  it("purges every cached query on logout (nothing leaks into the next account)", async () => {
    const { Wrapper, queryClient } = harness(SESSION);
    // Simulate a session's worth of cached, account-scoped data across key
    // families (room list, an open timeline page, the devices surface).
    queryClient.setQueryData(["rooms", {}], { items: [{ id: "!a:agency.gov" }] });
    queryClient.setQueryData(["timeline", "!a:agency.gov"], { events: [] });
    queryClient.setQueryData(QUERY_KEYS.devices(SESSION.userId), [{ deviceId: "DEV1" }]);

    const { result } = renderHook(() => useLogout(), { wrapper: Wrapper });
    await act(async () => {
      await result.current.mutateAsync();
    });

    // A same-browser next sign-in (possibly another user) must find no cached
    // data to be served synchronously while its own fetches run.
    expect(queryClient.getQueryData(["rooms", {}])).toBeUndefined();
    expect(queryClient.getQueryData(["timeline", "!a:agency.gov"])).toBeUndefined();
    expect(queryClient.getQueryData(QUERY_KEYS.devices(SESSION.userId))).toBeUndefined();
    // The session entry is re-seeded as an explicit null so the login screen
    // renders immediately, without a refetch flash.
    expect(queryClient.getQueryData(["session"])).toBeNull();
  });

  it("emits attempt + success log entries", async () => {
    const { Wrapper, logEntries } = harness(SESSION);
    const { result } = renderHook(() => useLogout(), { wrapper: Wrapper });
    await act(async () => {
      await result.current.mutateAsync();
    });

    const messages = logEntries.map((e) => e.message);
    expect(messages).toContain("Logout attempt");
    expect(messages).toContain("Logout succeeded");
  });
});
