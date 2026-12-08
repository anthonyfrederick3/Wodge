/**
 * The Matrix-user → Forgejo-identity cache, mirroring design-gateway's
 * `createIdentities`. Provisioning is idempotent and deterministic (same Matrix
 * user → same Forgejo username on every call and every replica), so an in-memory
 * store is sufficient: a cold replica re-derives the same identity. The
 * `inFlight` map collapses concurrent first-provisions for one user into a single
 * upstream call.
 */
export interface ForgeIdentity {
  /** The value injected as `X-WEBAUTH-USER` — the Forgejo user this Matrix user maps to. */
  readonly username: string;
  /** An optional Forgejo access token for API/git-HTTP calls (minted only when an admin token is configured). */
  readonly token?: string | undefined;
}

export interface IdentityStore {
  lookup(matrixUserId: string): Promise<ForgeIdentity | undefined>;
  save(matrixUserId: string, identity: ForgeIdentity): Promise<void>;
}

/** Provisions (or derives) the Forgejo identity for a Matrix user. */
export interface ForgeAdmin {
  provision(matrixUserId: string): Promise<ForgeIdentity>;
}

export interface IdentityDeps {
  readonly store: IdentityStore;
  readonly admin: ForgeAdmin;
}

export const createIdentities = (deps: IdentityDeps) => {
  const inFlight = new Map<string, Promise<ForgeIdentity>>();

  const resolve = async (matrixUserId: string): Promise<ForgeIdentity> => {
    const cached = await deps.store.lookup(matrixUserId);
    if (cached !== undefined) return cached;

    const existing = inFlight.get(matrixUserId);
    if (existing !== undefined) return existing;

    const pending = (async (): Promise<ForgeIdentity> => {
      const identity = await deps.admin.provision(matrixUserId);
      await deps.store.save(matrixUserId, identity);
      return identity;
    })();
    inFlight.set(matrixUserId, pending);
    try {
      return await pending;
    } finally {
      // Cleared whether or not it resolved: a failed provision must be retryable,
      // not cached as permanently in-flight.
      inFlight.delete(matrixUserId);
    }
  };

  return { forUser: resolve };
};

export type Identities = ReturnType<typeof createIdentities>;
