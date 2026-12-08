import { createFakeHomeserver } from "./matrix-ceremony-harness";
import { ceremonyClientOf } from "./ceremony-client";

const FAC = "@fac:example.org";
const ROOM = "!board:example.org";

describe("ceremonyClientOf", () => {
  it("answers null for a layer without the accessor", () => {
    // The honest absence: Tauri and InMemory simply lack the method.
    expect(ceremonyClientOf({})).toBeNull();
    expect(ceremonyClientOf(null)).toBeNull();
    expect(ceremonyClientOf(undefined)).toBeNull();
    // A same-named field that is not callable is not the accessor.
    expect(ceremonyClientOf({ ceremonyClient: "yes" })).toBeNull();
  });

  it("answers the client for a layer that implements it", () => {
    const client = createFakeHomeserver(ROOM).clientFor(FAC);
    expect(ceremonyClientOf({ ceremonyClient: () => client })).toBe(client);
    // …and passes a signed-out layer's null through.
    expect(ceremonyClientOf({ ceremonyClient: () => null })).toBeNull();
  });
});
