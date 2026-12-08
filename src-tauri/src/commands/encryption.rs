//! E2EE: surface the bootstrap recovery key, restore from a recovery code, report readiness.

use crate::dto::{EncryptionBootstrapDto, EncryptionStateDto};
use crate::error::AppError;
use crate::state::AppState;
use tauri::State;

/// Fresh passphrase-derived recovery setup (Codex P0 #2 / #4). The login-time auto-mint is GONE:
/// this enables recovery on demand, deriving the default 4S key from the user's REQUIRED
/// passphrase and returning that key's base58 form as the admin-mediated escrow. The passphrase is
/// strength-checked BEFORE any SDK call (the non-bypassable native backstop for the TS gate); it is
/// memory-only and never persisted. Cross-signing is set up post-install by `ensure_account_encryption`,
/// so we wait for that to settle before enabling recovery (which re-encrypts the cross-signing
/// secrets to the new key).
#[tauri::command]
pub async fn bootstrap_encryption(
    state: State<'_, AppState>,
    passphrase: String,
) -> Result<EncryptionBootstrapDto, AppError> {
    let client = state.require_client().await?; // must be signed in
    if !crate::crypto::passphrase_acceptable(&passphrase) {
        return Err(AppError::of("InvalidInput", "Passphrase is too weak"));
    }
    // FAIL CLOSED on the post-install cross-signing setup (Codex #3). The setup runs AFTER the
    // session install (a fresh SSO account's UIA step-up can poll the browser for ~2 minutes);
    // `wait_encryption_setup` returns FALSE on timeout, and a timeout must NOT let us enable recovery
    // while the cross-signing secrets it re-encrypts might still be missing.
    if !state.wait_encryption_setup().await {
        return Err(AppError::of(
            "ServerError",
            "Encryption setup is still finishing — please try again in a moment.",
        )
        .retryable());
    }
    // AUTHORITATIVE gate: enable recovery ONLY if cross-signing actually completed. This catches a
    // login-time setup FAILURE (the flag is cleared either way) AND the relaunch case where
    // cross-signing was set up on a prior run. A passphrase-derived store built without the
    // cross-signing secrets would strand recovery, so refuse rather than create a broken default.
    let cross_signing_ready = client
        .encryption()
        .cross_signing_status()
        .await
        .map(|s| s.is_complete())
        .unwrap_or(false);
    if !cross_signing_ready {
        return Err(AppError::of(
            "Conflict",
            "Cross-signing isn’t set up on this device yet — can’t create recovery.",
        ));
    }
    let recovery_key = client
        .encryption()
        .recovery()
        .enable()
        .with_passphrase(&passphrase)
        .await
        .map_err(|e| {
            eprintln!("[chat] recovery enable: {e}");
            AppError::of("ServerError", "Couldn’t set up your recovery passphrase.")
        })?;
    Ok(EncryptionBootstrapDto {
        recovery_key: Some(recovery_key),
    })
}
/// Rotate the recovery passphrase for an already-set-up account (Codex #1, REQUIRED — never route
/// this through fresh `bootstrap_encryption`, which would reset the key backup). Uses the SDK's
/// `recovery().reset_key().with_passphrase()`, which rotates the secret-storage key: it creates a
/// NEW passphrase-derived descriptor, re-encrypts the EXISTING cross-signing/backup secrets to it,
/// switches the default key LAST, and — critically — does NOT recreate the key backup (verified in
/// matrix-rust-sdk 0.17 `src/encryption/recovery/futures.rs` `Reset`). The previous recovery key
/// stops working through the restore path (restore opens only the current default). Strength-checked
/// BEFORE any SDK call; the passphrase is memory-only. Returns the NEW key's base58 escrow.
#[tauri::command]
pub async fn change_recovery_passphrase(
    state: State<'_, AppState>,
    passphrase: String,
) -> Result<EncryptionBootstrapDto, AppError> {
    let client = state.require_client().await?;
    if !crate::crypto::passphrase_acceptable(&passphrase) {
        return Err(AppError::of("InvalidInput", "Passphrase is too weak"));
    }
    // Rotation REQUIRES a fully-set-up recovery on THIS device (crypto rotation-safety). SDK 0.17
    // `reset_key()` rebuilds the default secret store from only the locally-available secrets, so
    // rotating from an incomplete / new-device state can replace the working default descriptor with
    // one missing cross-signing/backup secrets and strand recovery. Refuse (Conflict, NOT
    // InvalidInput) rather than rotate — the user should recover on this device first, then rotate.
    if !crate::crypto::recovery_ready_for_rotation(client.encryption().recovery().state()) {
        return Err(AppError::of(
            "Conflict",
            "Recovery isn’t fully set up on this device — recover here first, then change the passphrase.",
        ));
    }
    let recovery_key = client
        .encryption()
        .recovery()
        .reset_key()
        .with_passphrase(&passphrase)
        .await
        .map_err(|e| {
            eprintln!("[chat] recovery rotation: {e}");
            AppError::of("ServerError", "Couldn’t change your recovery passphrase.")
        })?;
    Ok(EncryptionBootstrapDto {
        recovery_key: Some(recovery_key),
    })
}
/// Restore E2EE on THIS device from the recovery passphrase OR the base58 escrow key (existing
/// account, new device): recovers cross-signing + backup secrets from secret storage, which
/// cross-signs the device and unlocks history. A wrong secret surfaces as InvalidInput.
///
/// Fail-CLOSED on the server-controlled 4S descriptor (Codex #5): the SDK's key-open path can
/// accept a MAC-less/malformed descriptor, so BEFORE deriving any key we validate the default-key
/// descriptor against the exact Matrix bounds and reject an invalid one as InvalidInput.
#[tauri::command]
pub async fn restore_encryption(
    state: State<'_, AppState>,
    recovery_key: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let descriptor = crate::crypto::fetch_default_key_descriptor(&client).await?;
    if !crate::crypto::descriptor_is_valid(&descriptor) {
        return Err(AppError::of(
            "InvalidInput",
            "The recovery descriptor on the server is invalid.",
        ));
    }
    client
        .encryption()
        .recovery()
        .recover(&recovery_key)
        .await
        .map_err(|e| {
            eprintln!("[chat] recovery restore: {e}");
            map_recover_error(e)
        })?;
    Ok(())
}

