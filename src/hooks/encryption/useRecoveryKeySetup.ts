import { useEffect, useState } from "react";
import { useSession } from "../auth/useSession";
import {
  useBootstrapEncryption,
  useEncryptionState,
  useResetEncryption,
  useRestoreEncryption,
} from "./useEncryption";

export interface RecoveryKeySetup {
  /** The one-time recovery code to show (blocking) until acknowledged, else null. */
  pendingRecoveryKey: string | null;
  /**
   * True while bootstrap runs OR a recovery code awaits acknowledgment. The shell
   * disables sign-out meanwhile — this is what closes the logout-during-bootstrap
   * race (the data layer stays fail-abort; see the M5 design doc). Not blocked on
   * failure — nothing was set up, so there's nothing to protect.
   */
  signOutBlocked: boolean;
  /** Dismiss the recovery-code surface once the user confirms they've saved it. */
  acknowledge: () => void;
  /**
   * A persistent "set up encryption" affordance is warranted: the user deferred
   * the passphrase setup dialog ("Not now") while encryption is still incomplete.
   * The account menu offers a manual re-open for the rest of the session —
   * `retry()` re-opens the setup dialog.
   */
  offerSetup: boolean;
  /** (Re-)open the passphrase setup dialog — from the account-menu affordance. */
  retry: () => void;
  /**
   * The account needs first-run E2EE setup on this device and the passphrase
   * dialog hasn't been deferred/acknowledged → the shell shows
   * {@link PassphraseSetupDialog}. Stays true through the post-success escrow view
   * until `acknowledgeSetup` is called.
   */
  showSetup: boolean;
  /** Run first-run bootstrap with the user's chosen recovery passphrase. */
  setup: (passphrase: string) => void;
  /** The bootstrap mutation is in flight (drives the dialog's progress state). */
  submittingSetup: boolean;
  /** Classify the last setup failure so the dialog can vary its copy; null if none. */
  setupErrorKind: "input" | "transient" | null;
  /** Bootstrap succeeded this session — the dialog shows the escrow + "Done". */
  setupSucceeded: boolean;
  /** The base58 escrow returned by bootstrap, shown behind "Advanced"; null otherwise. */
  setupRecoveryKey: string | null;
  /** Acknowledge the completed setup and close the dialog (drops the escrow). */
  acknowledgeSetup: () => void;
  /** Defer setup ("Not now") — still reachable via the account menu (`offerSetup`). */
  dismissSetup: () => void;
  /**
   * This device needs to restore from the recovery code (the account is set up but
   * this session isn't) AND the prompt hasn't been dismissed → the shell shows the
   * recovery-code entry surface.
   */
  showRestore: boolean;
  /**
   * The account needs recovery on this device — offer a persistent "Restore
   * encryption" affordance (account menu), even after the auto-prompt is dismissed.
   */
  offerRestore: boolean;
  /** Dismiss the restore prompt (defer; still reachable via the account menu). */
  dismissRestore: () => void;
  /** Re-open the restore prompt (from the account-menu affordance after dismissal). */
  openRestore: () => void;
  /** Submit a recovery code to restore this device. */
  restore: (recoveryKey: string) => void;
  /** A restore is in flight — sign-out is blocked and the entry surface shows progress. */
  restoring: boolean;
  /** Classify the last restore failure so the entry surface can vary its copy. */
  restoreErrorKind: "code" | "transient" | null;
  /**
   * Whether the destructive reset path is offered. Currently always false: the SDK
   * deletes key backups + 4S before re-auth, so reset is unsafe for both password
   * and SSO sessions. The entry surface hides "Lost your recovery code?" when false.
   */
  canReset: boolean;
  // The reset cluster below is currently INERT: `canReset` is always false, so
  // the surface never opens and `reset()` rejects `Unsupported` (the data layer
  // refuses destructive reset until a pre-authenticated flow exists — see
  // `resetEncryption`). Kept wired so a future safe flow can re-enable it.
  /** Whether the "reset encryption" confirmation surface is open — never, today. */
  showReset: boolean;
  /** Open the reset flow. No-op today (`canReset` is false). */
  openReset: () => void;
  /** Close the reset flow without resetting. */
  cancelReset: () => void;
  /** Run the reset. Rejects `Unsupported` today; the success path is unreachable. */
  reset: (password: string) => void;
  /** A reset is in flight — sign-out blocked, surface locked. (Unreachable today.) */
  resetting: boolean;
  /** Classify the last reset failure: bad password vs transient. (Unreachable today.) */
  resetErrorKind: "password" | "transient" | null;
}

