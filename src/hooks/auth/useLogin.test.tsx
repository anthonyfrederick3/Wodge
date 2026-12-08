import { describe, it, expect, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { InMemoryDataLayer } from "../../data/in-memory-data-layer";
import { DataLayerProvider } from "../../data/data-layer-provider";
import { DataLayerError } from "../../data/errors";
import { createCaptureSink, createLogger } from "../../lib/log";
import { LoggerProvider } from "../../lib/log-provider";
import { createQueryClient } from "../../lib/query";
import { getToasts, resetToasts } from "../../lib/toast";
import { resolveMediaBlob, clearMediaBlobCache } from "../media/media-blob-cache";
import { useSession } from "./useSession";
import { usePasswordLogin } from "./useLogin";

function harness() {
  const dataLayer = new InMemoryDataLayer();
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

describe("usePasswordLogin", () => {
  it("primes the session cache on success", async () => {
    const { Wrapper, queryClient } = harness();
    const { result } = renderHook(() => usePasswordLogin(), { wrapper: Wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        server: "https://chat.agency.gov",
        username: "@alice:agency.gov",
        password: "secret",
      });
    });

    const cached = queryClient.getQueryData<{ userId: string } | null>(["session"]);
    expect(cached?.userId).toBe("@alice:agency.gov");
  });

  it("clears the media blob cache on success (no prior-session blob reuse)", async () => {
    clearMediaBlobCache();
    const fetcher = vi.fn().mockResolvedValue(new Blob(["x"]));
    // Prime the cache as if a prior session had fetched an avatar.
    await resolveMediaBlob("mxc://prior/avatar", fetcher);

    const { Wrapper } = harness();
    const { result } = renderHook(() => usePasswordLogin(), { wrapper: Wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        server: "https://chat.agency.gov",
        username: "@alice:agency.gov",
        password: "secret",
      });
    });

    // The prior blob is gone — re-resolving refetches.
    await resolveMediaBlob("mxc://prior/avatar", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("propagates DataLayerError on InvalidInput so the form can render the code", async () => {
    const { Wrapper } = harness();
    const { result } = renderHook(() => usePasswordLogin(), { wrapper: Wrapper });

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          server: "https://chat.agency.gov",
          username: "",
          password: "secret",
        }),
      ).rejects.toSatisfy((err: unknown) => DataLayerError.is(err) && err.code === "InvalidInput");
    });

    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    const err = result.current.error;
    expect(err instanceof DataLayerError && err.code).toBe("InvalidInput");
  });

  it("does not raise an error toast on failure (the form shows it inline)", async () => {
    resetToasts();
    const { Wrapper } = harness();
    const { result } = renderHook(() => usePasswordLogin(), { wrapper: Wrapper });
    await act(async () => {
      await expect(
        result.current.mutateAsync({
          server: "https://chat.agency.gov",
          username: "",
          password: "secret",
        }),
      ).rejects.toBeTruthy();
    });
    expect(getToasts()).toEqual([]);
  });

  it("makes useSession pick up the signed-in state after a successful login", async () => {
    const { Wrapper } = harness();
    const { result: sessionHook } = renderHook(() => useSession(), { wrapper: Wrapper });
    await waitFor(() => {
      expect(sessionHook.current.isSuccess).toBe(true);
    });
    expect(sessionHook.current.data).toBeNull();

    const { result: loginHook } = renderHook(() => usePasswordLogin(), { wrapper: Wrapper });
    await act(async () => {
      await loginHook.current.mutateAsync({
        server: "https://chat.agency.gov",
        username: "@alice:agency.gov",
        password: "secret",
      });
    });

    await waitFor(() => {
      expect(sessionHook.current.data?.userId).toBe("@alice:agency.gov");
    });
  });

  describe("logging", () => {
    it("emits attempt + success entries on a successful login (no credentials leak)", async () => {
      const { Wrapper, logEntries } = harness();
      const { result } = renderHook(() => usePasswordLogin(), { wrapper: Wrapper });

      await act(async () => {
        await result.current.mutateAsync({
          server: "https://chat.agency.gov",
          username: "@alice:agency.gov",
          password: "supersecret",
        });
      });

      const messages = logEntries.map((e) => e.message);
      expect(messages).toContain("Password login attempt");
      expect(messages).toContain("Password login succeeded");

      // The scrubber should keep credentials and identifiers out of the
      // emitted payloads. Nothing should contain the password or username.
      const serialized = JSON.stringify(logEntries);
      expect(serialized).not.toContain("supersecret");
      expect(serialized).not.toContain("@alice:agency.gov");
    });

    it("emits attempt + failed entries with the AppErrorCode when login rejects", async () => {
      const { Wrapper, logEntries } = harness();
      const { result } = renderHook(() => usePasswordLogin(), { wrapper: Wrapper });

      await act(async () => {
        await expect(
          result.current.mutateAsync({
            server: "https://chat.agency.gov",
            username: "",
            password: "x",
          }),
        ).rejects.toBeDefined();
      });

      const failed = logEntries.find((e) => e.message === "Password login failed");
      expect(failed).toBeDefined();
      expect(failed?.level).toBe("warn");
      expect(failed?.payload).toMatchObject({ code: "InvalidInput" });
    });
  });
});