/// Map a `recover()` failure to a contract error (Codex #4). Only a secret-storage KEY
/// decode/verification failure means the passphrase/key the user typed is actually WRONG →
/// `InvalidInput`. Every other `RecoveryError` variant is OPERATIONAL — a network/server error, a
/// crypto-store failure, a secret-import/verification failure, a pre-existing backup conflict — and
/// mapping those to `InvalidInput` would falsely tell the user their passphrase is wrong during an
/// outage or store corruption. Those map to `ServerError` (the SDK/network variant marked retryable).
fn map_recover_error(e: matrix_sdk::encryption::recovery::RecoveryError) -> AppError {
    use matrix_sdk::encryption::recovery::RecoveryError;
    use matrix_sdk::encryption::secret_storage::SecretStorageError;
    match e {
        // The provided key/passphrase couldn't be decoded or didn't verify against the descriptor's
        // MAC — i.e. it's the wrong secret. This is the ONLY genuine "bad passphrase" signal.
        RecoveryError::SecretStorage(SecretStorageError::SecretStorageKey(_)) => {
            AppError::of("InvalidInput", "That recovery passphrase didn’t work.")
        }
        // Transient SDK/network failure — worth retrying, and NOT the user's passphrase being wrong.
        RecoveryError::Sdk(_) => AppError::of(
            "ServerError",
            "Couldn’t restore encryption — please try again.",
        )
        .retryable(),
        // Everything else (crypto-store, secret import/verification, backup-key inconsistency,
        // an existing server backup) is operational, not a wrong passphrase.
        _ => AppError::of(
            "ServerError",
            "Couldn’t restore encryption — please try again.",
        ),
    }
}
/// The account's E2EE readiness (drives the UI's shields + "set up / recover" prompts).
#[tauri::command]
pub async fn get_encryption_state(
    state: State<'_, AppState>,
) -> Result<EncryptionStateDto, AppError> {
    use matrix_sdk::encryption::{backups::BackupState, recovery::RecoveryState};
    let client = state.require_client().await?;
    let encryption = client.encryption();
    let cross_signing_ready = encryption
        .cross_signing_status()
        .await
        .map(|s| s.is_complete())
        .unwrap_or(false);
    Ok(EncryptionStateDto {
        available: true, // crypto is always initialised (the persistent sqlite store)
        cross_signing_ready,
        key_backup_enabled: matches!(encryption.backups().state(), BackupState::Enabled),
        // Recovery exists on the server but this device isn't fully set up → prompt to recover.
        needs_recovery: matches!(encryption.recovery().state(), RecoveryState::Incomplete),
    })
}
