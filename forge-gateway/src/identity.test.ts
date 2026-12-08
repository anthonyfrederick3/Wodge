import { createIdentities, type ForgeAdmin } from "./identity.js";
import { createMemoryStore } from "./memory-store.js";

describe("createIdentities.forUser", () => {
  it("provisions once, then serves from the store", async () => {
    const calls: string[] = [];
    const admin: ForgeAdmin = {
      provision: async (userId) => {
        calls.push(userId);
        return { username: "mx-alice" };
      },
    };
    const ids = createIdentities({ store: createMemoryStore(), admin });
    const a = await ids.forUser("@alice:hs");
    const b = await ids.forUser("@alice:hs");
    expect(a).toEqual(b);
    expect(calls).toEqual(["@alice:hs"]);
  });

  it("dedupes concurrent first-provisions into a single upstream call", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const admin: ForgeAdmin = {
      provision: async (userId) => {
        calls.push(userId);
        await gate;
        return { username: "mx-a" };
      },
    };
    const ids = createIdentities({ store: createMemoryStore(), admin });
    const p1 = ids.forUser("@a:hs");
    const p2 = ids.forUser("@a:hs");
    release();
    await Promise.all([p1, p2]);
    expect(calls).toEqual(["@a:hs"]);
  });
});