/**
 * Drives first-run E2EE setup (M5). First-run setup now goes through the
 * passphrase dialog: when this device needs bootstrap, `showSetup` opens
 * {@link PassphraseSetupDialog}, the user chooses + confirms a recovery
 * passphrase, and `setup(passphrase)` runs `bootstrapEncryption` — which derives
 * Secret Storage from the passphrase and returns the base58 escrow (surfaced
 * behind "Advanced"). The old invisible auto-bootstrap that minted a bare random
 * key is gone. The restore + reset clusters (new-device recovery) are unchanged.
 * State is session-scoped — a sign-out resets it.
 */
export function useRecoveryKeySetup(): RecoveryKeySetup {
  const session = useSession();
  const encryption = useEncryptionState();
  const bootstrap = useBootstrapEncryption();
  const restoreMutation = useRestoreEncryption();
  const resetMutation = useResetEncryption();
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  // Whether a recovery code was minted this session (bootstrap/reset). Tracked
  // SEPARATELY from holding the plaintext `recoveryKey` so acknowledging can drop
  // the code from memory while still suppressing the restore prompt (S5.5).
  const [mintedThisSession, setMintedThisSession] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [restoreDismissed, setRestoreDismissed] = useState(false);
  const [showReset, setShowReset] = useState(false);
  // First-run passphrase setup state (session-scoped).
  const [setupDone, setSetupDone] = useState(false);
  const [setupAcknowledged, setSetupAcknowledged] = useState(false);
  const [setupDismissed, setSetupDismissed] = useState(false);
  const [setupRecoveryKey, setSetupRecoveryKey] = useState<string | null>(null);

  const signedIn = session.data != null;
  // The account is set up but THIS device isn't — restore from the code, don't
  // bootstrap. This must gate needsBootstrap, or a new device would try (and fail)
  // to bootstrap over an already-set-up account.
  const needsRecovery = encryption.data?.needsRecovery === true;
  // Mirror the data layer's "not fully set up": it repairs a missing key backup
  // too (not just cross-signing), so trigger on either being absent.
  const needsBootstrap =
    encryption.data?.available === true &&
    !needsRecovery &&
    (!encryption.data.crossSigningReady || !encryption.data.keyBackupEnabled);

  // Reset per-session state on sign-out so a later login re-evaluates.
  const { reset: resetRestore } = restoreMutation;
  const { reset: resetResetMutation } = resetMutation;
  const { reset: resetBootstrap } = bootstrap;
  useEffect(() => {
    if (!signedIn) {
      setRecoveryKey(null);
      setMintedThisSession(false);
      setAcknowledged(false);
      setRestoreDismissed(false);
      setShowReset(false);
      setSetupDone(false);
      setSetupAcknowledged(false);
      setSetupDismissed(false);
      setSetupRecoveryKey(null);
      resetRestore();
      resetResetMutation();
      resetBootstrap();
    }
  }, [signedIn, resetRestore, resetResetMutation, resetBootstrap]);

  const pending = recoveryKey !== null && !acknowledged;
  // A recovery key minted this session (bootstrap or reset) means this device is
  // set up — suppress the restore prompt for the rest of the session even after the
  // save-code dialog is acknowledged, until the encryption query refetches
  // needsRecovery to false. Tracked via `mintedThisSession` (not the held
  // plaintext) so acknowledging can null the code without re-opening the prompt.
  const hasFreshRecoveryKey = mintedThisSession;
  // The setup dialog is up while first-run bootstrap is needed (or has just
  // succeeded and is showing the escrow), until the user acknowledges it. `setupDone`
  // holds it open across the success refetch, which flips `needsBootstrap` false.
  const showSetup =
    signedIn && !setupAcknowledged && !setupDismissed && (needsBootstrap || setupDone);
  // Secret material is on screen (or mid-mutation): block sign-out until it's
  // acknowledged, mirroring the pending-recovery-code rule.
  const setupInProgress = bootstrap.isPending || (setupDone && !setupAcknowledged);

  return {
    pendingRecoveryKey: pending ? recoveryKey : null,
    // Block sign-out during a restore/reset too — secret material is mid-flight;
    // tearing the session down would race it.
    signOutBlocked:
      pending || setupInProgress || restoreMutation.isPending || resetMutation.isPending,
    acknowledge: () => {
      setAcknowledged(true);
      // Drop the plaintext recovery code from memory once the user has saved it —
      // no reason to hold it for the rest of the session (S5.5). The restore
      // prompt stays suppressed via `mintedThisSession`.
      setRecoveryKey(null);
    },
    // Persist a manual re-open path after the user defers setup ("Not now"), as
    // long as encryption is still incomplete.
    offerSetup: needsBootstrap && setupDismissed,
    retry: () => {
      // Re-open the setup dialog from the account-menu affordance.
      setSetupDismissed(false);
    },
    showSetup,
    setup: (passphrase: string) => {
      bootstrap.mutate(passphrase, {
        onSuccess: (result) => {
          // Hold the dialog open through the escrow view and suppress the restore
          // prompt for the rest of the session.
          setSetupDone(true);
          setMintedThisSession(true);
          if (result.recoveryKey !== null) {
            setSetupRecoveryKey(result.recoveryKey);
          }
        },
      });
    },
    submittingSetup: bootstrap.isPending,
    setupErrorKind: bootstrap.isError
      ? bootstrap.error.code === "InvalidInput"
        ? "input"
        : "transient"
      : null,
    setupSucceeded: setupDone,
    setupRecoveryKey,
    acknowledgeSetup: () => {
      setSetupAcknowledged(true);
      // Drop the escrow from memory — the user keeps their passphrase, not this.
      setSetupRecoveryKey(null);
    },
    dismissSetup: () => {
      // Can't defer mid-mutation (bootstrap is writing secret material).
      if (bootstrap.isPending) return;
      setSetupDismissed(true);
    },
    // Precedence: a freshly-minted recovery key (bootstrap/reset this session) wins
    // over the restore prompt, as does an open reset surface. Guards the window
    // where needsRecovery is still stale-true after a reset, including after the
    // user acknowledges the new code.
    showRestore: needsRecovery && !hasFreshRecoveryKey && !restoreDismissed && !showReset,
    offerRestore: needsRecovery && !hasFreshRecoveryKey,
    dismissRestore: () => {
      // Don't allow dismiss mid-restore (secret key in flight).
      if (restoreMutation.isPending) return;
      setRestoreDismissed(true);
      resetRestore();
    },
    openRestore: () => {
      resetRestore();
      setRestoreDismissed(false);
    },
    restore: (recoveryKey: string) => {
      restoreMutation.mutate(recoveryKey);
    },
    restoring: restoreMutation.isPending,
    restoreErrorKind: restoreMutation.isError
      ? restoreMutation.error.code === "InvalidInput"
        ? "code"
        : "transient"
      : null,
    // Reset is destructive BEFORE re-auth (the SDK deletes key backups + 4S before
    // the UIA callback), so it is not offered until there is a safe pre-auth flow.
    canReset: false,
    showReset,
    openReset: () => undefined,
    cancelReset: () => {
      if (resetMutation.isPending) return;
      resetResetMutation();
      setShowReset(false);
    },
    reset: (password: string) => {
      resetMutation.mutate(password, {
        // NOTE: unreachable today — resetEncryption rejects `Unsupported`, so this
        // onSuccess never fires. Retained (with the mutation) as the shape a future
        // pre-authenticated reset flow would reuse.
        onSuccess: (result) => {
          // Surface the NEW recovery code via the save-once dialog, and close reset.
          // Clear acknowledgment first: a prior code may have been acknowledged this
          // session, and the fresh code must always be shown.
          if (result.recoveryKey !== null) {
            setAcknowledged(false);
            setRecoveryKey(result.recoveryKey);
            setMintedThisSession(true);
          }
          setShowReset(false);
        },
      });
    },
    resetting: resetMutation.isPending,
    resetErrorKind: resetMutation.isError
      ? resetMutation.error.code === "InvalidInput"
        ? "password"
        : "transient"
      : null,
  };
}
