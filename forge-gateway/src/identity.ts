import { createProvisioningCache } from "chat-gateway-kit";

/**
 * The Matrix-user → Forgejo-identity cache, mirroring design-gateway's
 * `createIdentities`. Provisioning is idempotent and deterministic (same Matrix
 * user → same Forgejo username on every call and every replica), so an in-memory
 * store is sufficient: a cold replica re-derives the same identity. The shared
 * single-flight cache collapses concurrent first-provisions for one user into a
 * single upstream call.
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
  // A failed provision is cleared from the in-flight set rather than cached as
  // permanently pending, so it stays retryable — see `createProvisioningCache`.
  const resolve = createProvisioningCache<ForgeIdentity>({
    store: deps.store,
    provision: (matrixUserId) => deps.admin.provision(matrixUserId),
  });

  return { forUser: resolve };
};

export type Identities = ReturnType<typeof createIdentities>;
