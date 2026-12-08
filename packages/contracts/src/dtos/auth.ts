/**
 * A single identity provider advertised by the homeserver for SSO login.
 */
export interface SsoProviderDTO {
  id: string;
  name: string;
  iconUrl?: string;
}

/**
 * Capabilities discovered from a homeserver via `.well-known/matrix/client`
 * and `/_matrix/client/v3/login`. Used by the auth UI to choose which sign-in
 * forms to render.
 */
export interface ServerInfoDTO {
  url: string;
  supportsPassword: boolean;
  supportsSso: boolean;
  /** Native Sliding Sync (MSC3575) on the homeserver itself, or via a proxy. */
  supportsSlidingSync: boolean;
  ssoIdentityProviders: SsoProviderDTO[];
}

/**
 * Returned from `loginSsoStart`. The client opens `authorizeUrl` and remembers
 * `state` so it can correlate the IdP redirect back to this attempt.
 */
export interface SsoFlowDTO {
  authorizeUrl: string;
  state: string;
}

/**
 * Identifies the currently authenticated user. Does NOT carry access tokens —
 * those live inside the active data layer's secure storage and are never
 * exposed across the contract.
 */
export interface SessionDTO {
  userId: string;
  displayName: string;
  avatarUrl?: string;
  /**
   * Raw `mxc://` avatar URI for the signed-in user, for IL-4-clean blob display
   * (fetch → object URL, no browser disk cache). Prefer this over `avatarUrl`.
   */
  avatarMxc?: string;
  serverUrl: string;
  deviceId: string;
  /**
   * How this session authenticated. Gates password-UIA flows — reset-encryption
   * needs a password, so it's hidden for SSO-only sessions until an SSO UIA flow
   * exists. Optional so fakes/older sessions omit it (treated as not-password).
   */
  authType?: "password" | "sso";
}

/**
 * Session-level end-to-end-encryption status, reported by
 * {@link MatrixDataLayer.getEncryptionState}.
 *
 * - `available` — the crypto stack is initialized on the active session (false
 *   when signed out or before crypto init completes).
 * - `crossSigningReady` — cross-signing is set up and usable on this device
 *   (this device can sign/verify). True after {@link MatrixDataLayer.bootstrapEncryption}
 *   or after a new device restores from the recovery key.
 * - `keyBackupEnabled` — a server-side room-key backup is active for this
 *   session (so message keys survive and new devices can restore history).
 * - `needsRecovery` — the account HAS E2EE set up (secret storage exists
 *   server-side) but this session can't use it yet (not cross-signed). The user
 *   should restore with their recovery code ({@link MatrixDataLayer.restoreEncryption})
 *   rather than bootstrap fresh. Distinguishes "new device" from "first-ever setup".
 */
export interface EncryptionStateDTO {
  available: boolean;
  crossSigningReady: boolean;
  keyBackupEnabled: boolean;
  needsRecovery: boolean;
}

/**
 * Result of {@link MatrixDataLayer.bootstrapEncryption} and
 * {@link MatrixDataLayer.changeRecoveryPassphrase}. `recoveryKey` is the base58
 * escrow of the passphrase-derived secret-storage key — returned exactly ONCE
 * (at first setup, or minted anew on a passphrase rotation) for the user to keep
 * as the "Advanced: recovery key" fallback, and never stored by us. `null` when
 * encryption was already set up and nothing new was minted.
 */
export interface EncryptionBootstrapDTO {
  recoveryKey: string | null;
}

/**
 * One of the signed-in user's own sessions ("devices"), reported by
 * {@link MatrixDataLayer.listOwnDevices} for the device-management / verify
 * surface (E2EE, M5 slice 6).
 */
export interface OwnDeviceDTO {
  deviceId: string;
  /** The session's server-recorded display name, or null when unset. */
  displayName: string | null;
  /** True for the session making the call (exactly one entry). */
  isCurrent: boolean;
  /**
   * Cross-signing verdict for the device:
   * - `true` — cross-signed by this account's identity (trusted).
   * - `false` — E2EE-capable but NOT cross-signed. The verify path is on that
   *   device (restore with the recovery code), so the UI shows guidance, not a
   *   local "verify" button — blind local signing would defeat verification.
   * - `null` — unknown: the device has no E2EE keys (non-encrypting client) or
   *   crypto is unavailable on this session.
   */
  verified: boolean | null;
  /** Server-reported last activity (ms since epoch), or null when unknown. */
  lastSeenTs: number | null;
  /** Server-reported last-seen IP, or null when unknown. */
  lastSeenIp: string | null;
}
