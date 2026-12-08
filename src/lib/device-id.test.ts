import { afterEach, describe, it, expect } from "vitest";
import { clearPersistedDeviceId, readPersistedDeviceId, writePersistedDeviceId } from "./device-id";

const SERVER = "https://chat.agency.gov";

afterEach(() => {
  localStorage.clear();
});

describe("persisted device id", () => {
  it("round-trips a device id per (server, user)", () => {
    expect(readPersistedDeviceId(SERVER, "alice")).toBeNull();
    writePersistedDeviceId(SERVER, "alice", "DEV_ABC");
    expect(readPersistedDeviceId(SERVER, "alice")).toBe("DEV_ABC");
  });

  it("normalizes the user to a localpart, so @alice:domain and alice share an entry", () => {
    writePersistedDeviceId(SERVER, "@alice:agency.gov", "DEV_ABC");
    expect(readPersistedDeviceId(SERVER, "alice")).toBe("DEV_ABC");
  });

  it("scopes entries by server and by user", () => {
    writePersistedDeviceId(SERVER, "alice", "DEV_A");
    writePersistedDeviceId(SERVER, "bob", "DEV_B");
    writePersistedDeviceId("https://other.gov", "alice", "DEV_OTHER");
    expect(readPersistedDeviceId(SERVER, "alice")).toBe("DEV_A");
    expect(readPersistedDeviceId(SERVER, "bob")).toBe("DEV_B");
    expect(readPersistedDeviceId("https://other.gov", "alice")).toBe("DEV_OTHER");
  });

  it("clears an entry", () => {
    writePersistedDeviceId(SERVER, "alice", "DEV_ABC");
    clearPersistedDeviceId(SERVER, "alice");
    expect(readPersistedDeviceId(SERVER, "alice")).toBeNull();
  });

  it("degrades gracefully when localStorage is unavailable", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    // Simulate storage throwing on access (private mode / sandboxed).
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("denied");
      },
    });
    try {
      expect(() => {
        writePersistedDeviceId(SERVER, "alice", "DEV_ABC");
      }).not.toThrow();
      expect(readPersistedDeviceId(SERVER, "alice")).toBeNull();
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
    }
  });
});
