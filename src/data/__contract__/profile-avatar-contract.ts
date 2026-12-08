import { describe, it, expect } from "vitest";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import type { EventByType } from "@chat/contracts/events";
import { DataLayerError } from "../errors";

/** Harness for the profile-avatar contract. `signIn` makes the write permitted. */
export interface ProfileAvatarHarness {
  layer: MatrixDataLayer;
  signIn: () => void;
}

/**
 * Reusable set-profile-avatar contract. Both layers must upload the image, set
 * it on the session's `avatarMxc`, and emit `session.state` so the cached
 * session refreshes.
 */
export function describeProfileAvatarContract(
  name: string,
  makeHarness: () => ProfileAvatarHarness,
): void {
  describe(`${name} — profile avatar contract`, () => {
    it("setProfileAvatar sets the session avatarMxc and emits session.state", async () => {
      const { layer, signIn } = makeHarness();
      signIn();
      const received: EventByType<"session.state">[] = [];
      layer.subscribe("session.state", (e) => received.push(e));

      await layer.setProfileAvatar(new Blob(["img"], { type: "image/png" }));

      expect(received.length).toBeGreaterThan(0);
      const session = await layer.currentSession();
      expect(session?.avatarMxc).toBeDefined();
    });

    it("setProfileAvatar rejects with NotAuthenticated when not signed in", async () => {
      const { layer } = makeHarness(); // no signIn()
      await expect(layer.setProfileAvatar(new Blob(["img"]))).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
      );
    });

    it("uploadMedia returns an mxc uri without attaching it to anything", async () => {
      const { layer, signIn } = makeHarness();
      signIn();
      const before = (await layer.currentSession())?.avatarMxc;

      const mxc = await layer.uploadMedia(new Blob(["png"], { type: "image/png" }));

      expect(mxc).toMatch(/^mxc:\/\/.+/);
      // The point of the method: the caller writes its own event. An
      // implementation that reused setProfileAvatar would pass the shape check
      // above while silently replacing the user's avatar.
      expect((await layer.currentSession())?.avatarMxc).toBe(before);
    });

    it("uploadMedia rejects with NotAuthenticated when not signed in", async () => {
      const { layer } = makeHarness(); // no signIn()
      await expect(layer.uploadMedia(new Blob(["png"]))).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
      );
    });

    it("setDisplayName trims + sets the session displayName and emits session.state", async () => {
      const { layer, signIn } = makeHarness();
      signIn();
      const received: EventByType<"session.state">[] = [];
      layer.subscribe("session.state", (e) => received.push(e));

      await layer.setDisplayName("  New Name  ");

      expect(received.length).toBeGreaterThan(0);
      const session = await layer.currentSession();
      expect(session?.displayName).toBe("New Name");
    });

    it("setDisplayName rejects an empty name with InvalidInput", async () => {
      const { layer, signIn } = makeHarness();
      signIn();
      await expect(layer.setDisplayName("   ")).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "InvalidInput",
      );
    });

    it("setDisplayName rejects with NotAuthenticated when not signed in", async () => {
      const { layer } = makeHarness(); // no signIn()
      await expect(layer.setDisplayName("Name")).rejects.toSatisfy(
        (e) => DataLayerError.is(e) && e.code === "NotAuthenticated",
      );
    });
  });
}
