import { describe, it, expect } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { InMemoryDataLayer, type InMemoryDataLayerSeed } from "../../data/in-memory-data-layer";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { createCaptureSink, createLogger } from "../../lib/log";
import { LoggerProvider } from "../../lib/log-provider";
import { createQueryClient, QUERY_KEYS } from "../../lib/query";
import { useOwnDevices, useSignOutDevice } from "./useDevices";

const SESSION = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
};

function harness(seed?: InMemoryDataLayerSeed) {
  const dataLayer = new InMemoryDataLayer(seed);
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

describe("useOwnDevices", () => {
  it("lists the current session first with the seeded others", async () => {
    const { Wrapper } = harness({
      session: SESSION,
      devices: [{ deviceId: "LAPTOP", displayName: "Laptop", lastSeenTs: 5, verified: true }],
    });
    const { result } = renderHook(() => useOwnDevices(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.data?.map((d) => d.deviceId)).toEqual(["DEV1", "LAPTOP"]);
    expect(result.current.data?.[0]?.isCurrent).toBe(true);
    expect(result.current.data?.[1]).toMatchObject({ displayName: "Laptop", verified: true });
  });

  it("never serves the previous account's device list after an account switch", async () => {
    // Same-browser logout → login as someone else: the devices cache from the
    // first account must not render for the second one, even for a frame
    // (device names / verdicts / last-seen IPs are account-private).
    const { dataLayer, queryClient, Wrapper } = harness({
      session: SESSION,
      devices: [{ deviceId: "ALICE_LAPTOP", displayName: "Alice’s laptop" }],
    });
    const first = renderHook(() => useOwnDevices(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(first.result.current.isSuccess).toBe(true);
    });
    expect(first.result.current.data?.some((d) => d.deviceId === "ALICE_LAPTOP")).toBe(true);
    first.unmount();

    // Switch accounts the way the real flow does: logout nulls the session
    // cache (useLogout), then login writes the new DTO (useLogin). The mock's
    // logout also wipes its device list; Bob's account has only his session.
    const bob: typeof SESSION = {
      ...SESSION,
      userId: "@bob:agency.gov",
      displayName: "Bob",
      deviceId: "DEV9",
    };
    await dataLayer.logout();
    queryClient.setQueryData(QUERY_KEYS.session, null);
    dataLayer.seed({ session: bob });
    queryClient.setQueryData(QUERY_KEYS.session, bob);

    const second = renderHook(() => useOwnDevices(), { wrapper: Wrapper });
    // The very first render must NOT surface Alice's cached list to Bob.
    expect(second.result.current.data).toBeUndefined();
    await waitFor(() => {
      expect(second.result.current.isSuccess).toBe(true);
    });
    expect(second.result.current.data?.map((d) => d.deviceId)).toEqual(["DEV9"]);
  });

  it("does not fetch while disabled (the dialog is closed)", async () => {
    const { Wrapper } = harness({ session: SESSION });
    const { result } = renderHook(() => useOwnDevices({ enabled: false }), { wrapper: Wrapper });
    // Give a fetch the chance to (wrongly) happen, then confirm it never
    // started. act-wrapped: the hook's inner session query resolves during this
    // window, and that state update must not fire outside act().
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(result.current.fetchStatus).toBe("idle");
    expect(result.current.data).toBeUndefined();
  });
});

describe("useSignOutDevice", () => {
  it("removes the device and refreshes the list on success", async () => {
    const { Wrapper } = harness({
      session: SESSION,
      devices: [{ deviceId: "OLD_PHONE", displayName: "Old phone" }],
    });
    const list = renderHook(() => useOwnDevices(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(list.result.current.isSuccess).toBe(true);
    });
    expect(list.result.current.data).toHaveLength(2);

    const signOut = renderHook(() => useSignOutDevice(), { wrapper: Wrapper });
    signOut.result.current.mutate({ deviceId: "OLD_PHONE", password: "hunter2" });
    await waitFor(() => {
      expect(signOut.result.current.isSuccess).toBe(true);
    });

    await waitFor(() => {
      expect(list.result.current.data).toHaveLength(1);
    });
    expect(list.result.current.data?.[0]?.deviceId).toBe("DEV1");
  });

  it("surfaces InvalidInput (wrong/empty password) for the dialog to render inline", async () => {
    const { Wrapper } = harness({
      session: SESSION,
      devices: [{ deviceId: "OLD_PHONE" }],
    });
    const signOut = renderHook(() => useSignOutDevice(), { wrapper: Wrapper });
    signOut.result.current.mutate({ deviceId: "OLD_PHONE", password: "" });
    await waitFor(() => {
      expect(signOut.result.current.isError).toBe(true);
    });
    expect(signOut.result.current.error?.code).toBe("InvalidInput");
  });
});
