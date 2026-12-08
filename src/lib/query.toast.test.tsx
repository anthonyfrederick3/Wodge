import { describe, it, expect, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, useMutation } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createQueryClient } from "./query";
import { getToasts, resetToasts } from "./toast";

beforeEach(() => {
  resetToasts();
});

function wrapper() {
  const qc = createQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

describe("createQueryClient mutation error toasts", () => {
  it("surfaces a failing mutation as an error toast carrying its message", async () => {
    const { result } = renderHook(
      () => useMutation({ mutationFn: () => Promise.reject(new Error("Forbidden: nope")) }),
      { wrapper: wrapper() },
    );
    result.current.mutate();
    await waitFor(() => {
      expect(getToasts().map((t) => t.message)).toContain("Forbidden: nope");
    });
  });

  it("does not toast when the mutation opts out via meta.suppressErrorToast", async () => {
    const { result } = renderHook(
      () =>
        useMutation({
          meta: { suppressErrorToast: true },
          mutationFn: () => Promise.reject(new Error("hidden")),
        }),
      { wrapper: wrapper() },
    );
    result.current.mutate();
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(getToasts()).toEqual([]);
  });
});
