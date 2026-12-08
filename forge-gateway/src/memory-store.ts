import type { ForgeIdentity, IdentityStore } from "./identity.js";

/**
 * In-memory identity store. Sufficient because provisioning is deterministic and
 * idempotent (see identity.ts): a restart re-derives the same identity on next
 * use. A shared store is only worth it if provisioning cost matters at scale — it
 * does not yet.
 */
export const createMemoryStore = (): IdentityStore => {
  const identities = new Map<string, ForgeIdentity>();
  return {
    lookup: (matrixUserId) => Promise.resolve(identities.get(matrixUserId)),
    save: (matrixUserId, identity) => {
      identities.set(matrixUserId, identity);
      return Promise.resolve();
    },
  };
};
