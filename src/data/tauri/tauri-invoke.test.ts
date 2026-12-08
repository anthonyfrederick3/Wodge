import { describe, it, expect, vi, beforeEach } from "vitest";
import { DataLayerError } from "../errors";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args?: Record<string, unknown>): Promise<unknown> =>
    invokeMock(command, args) as Promise<unknown>,
}));

// Imported after the mock is registered.
const { invoke, unsupported } = await import("./tauri-invoke");

describe("tauri invoke()", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("passes the command + args through and returns the result", async () => {
    invokeMock.mockResolvedValue({ userId: "@a:x" });
    const out = await invoke("get_room", { roomId: "!r" });
    expect(invokeMock).toHaveBeenCalledWith("get_room", { roomId: "!r" });
    expect(out).toEqual({ userId: "@a:x" });
  });

  it("maps a structured command error to a DataLayerError with its code", async () => {
    invokeMock.mockRejectedValue({ code: "Forbidden", message: "nope" });
    await expect(invoke("x")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "Forbidden" && e.message === "nope",
    );
  });

  it("degrades an unknown/foreign code to ServerError", async () => {
    invokeMock.mockRejectedValue({ code: "Wat", message: "m" });
    await expect(invoke("x")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "ServerError",
    );
  });

  it("maps a non-structured rejection (a Rust panic string) to ServerError", async () => {
    invokeMock.mockRejectedValue("kaboom");
    await expect(invoke("x")).rejects.toSatisfy(
      (e) => DataLayerError.is(e) && e.code === "ServerError" && e.message === "kaboom",
    );
  });
});

describe("unsupported()", () => {
  it("rejects (not throws) with an Unsupported DataLayerError naming the method", async () => {
    await expect(unsupported("enablePush")).rejects.toSatisfy(
      (e) =>
        DataLayerError.is(e) &&
        e.code === "Unsupported" &&
        /enablePush.*not yet implemented/.test(e.message),
    );
  });
});
