import { describe, expect, it, vi } from "vitest";
import { createIdentities, type PenpotIdentity } from "./identity.js";

const identity = (profileId: string): PenpotIdentity => ({
  profileId,
  credential: `cred-${profileId}`,
});

const harness = (
  over: { existing?: Map<string, PenpotIdentity>; provisionDelayMs?: number } = {},
) => {
  const saved = over.existing ?? new Map<string, PenpotIdentity>();
  let created = 0;
  const provision = vi.fn(async (matrixUserId: string) => {
    created += 1;
    if (over.provisionDelayMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, over.provisionDelayMs));
    }
    return identity(`profile-${created}-for-${matrixUserId}`);
  });
  const admit = vi.fn(async (_profileId: string, fileId: string) => ({
    fileId,
    pageId: "page-1",
    teamId: "team-1",
  }));
  const identities = createIdentities({
    store: {
      lookup: async (id) => saved.get(id),
      save: async (id, value) => {
        saved.set(id, value);
      },
    },
    admin: { provision, admit },
  });
  return { identities, provision, admit, saved };
};

describe("provisioning", () => {
  it("provisions a Penpot profile on first use — the user never signs in to Penpot", () => {
    const { identities, provision } = harness();
    return identities.forBoard("@alice:example.org", "file-1").then((result) => {
      expect(provision).toHaveBeenCalledOnce();
      expect(result.profileId).toContain("alice");
    });
  });

  it("reuses the same profile on later boards, so a user is one person to Penpot", async () => {
    const { identities, provision } = harness();
    const first = await identities.forBoard("@alice:example.org", "file-1");
    const second = await identities.forBoard("@alice:example.org", "file-2");
    expect(provision).toHaveBeenCalledOnce();
    expect(second.profileId).toEqual(first.profileId);
  });

  it("gives different users different profiles", async () => {
    const { identities } = harness();
    const alice = await identities.forBoard("@alice:example.org", "file-1");
    const bob = await identities.forBoard("@bob:example.org", "file-1");
    expect(alice.profileId).not.toEqual(bob.profileId);
  });

  /**
   * Opening two boards at once must not race into two profiles: Penpot would
   * reject the second on a duplicate email, and the failure would look like an
   * outage rather than the impatience it is.
   */
  it("collapses concurrent first-use into one provisioning call", async () => {
    const { identities, provision } = harness({ provisionDelayMs: 10 });
    const [a, b] = await Promise.all([
      identities.forBoard("@alice:example.org", "file-1"),
      identities.forBoard("@alice:example.org", "file-2"),
    ]);
    expect(provision).toHaveBeenCalledOnce();
    expect(a.profileId).toEqual(b.profileId);
  });
});

describe("admission", () => {
  it("admits the profile to each board it opens", async () => {
    const { identities, admit } = harness();
    await identities.forBoard("@alice:example.org", "file-1");
    await identities.forBoard("@alice:example.org", "file-2");
    expect(admit).toHaveBeenCalledTimes(2);
    expect(admit).toHaveBeenLastCalledWith(expect.stringContaining("alice"), "file-2");
  });

  /**
   * Admission says "this profile can address this file". It carries no capability
   * — read vs write is decided per request from the live Matrix grant — so it is
   * re-asserted idempotently rather than varied by role.
   */
  it("re-admits idempotently for a board already opened", async () => {
    const { identities, admit } = harness();
    await identities.forBoard("@alice:example.org", "file-1");
    await identities.forBoard("@alice:example.org", "file-1");
    expect(admit).toHaveBeenCalledTimes(2);
    expect(admit).toHaveBeenNthCalledWith(2, expect.any(String), "file-1");
  });
});

describe("credential containment", () => {
  it("keeps the Penpot credential on the identity, never derived from anything the client sent", async () => {
    const { identities } = harness();
    const result = await identities.forBoard("@alice:example.org", "file-1");
    // The credential is whatever the admin path minted; nothing about it is
    // client-influenced. This is the value the gateway injects upstream and the
    // one the browser must never see.
    expect(result.credential).toEqual(`cred-${result.profileId}`);
  });
});
