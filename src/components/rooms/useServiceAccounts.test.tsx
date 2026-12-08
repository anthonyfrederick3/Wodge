import { describe, it, expect } from "vitest";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../../lib/config";
import { ConfigProvider } from "../../lib/config-provider";
import {
  excludeServiceAccounts,
  selectServiceAccounts,
  useServiceAccounts,
} from "./useServiceAccounts";

const person = (userId: string) => ({ userId });

describe("excludeServiceAccounts", () => {
  it("drops the members that are service accounts and keeps everyone else", () => {
    const members = [person("@alice:x"), person("@jam-sync:x"), person("@bob:x")];
    const kept = excludeServiceAccounts(members, new Set(["@jam-sync:x"]));
    expect(kept.map((m) => m.userId)).toEqual(["@alice:x", "@bob:x"]);
  });

  it("returns every member when no service is configured", () => {
    const members = [person("@alice:x"), person("@bob:x")];
    expect(excludeServiceAccounts(members, new Set())).toEqual(members);
  });
});

describe("selectServiceAccounts", () => {
  it("returns only the members that are service accounts", () => {
    const members = [person("@alice:x"), person("@jam-sync:x"), person("@design-sync:x")];
    const services = selectServiceAccounts(members, new Set(["@jam-sync:x", "@design-sync:x"]));
    expect(services.map((m) => m.userId)).toEqual(["@jam-sync:x", "@design-sync:x"]);
  });

  it("returns nothing when no service is configured", () => {
    expect(selectServiceAccounts([person("@alice:x")], new Set())).toEqual([]);
  });
});

describe("useServiceAccounts", () => {
  const wrapperFor =
    (config: RuntimeConfig) =>
    ({ children }: { children: ReactNode }) => (
      <ConfigProvider config={config}>{children}</ConfigProvider>
    );

  it("reads both configured service principals from the runtime config", () => {
    const { result } = renderHook(() => useServiceAccounts(), {
      wrapper: wrapperFor({
        ...DEFAULT_CONFIG,
        boardServiceUserId: "@jam-sync:x",
        designServiceUserId: "@design-sync:x",
      }),
    });
    expect([...result.current].sort()).toEqual(["@design-sync:x", "@jam-sync:x"]);
  });

  it("is empty when no service is configured", () => {
    const { result } = renderHook(() => useServiceAccounts(), {
      wrapper: wrapperFor(DEFAULT_CONFIG),
    });
    expect(result.current.size).toBe(0);
  });

  it("keeps a stable reference across renders so consumers' memos hold", () => {
    const { result, rerender } = renderHook(() => useServiceAccounts(), {
      wrapper: wrapperFor({ ...DEFAULT_CONFIG, boardServiceUserId: "@jam-sync:x" }),
    });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
