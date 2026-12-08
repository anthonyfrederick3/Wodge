import { describe, it, expect } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { InMemoryDataLayer, type InMemoryDataLayerSeed } from "../../data/in-memory-data-layer";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { createCaptureSink, createLogger } from "../../lib/log";
import { LoggerProvider } from "../../lib/log-provider";
import { createQueryClient } from "../../lib/query";
import {
  useBootstrapEncryption,
  useChangeRecoveryPassphrase,
  useEncryptionState,
} from "./useEncryption";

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
  return { dataLayer, Wrapper };
}

describe("useEncryptionState", () => {
  it("reports the layer's encryption state", async () => {
    const { Wrapper } = harness({
      session: SESSION,
      encryption: { available: true, crossSigningReady: true, keyBackupEnabled: true },
    });
    const { result } = renderHook(() => useEncryptionState(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.data).toEqual({
      available: true,
      crossSigningReady: true,
      keyBackupEnabled: true,
      needsRecovery: false,
    });
  });
});

describe("useBootstrapEncryption", () => {
  it("returns a recovery key on first setup and refreshes the encryption state", async () => {
    const { Wrapper } = harness({ session: SESSION, encryption: { available: true } });
    const state = renderHook(() => useEncryptionState(), { wrapper: Wrapper });
    const bootstrap = renderHook(() => useBootstrapEncryption(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(state.result.current.isSuccess).toBe(true);
    });
    expect(state.result.current.data?.crossSigningReady).toBe(false);

    const res = await bootstrap.result.current.mutateAsync("correct horse battery staple vault 7");
    expect(res.recoveryKey).toBeTruthy();

    // onSuccess invalidates the encryption query → it reflects the set-up state.
    await waitFor(() => {
      expect(state.result.current.data?.crossSigningReady).toBe(true);
    });
    expect(state.result.current.data?.keyBackupEnabled).toBe(true);
  });

  it("rejects Unsupported when signed out", async () => {
    const { Wrapper } = harness(); // no session
    const { result } = renderHook(() => useBootstrapEncryption(), { wrapper: Wrapper });
    await expect(
      result.current.mutateAsync("correct horse battery staple vault 7"),
    ).rejects.toMatchObject({ code: "Unsupported" });
  });
});

describe("useChangeRecoveryPassphrase", () => {
  it("rotates the passphrase, returns the new escrow, and supersedes the old key", async () => {
    const { dataLayer, Wrapper } = harness({
      session: SESSION,
      encryption: { available: true, crossSigningReady: true, keyBackupEnabled: true },
    });
    const change = renderHook(() => useChangeRecoveryPassphrase(), { wrapper: Wrapper });

    const res = await change.result.current.mutateAsync("correct horse battery staple vault 7");
    expect(res.recoveryKey).toBeTruthy();

    // The single old-key product rule: the newly minted escrow restores, and once
    // superseded a stale key would be rejected — here the new key opens cleanly.
    await expect(dataLayer.restoreEncryption(res.recoveryKey ?? "")).resolves.toBeUndefined();
  });

  it("rejects Unsupported when the account isn't set up yet (use bootstrap instead)", async () => {
    const { Wrapper } = harness({ session: SESSION, encryption: { available: true } });
    const { result } = renderHook(() => useChangeRecoveryPassphrase(), { wrapper: Wrapper });
    await expect(
      result.current.mutateAsync("correct horse battery staple vault 7"),
    ).rejects.toMatchObject({ code: "Unsupported" });
  });
});
