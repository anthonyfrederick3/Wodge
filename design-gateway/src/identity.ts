/**
 * Chat identity → Penpot identity.
 *
 * The product requirement this implements: signing into Chat is the only sign-in.
 * A user never sees a Penpot login, never holds a Penpot password, and never
 * receives a Penpot credential in the browser. The gateway keeps one Penpot
 * profile per Matrix user and holds that profile's credential server-side.
 *
 * Deterministic, so the mapping is a fact rather than a race: the same Matrix
 * user resolves to the same Penpot profile on every call, from any replica, and
 * provisioning twice is the same as provisioning once. Presence and authorship
 * inside the editor stay coherent because of it — a user who is two profiles is
 * two people to Penpot.
 */

export interface PenpotIdentity {
  readonly profileId: string;
  /**
   * The credential the gateway injects upstream. Server-side only: it is a real
   * Penpot session for that profile, which is exactly why the browser must never
   * see it — it is profile-wide, and every board of that user shares it.
   */
  readonly credential: string;
}

export interface IdentityStore {
  /** Existing mapping, or undefined if this user has never opened a design board. */
  lookup(matrixUserId: string): Promise<PenpotIdentity | undefined>;
  save(matrixUserId: string, identity: PenpotIdentity): Promise<void>;
}

export interface PenpotAdmin {
  /**
   * Create (or find) the Penpot profile for a Matrix user and mint a credential
   * for it. Runs against Penpot's shared-key management API — a separate
   * internal authentication path from the session path, and one the browser has
   * no route to.
   */
  provision(matrixUserId: string): Promise<PenpotIdentity>;
  /**
   * Ensure the profile may reach this file at all: the admission relation, and
   * return the mount target (the file, its page, and its team).
   *
   * Admission is not authorisation. It says "this profile can address this file";
   * whether the caller may READ or WRITE it is decided per request by the gateway
   * from the live Matrix grant. Penpot's row is deliberately not downgraded when
   * a user is demoted — a second copy of authority is a second thing to keep
   * coherent, and keeping it coherent is the problem this design removed.
   *
   * Returns the target because admission is where the file is created on first
   * open, so it is the one place that knows the page and team the client cannot
   * derive.
   */
  admit(profileId: string, fileId: string): Promise<MountTarget>;
}

/** The mount target the editor needs, all server-derived. */
export interface MountTarget {
  readonly fileId: string;
  readonly pageId: string;
  readonly teamId: string;
}

export interface IdentityDeps {
  readonly store: IdentityStore;
  readonly admin: PenpotAdmin;
}

export const createIdentities = (deps: IdentityDeps) => {
  /**
   * In-flight provisioning, collapsed per user.
   *
   * Two boards opened at once would otherwise race to create the same profile,
   * and Penpot would answer the loser with a duplicate-email error — a failure
   * that looks like an outage and is really just impatience.
   */
  const inFlight = new Map<string, Promise<PenpotIdentity>>();

  const resolve = async (matrixUserId: string): Promise<PenpotIdentity> => {
    const existing = await deps.store.lookup(matrixUserId);
    if (existing !== undefined) return existing;

    const pending = inFlight.get(matrixUserId);
    if (pending !== undefined) return pending;

    const work = (async () => {
      const identity = await deps.admin.provision(matrixUserId);
      await deps.store.save(matrixUserId, identity);
      return identity;
    })().finally(() => {
      inFlight.delete(matrixUserId);
    });

    inFlight.set(matrixUserId, work);
    return work;
  };

  return {
    /**
     * The identity to inject for this user and board, provisioning and admitting
     * on first use. Called at ticket mint, never on the hot path.
     */
    forBoard: async (
      matrixUserId: string,
      fileId: string,
    ): Promise<PenpotIdentity & { target: MountTarget }> => {
      const identity = await resolve(matrixUserId);
      const target = await deps.admin.admit(identity.profileId, fileId);
      return { ...identity, target };
    },

    /** The identity alone, for a request that already has a ticket. */
    forUser: resolve,
  };
};

export type Identities = ReturnType<typeof createIdentities>;
