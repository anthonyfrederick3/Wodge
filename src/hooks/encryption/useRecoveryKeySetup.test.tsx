import { describe, it, expect, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { InMemoryDataLayer, type InMemoryDataLayerSeed } from "../../data/in-memory-data-layer";
import { DataLayerError } from "../../data/errors";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { createCaptureSink, createLogger } from "../../lib/log";
import { LoggerProvider } from "../../lib/log-provider";
import { createQueryClient } from "../../lib/query";
import { useEncryptionState } from "./useEncryption";
import { useRecoveryKeySetup } from "./useRecoveryKeySetup";

const SESSION = {
  userId: "@alice:agency.gov",
  displayName: "Alice",
  serverUrl: "https://chat.agency.gov",
  deviceId: "DEV1",
  authType: "password" as const,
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

describe("useRecoveryKeySetup", () => {
  it("offers the setup dialog when bootstrap is needed and reveals the escrow until acknowledged", async () => {
    const { dataLayer, Wrapper } = harness({ session: SESSION, encryption: { available: true } });
    const spy = vi.spyOn(dataLayer, "bootstrapEncryption");
    const { result } = renderHook(() => useRecoveryKeySetup(), { wrapper: Wrapper });

    // The passphrase dialog is offered, but nothing bootstraps invisibly.
    await waitFor(() => {
      expect(result.current.showSetup).toBe(true);
    });
    expect(spy).not.toHaveBeenCalled();
    expect(result.current.setupRecoveryKey).toBeNull();
    expect(result.current.signOutBlocked).toBe(false);

    // Submitting a strong passphrase bootstraps WITH that passphrase and reveals
    // the escrow; secret material on screen blocks sign-out until acknowledged.
    act(() => {
      result.current.setup("correct horse battery staple vault 7");
    });
    await waitFor(() => {
      expect(result.current.setupSucceeded).toBe(true);
    });
    expect(spy).toHaveBeenCalledWith("correct horse battery staple vault 7");
    expect(result.current.setupRecoveryKey).not.toBeNull();
    expect(result.current.signOutBlocked).toBe(true);
    expect(result.current.showSetup).toBe(true);

    act(() => {
      result.current.acknowledgeSetup();
    });
    expect(result.current.showSetup).toBe(false);
    expect(result.current.setupRecoveryKey).toBeNull();
    expect(result.current.signOutBlocked).toBe(false);
  });

  it("does nothing when encryption is already set up", async () => {
    const { dataLayer, Wrapper } = harness({
      session: SESSION,
      encryption: { available: true, crossSigningReady: true, keyBackupEnabled: true },
    });
    const spy = vi.spyOn(dataLayer, "bootstrapEncryption");
    const { result } = renderHook(
      () => ({ setup: useRecoveryKeySetup(), enc: useEncryptionState() }),
      { wrapper: Wrapper },
    );
    await waitFor(() => {
      expect(result.current.enc.isSuccess).toBe(true);
    });
    expect(spy).not.toHaveBeenCalled();
    expect(result.current.setup.pendingRecoveryKey).toBeNull();
    expect(result.current.setup.signOutBlocked).toBe(false);
  });

  it("stays idle when signed out", async () => {
    const { dataLayer, Wrapper } = harness(); // no session
    const spy = vi.spyOn(dataLayer, "bootstrapEncryption");
    const { result } = renderHook(
      () => ({ setup: useRecoveryKeySetup(), enc: useEncryptionState() }),
      { wrapper: Wrapper },
    );
    await waitFor(() => {
      expect(result.current.enc.isSuccess).toBe(true);
    });
    expect(spy).not.toHaveBeenCalled();
    expect(result.current.setup.pendingRecoveryKey).toBeNull();
  });

  it("offers the setup dialog when key backup is missing even if cross-signing is ready", async () => {
    const { dataLayer, Wrapper } = harness({
      session: SESSION,
      encryption: { available: true, crossSigningReady: true, keyBackupEnabled: false },
    });
    const spy = vi.spyOn(dataLayer, "bootstrapEncryption");
    const { result } = renderHook(() => useRecoveryKeySetup(), { wrapper: Wrapper });

    // A missing key backup still needs setup — but it waits for the passphrase,
    // never an invisible auto-bootstrap.
    await waitFor(() => {
      expect(result.current.showSetup).toBe(true);
    });
    expect(spy).not.toHaveBeenCalled();

    act(() => {
      result.current.setup("correct horse battery staple vault 7");
    });
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(result.current.setupRecoveryKey).not.toBeNull();
    });
  });

  it("prompts to restore (not bootstrap) on a needs-recovery device", async () => {
    const { dataLayer, Wrapper } = harness({
      session: SESSION,
      encryption: { available: true, crossSigningReady: false, needsRecovery: true },
    });
    const bootstrapSpy = vi.spyOn(dataLayer, "bootstrapEncryption");
    const { result } = renderHook(() => useRecoveryKeySetup(), { wrapper: Wrapper });

    await waitFor(() => {
      expect(result.current.showRestore).toBe(true);
    });
    expect(result.current.offerRestore).toBe(true);
    // Must NOT auto-bootstrap over an already-set-up account.
    expect(bootstrapSpy).not.toHaveBeenCalled();
    expect(result.current.pendingRecoveryKey).toBeNull();

    // Dismiss hides the auto-prompt but keeps the account-menu affordance; reopen works.
    act(() => {
      result.current.dismissRestore();
    });
    expect(result.current.showRestore).toBe(false);
    expect(result.current.offerRestore).toBe(true);
    act(() => {
      result.current.openRestore();
    });
    expect(result.current.showRestore).toBe(true);
  });

  it("classifies restore failures: bad code vs transient, and blocks sign-out mid-restore", async () => {
    const { dataLayer, Wrapper } = harness({
      session: SESSION,
      encryption: { available: true, needsRecovery: true },
    });
    let release: () => void = () => undefined;
    const spy = vi
      .spyOn(dataLayer, "restoreEncryption")
      .mockRejectedValueOnce(DataLayerError.of("InvalidInput", "bad code"))
      .mockRejectedValueOnce(DataLayerError.of("NetworkError", "offline"))
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            release = res;
          }),
      );
    const { result } = renderHook(() => useRecoveryKeySetup(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.showRestore).toBe(true);
    });

    // Wrong code → "code".
    act(() => {
      result.current.restore("wrong");
    });
    await waitFor(() => {
      expect(result.current.restoreErrorKind).toBe("code");
    });

    // Transient failure → "transient" (NOT reported as a bad code).
    act(() => {
      result.current.restore("right-but-offline");
    });
    await waitFor(() => {
      expect(result.current.restoreErrorKind).toBe("transient");
    });

    // In-flight restore blocks sign-out.
    act(() => {
      result.current.restore("right");
    });
    await waitFor(() => {
      expect(result.current.restoring).toBe(true);
    });
    expect(result.current.signOutBlocked).toBe(true);
    act(() => {
      release();
    });
    await waitFor(() => {
      expect(result.current.restoring).toBe(false);
    });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("does not offer or open the lost-code reset flow", async () => {
    const { dataLayer, Wrapper } = harness({
      session: SESSION,
      encryption: { available: true, needsRecovery: true },
    });
    const spy = vi.spyOn(dataLayer, "resetEncryption");
    const { result } = renderHook(() => useRecoveryKeySetup(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.showRestore).toBe(true);
    });

    act(() => {
      result.current.openReset();
    });
    expect(result.current.canReset).toBe(false);
    expect(result.current.showReset).toBe(false);
    expect(result.current.showRestore).toBe(true);
    expect(result.current.pendingRecoveryKey).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not offer reset to password or SSO sessions", async () => {
    const pw = harness({ session: SESSION, encryption: { available: true, needsRecovery: true } });
    const pwHook = renderHook(() => useRecoveryKeySetup(), { wrapper: pw.Wrapper });
    await waitFor(() => {
      expect(pwHook.result.current.showRestore).toBe(true);
    });
    expect(pwHook.result.current.canReset).toBe(false);

    const sso = harness({
      session: { ...SESSION, authType: "sso" },
      encryption: { available: true, needsRecovery: true },
    });
    const ssoHook = renderHook(() => useRecoveryKeySetup(), { wrapper: sso.Wrapper });
    await waitFor(() => {
      expect(ssoHook.result.current.showRestore).toBe(true);
    });
    expect(ssoHook.result.current.canReset).toBe(false);
  });

  it("classifies direct reset failures as transient while reset remains closed", async () => {
    const { dataLayer, Wrapper } = harness({
      session: SESSION,
      encryption: { available: true, needsRecovery: true },
    });
    vi.spyOn(dataLayer, "resetEncryption").mockRejectedValueOnce(
      DataLayerError.of("Unsupported", "reset unavailable"),
    );
    const { result } = renderHook(() => useRecoveryKeySetup(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(result.current.showRestore).toBe(true);
    });
    act(() => {
      result.current.openReset();
    });

    act(() => {
      result.current.reset("hunter2");
    });
    await waitFor(() => {
      expect(result.current.resetErrorKind).toBe("transient");
    });
    expect(result.current.showReset).toBe(false);
  });

  it("surfaces a retryable error when setup fails, and re-running setup recovers", async () => {
    const { dataLayer, Wrapper } = harness({ session: SESSION, encryption: { available: true } });
    const spy = vi
      .spyOn(dataLayer, "bootstrapEncryption")
      .mockRejectedValueOnce(DataLayerError.of("NetworkError", "boom"))
      .mockResolvedValueOnce({ recoveryKey: "EsRecoveredKey" });
    const { result } = renderHook(() => useRecoveryKeySetup(), { wrapper: Wrapper });

    await waitFor(() => {
      expect(result.current.showSetup).toBe(true);
    });

    // First attempt fails → a transient error is surfaced, no escrow, sign-out is
    // NOT blocked (nothing was set up), and the setup surface stays open to retry.
    act(() => {
      result.current.setup("correct horse battery staple vault 7");
    });
    await waitFor(() => {
      expect(result.current.setupErrorKind).toBe("transient");
    });
    expect(result.current.setupRecoveryKey).toBeNull();
    expect(result.current.signOutBlocked).toBe(false);
    expect(result.current.showSetup).toBe(true);

    // Re-running setup (the dialog's retry) succeeds → the escrow surfaces.
    act(() => {
      result.current.setup("correct horse battery staple vault 7");
    });
    await waitFor(() => {
      expect(result.current.setupRecoveryKey).toBe("EsRecoveredKey");
    });
    expect(result.current.setupSucceeded).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
