//! Persistent E2EE crypto store setup for the native layer. The sqlite store holds
//! device keys + Megolm sessions across restarts (so E2EE actually works and the same
//! device is reused — the native equivalent of the web's invisible reload), encrypted
//! at rest with a passphrase kept in the OS keychain, never on disk in cleartext. This
//! is the data-at-rest fix the web build defers to native (crypto-store-at-rest).

use crate::error::{opaque, AppError};
use matrix_sdk::authentication::matrix::MatrixSession;
use matrix_sdk::encryption::recovery::RecoveryState;
use matrix_sdk::ruma::api::client::uiaa;
use matrix_sdk::Client;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

// The OS-keychain identifiers are release-only: DEBUG builds bypass the keychain entirely (see the
// dev note on `store_passphrase`), so these are unused there.
#[cfg_attr(debug_assertions, allow(dead_code))]
const KEYRING_SERVICE: &str = "us.teambespin.chat";
#[cfg_attr(debug_assertions, allow(dead_code))]
const KEYRING_KEY: &str = "crypto-store-passphrase";
#[cfg_attr(debug_assertions, allow(dead_code))]
const KEYRING_SESSION_KEY: &str = "matrix-session";

/// DEV-only session file. Replaces the keychain session store in debug builds so unsigned
/// `tauri dev` binaries don't trigger a macOS keychain prompt on every access. Per-user filename
/// (temp_dir is per-user on macOS but shared `/tmp` on Linux) + owner-only perms on write
/// (`dev_write_session`), so another local user can't read the real dev access token (audit-4 P3).
#[cfg(debug_assertions)]
fn dev_session_file() -> PathBuf {
    let who = std::env::var("USER").unwrap_or_else(|_| "dev".to_string());
    std::env::temp_dir().join(format!("chat-dev-matrix-session-{who}.json"))
}

/// Write the dev session file with OWNER-ONLY (0600) permissions — the file holds a real access
/// token, so it must not be world-readable in a shared temp dir. Recreates the file so the mode
/// applies fresh and — critically — we never write through a symlink (see below).
#[cfg(debug_assertions)]
fn dev_write_session(json: &str) -> Result<(), AppError> {
    let path = dev_session_file();
    let map = |e: std::io::Error| AppError::of("ServerError", format!("dev session persist: {e}"));
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        // Remove any file WE wrote before, then create_new (O_CREAT|O_EXCL): O_EXCL FAILS if the
        // path already exists OR is a symlink (POSIX). So if another local user pre-planted a
        // file/symlink at this predictable /tmp path — and the sticky bit blocked our remove_file
        // (their file, not ours) — create_new fails and we fail CLOSED, never writing the access
        // token through an attacker's symlink to a file they can read (audit-4 P3 follow-up). The
        // TOCTOU between remove + create is safe too: a symlink planted in the gap still trips
        // O_EXCL. macOS's temp_dir is already per-user 0700, so this only matters on shared /tmp.
        let _ = std::fs::remove_file(&path);
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .map_err(map)?;
        file.write_all(json.as_bytes()).map_err(map)
    }
    #[cfg(not(unix))]
    {
        // Windows: the per-user temp dir is already ACL-restricted to the current user.
        std::fs::write(&path, json).map_err(map)
    }
}

fn devices_file(data_dir: &Path) -> PathBuf {
    data_dir.join("devices.json")
}

/// The bare localpart of a login identifier: `@alice:hs` and `alice` both yield `alice`, so
/// the two ways to type the SAME account don't fork the device id / crypto store. Mirrors
/// the web path (which keys off the server-canonical user id's localpart).
fn localpart(username: &str) -> &str {
    let without_sigil = username.strip_prefix('@').unwrap_or(username);
    match without_sigil.split_once(':') {
        Some((lp, _)) => lp,
        None => without_sigil,
    }
}

/// A stable per-account key — normalized homeserver + localpart — so the SAME account is
/// one identity regardless of how it was typed, and the SAME localpart on two DIFFERENT
/// homeservers is two DISTINCT accounts. Without this, entries could collide (reuse each
/// other's device id AND share a crypto store root) or fork (`alice` vs `@alice:hs`).
fn account_key(server: &str, username: &str) -> String {
    let host = server.trim().trim_end_matches('/').to_ascii_lowercase();
    format!("{host}|{}", localpart(username))
}

/// The persistent crypto-store directory for an account. Hex of the account key → distinct
/// accounts get distinct stores (never a shared root), and it's collision-free, filesystem-
/// safe, and stable across runs (unlike a hash, which could drift across toolchain versions).
pub fn crypto_store_dir(data_dir: &Path, server: &str, username: &str) -> PathBuf {
    let hex: String = account_key(server, username)
        .bytes()
        .map(|b| format!("{b:02x}"))
        .collect();
    data_dir.join(format!("crypto-{hex}"))
}

/// The device id remembered for this account (server + username), if any. The device id is
/// NON-secret; persisting it lets a relaunch REUSE the same device (via login or a restored
/// session) so the persistent crypto store stays valid — no E2EE re-bootstrap every launch. Under
/// the accepted data-at-rest posture (docs/data-at-rest-posture.md) the SESSION is now persisted
/// too, keychain-protected, for stay-signed-in (see `save_session`); both are cleared on logout.
pub fn remembered_device_id(data_dir: &Path, server: &str, username: &str) -> Option<String> {
    let raw = std::fs::read_to_string(devices_file(data_dir)).ok()?;
    let map: HashMap<String, String> = serde_json::from_str(&raw).ok()?;
    map.get(&account_key(server, username)).cloned()
}

/// Remember `device_id` for this account (best-effort) so the next login reuses it.
pub fn remember_device_id(data_dir: &Path, server: &str, username: &str, device_id: &str) {
    upsert_device_entry(data_dir, account_key(server, username), device_id);
}

/// Read-modify-write one entry of `devices.json` (best-effort).
fn upsert_device_entry(data_dir: &Path, key: String, device_id: &str) {
    let path = devices_file(data_dir);
    let mut map: HashMap<String, String> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    map.insert(key, device_id.to_owned());
    if let Ok(json) = serde_json::to_string(&map) {
        let _ = std::fs::create_dir_all(data_dir);
        let _ = std::fs::write(&path, json);
    }
}

/// Key for the per-SERVER SSO device hint. SSO can't know the USERNAME until after the token
/// exchange, but a device id must be requested AT the exchange — so the hint is keyed by server
/// alone. Can't collide with `account_key` entries (`{host}|{localpart}`): hosts start with the
/// URL scheme, never with `sso-hint`.
fn sso_hint_key(server: &str) -> String {
    let host = server.trim().trim_end_matches('/').to_ascii_lowercase();
    format!("sso-hint|{host}")
}

/// The device id to REQUEST at the next SSO token exchange against `server`: the last SSO login's
/// device here, or — before any SSO login — the device of the server's ONLY known account (a
/// password→SSO switch on a single-user machine then keeps the store + E2EE intact; ambiguous
/// 2+ accounts → no hint). Requesting the hint for what turns out to be a DIFFERENT user is
/// harmless: device ids are namespaced per user, so they just mint a fresh device under that
/// string (the caller's mismatch check handles their store).
pub fn sso_device_hint(data_dir: &Path, server: &str) -> Option<String> {
    let raw = std::fs::read_to_string(devices_file(data_dir)).ok()?;
    let map: HashMap<String, String> = serde_json::from_str(&raw).ok()?;
    if let Some(hint) = map.get(&sso_hint_key(server)) {
        return Some(hint.clone());
    }
    let host = server.trim().trim_end_matches('/').to_ascii_lowercase();
    let host_prefix = format!("{host}|");
    let mut on_server = map.iter().filter(|(k, _)| k.starts_with(&host_prefix));
    match (on_server.next(), on_server.next()) {
        (Some((_, device)), None) => Some(device.clone()),
        _ => None,
    }
}

/// Record the device id of a successful SSO login for `server` (see `sso_device_hint`).
pub fn remember_sso_device_hint(data_dir: &Path, server: &str, device_id: &str) {
    upsert_device_entry(data_dir, sso_hint_key(server), device_id);
}

fn crypto_err(kind: &str, e: impl std::fmt::Display) -> AppError {
    AppError::of("ServerError", format!("{kind}: {e}"))
}

/// Synapse's UIA-SSO fallback page for a challenge session — the URL we open so the user re-auths at
/// the IdP. Mirrors the web's `uiaSsoFallbackUrl`. On completion the server marks the session's SSO
/// stage satisfied and a retry with a fallback acknowledgement succeeds. Shared by device sign-out
/// and the E2EE cross-signing bootstrap (both UIA-guarded).
pub(crate) fn uia_sso_fallback_url(homeserver: &str, session: &str) -> String {
    let base = homeserver.trim_end_matches('/');
    let session: String = url::form_urlencoded::byte_serialize(session.as_bytes()).collect();
    format!("{base}/_matrix/client/v3/auth/m.login.sso/fallback/web?session={session}")
}

/// Whether any flow in the challenge offers `stage` (e.g. `m.login.sso` / `m.login.password`).
pub(crate) fn offers_stage(info: &uiaa::UiaaInfo, stage: &str) -> bool {
    info.flows
        .iter()
        .any(|flow| flow.stages.iter().any(|s| s.as_str() == stage))
}

/// Invisible cross-signing setup at login (mirrors web M5), written to NEVER reset a set-up
/// account. Cross-signing is bootstrapped via `bootstrap_cross_signing_if_needed` —
/// AUTHORITATIVE (/keys/query first) and fail-CLOSED (errors abort, they don't fall through to a
/// reset). UIA-gated, re-uses the login password (or the SSO fallback page for an SSO account).
///
/// Recovery is DELIBERATELY NOT enabled here (Codex P0 #2). The old code minted a RANDOM-key
/// recovery at login, which flipped the account out of `needsBootstrap` before the user ever
/// chose a passphrase — so the passphrase dialog never showed (or raced a later rotation).
/// Recovery-enable now waits for the passphrase from the UI: `bootstrap_encryption` performs
/// `recovery().enable().with_passphrase()` on demand, AFTER this cross-signing setup has settled
/// (the `encryption_setup_pending` flag + `wait_encryption_setup` synchronize the two). Call after
/// an initial sync so the authoritative checks have server state to work with.
pub async fn ensure_account_encryption(
    client: &Client,
    username: &str,
    password: &str,
) -> Result<(), AppError> {
    let encryption = client.encryption();
    // 1. Cross-signing — AUTHORITATIVE + FAIL-CLOSED. `_if_needed` runs an initial /keys/query
    //    first and only bootstraps when the server genuinely has no identity; ANY error
    //    propagates (a key-query blip ABORTS rather than resetting a returning user's identity).
    //    This replaces a fail-OPEN `get_user_identity().ok().flatten()` check that swallowed
    //    store/network errors → "fresh" → silently reset a set-up account's cross-signing (N1).
    if let Err(e) = encryption.bootstrap_cross_signing_if_needed(None).await {
        // A UIA challenge is expected for a genuinely-fresh bootstrap → satisfy it. Anything else
        // is NOT swallowed here: it propagates so login skips setup, not resets.
        let challenge = e
            .as_uiaa_response()
            .ok_or_else(|| crypto_err("cross-signing", &e))?;
        if !password.is_empty() {
            // Password account: echo the login password back (the invisible path).
            let mut pw = uiaa::Password::new(
                uiaa::UserIdentifier::Matrix(uiaa::MatrixUserIdentifier::new(username.to_owned())),
                password.to_owned(),
            );
            pw.session = challenge.session.clone();
            encryption
                .bootstrap_cross_signing_if_needed(Some(uiaa::AuthData::Password(pw)))
                .await
                .map_err(|e| crypto_err("cross-signing", e))?;
        } else if offers_stage(challenge, "m.login.sso") {
            // SSO account (no password to echo): open Synapse's UIA-SSO fallback in the system
            // browser and POLL the bootstrap with a fallback acknowledgement until the stage is
            // satisfied — the same pattern as SSO device sign-out. The user just authed at the
            // IdP, so the fallback usually completes off the live IdP session with one click.
            // This closes the roadmap gap "a fresh SSO account can't bootstrap cross-signing".
            let session = challenge
                .session
                .clone()
                .ok_or_else(|| crypto_err("cross-signing", "UIA challenge had no session"))?;
            let url = uia_sso_fallback_url(client.homeserver().as_str(), &session);
            open::that(&url).map_err(|e| crypto_err("cross-signing sso", e))?;
            // ~2 min (40 × 3s): each retry either completes or 401s again (still pending at the IdP).
            let mut satisfied = false;
            for _ in 0..40u32 {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                let ack = uiaa::AuthData::FallbackAcknowledgement(
                    uiaa::FallbackAcknowledgement::new(session.clone()),
                );
                match encryption
                    .bootstrap_cross_signing_if_needed(Some(ack))
                    .await
                {
                    Ok(_) => {
                        satisfied = true;
                        break;
                    }
                    Err(e) if e.as_uiaa_response().is_some() => continue,
                    Err(e) => return Err(crypto_err("cross-signing", e)),
                }
            }
            if !satisfied {
                return Err(crypto_err(
                    "cross-signing",
                    "SSO re-authentication wasn't completed in time",
                ));
            }
        } else {
            return Err(crypto_err("cross-signing", &e));
        }
    }
    // 2. Recovery/backup is NOT enabled at login (Codex P0 #2). Auto-minting a random-key recovery
    //    here would flip the account out of the needs-bootstrap state before the user chose a
    //    passphrase. Recovery-enable is driven by the passphrase UI in `bootstrap_encryption`
    //    (`recovery().enable().with_passphrase()`), which waits on `encryption_setup_pending` so it
    //    runs only after this cross-signing setup has settled.
    Ok(())
}

/// Whether `change_recovery_passphrase` may rotate given the current recovery state (crypto
/// rotation-safety). SDK 0.17 `reset_key()` rebuilds the default secret store from only the
/// LOCALLY-available secrets, so rotating from an incomplete / new-device state can replace the
/// working default descriptor with one MISSING cross-signing/backup secrets and strand recovery
/// (the key backup itself stays intact, but the default descriptor no longer opens the full set).
/// Only rotate when recovery is FULLY `Enabled` on this device; otherwise the user must recover
/// here first, then rotate.
pub fn recovery_ready_for_rotation(state: RecoveryState) -> bool {
    matches!(state, RecoveryState::Enabled)
}

/// The native strength backstop for a recovery passphrase — the SAME policy the TS zxcvbn gate
/// enforces (Codex #4): zxcvbn score ≥ 4 (the strongest tier) AND length ≥ 12. Because the TS gate
/// is bypassable by a direct `invoke`, `bootstrap_encryption` / `change_recovery_passphrase` call
/// this BEFORE any SDK work, so no weak passphrase ever reaches secret storage. Parity with the web
/// is proven by the shared accept/reject vector set (see the tests below). Length is counted in
/// Unicode scalar values; the shared vectors are ASCII, so byte/char/UTF-16 lengths all coincide.
pub fn passphrase_acceptable(passphrase: &str) -> bool {
    let score = u8::from(zxcvbn::zxcvbn(passphrase, &[]).score());
    score >= 4 && passphrase.chars().count() >= 12
}

/// Base64-decode `s` (padded standard first, then unpadded) and return the DECODED byte length, or
/// `None` if it isn't valid base64. Used to check the 4S descriptor's iv/mac decode to exact
/// lengths — a wrong-length or non-base64 value must be rejected, not merely non-empty.
fn b64_len(s: &str) -> Option<usize> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(s))
        .ok()
        .map(|bytes| bytes.len())
}

/// Validate the OPTIONAL `passphrase` block of a 4S key descriptor (Codex #5). Present only for a
/// passphrase-derived key; when present it MUST be a well-formed PBKDF2 block: `m.pbkdf2`, integer
/// iterations in `[100_000, 5_000_000]`, a plain UTF-8 salt of 16–64 bytes (NOT base64 — Matrix
/// stores the PBKDF2 salt as a string), and `bits`, if present, exactly 256.
fn passphrase_block_is_valid(pass: &serde_json::Value) -> bool {
    let Some(obj) = pass.as_object() else {
        return false;
    };
    if obj.get("algorithm").and_then(|v| v.as_str()) != Some("m.pbkdf2") {
        return false;
    }
    // `as_u64` is `None` for a float (e.g. `5e5`, `500000.5`), a negative, or a string — so this
    // simultaneously enforces "is an integer" and the range.
    let iterations_ok = obj
        .get("iterations")
        .and_then(|v| v.as_u64())
        .is_some_and(|n| (100_000..=5_000_000).contains(&n));
    if !iterations_ok {
        return false;
    }
    // The salt's UTF-8 BYTE length must be 16–64 (`str::len` is the byte length).
    let salt_ok = obj
        .get("salt")
        .and_then(|v| v.as_str())
        .is_some_and(|s| (16..=64).contains(&s.len()));
    if !salt_ok {
        return false;
    }
    if let Some(bits) = obj.get("bits") {
        if bits.as_u64() != Some(256) {
            return false;
        }
    }
    true
}

/// Fail-CLOSED validation of a (server-controlled) 4S default-key descriptor against the exact
/// Matrix bounds (Codex #5), BEFORE any key is derived from it. The SDK's key-open path can accept
/// a MAC-less/malformed descriptor, and account data is server-controlled, so `restore_encryption`
/// rejects an invalid descriptor rather than trusting it:
/// - `algorithm` is `m.secret_storage.v1.aes-hmac-sha2`;
/// - `iv` base64-decodes to EXACTLY 16 bytes; `mac` base64-decodes to EXACTLY 32 bytes;
/// - the `passphrase` block is OPTIONAL (a random/base58-only key omits it — that descriptor is
///   VALID for the base58 restore path), and is validated only when present.
pub fn descriptor_is_valid(descriptor: &serde_json::Value) -> bool {
    if descriptor.get("algorithm").and_then(|v| v.as_str())
        != Some("m.secret_storage.v1.aes-hmac-sha2")
    {
        return false;
    }
    if descriptor
        .get("iv")
        .and_then(|v| v.as_str())
        .and_then(b64_len)
        != Some(16)
    {
        return false;
    }
    if descriptor
        .get("mac")
        .and_then(|v| v.as_str())
        .and_then(b64_len)
        != Some(32)
    {
        return false;
    }
    match descriptor.get("passphrase") {
        Some(pass) => passphrase_block_is_valid(pass),
        None => true,
    }
}

/// Fetch the server-stored descriptor of the account's DEFAULT secret-storage key — the
/// `m.secret_storage.key.<id>` global account-data event named by `m.secret_storage.default_key` —
/// as raw JSON, so `restore_encryption` can validate it against `descriptor_is_valid` before
/// trusting it (Codex #5). No default key configured → `InvalidInput` (nothing to restore from).
pub async fn fetch_default_key_descriptor(client: &Client) -> Result<serde_json::Value, AppError> {
    let default = client
        .encryption()
        .secret_storage()
        .fetch_default_key_id()
        .await
        .map_err(|e| opaque("ServerError", "read default recovery key", e))?
        .ok_or_else(|| AppError::of("InvalidInput", "No recovery is set up for this account."))?;
    let key_id = default
        .deserialize()
        .map_err(|e| opaque("ServerError", "decode default recovery key", e))?
        .key_id;
    let event_type = format!("m.secret_storage.key.{key_id}");
    let raw = client
        .account()
        .fetch_account_data(event_type.as_str().into())
        .await
        .map_err(|e| opaque("ServerError", "read recovery descriptor", e))?
        .ok_or_else(|| AppError::of("InvalidInput", "The recovery descriptor is missing."))?;
    raw.deserialize_as::<serde_json::Value>()
        .map_err(|e| opaque("ServerError", "decode recovery descriptor", e))
}

/// The keychain entry name for an account's crypto-store passphrase. PER-ACCOUNT (not a single
/// global key) so signing out of / switching one account can purge exactly its key without
/// touching another account's store (N3).
#[cfg_attr(debug_assertions, allow(dead_code))]
fn passphrase_key(server: &str, username: &str) -> String {
    format!("{KEYRING_KEY}:{}", account_key(server, username))
}

/// The per-account crypto-store passphrase from the OS keychain, lazily created (32 random
/// bytes, hex) on first run. Encrypts the sqlite crypto store at rest; only ever lives in the
/// platform secret store (Keychain / Credential Manager / Secret Service).
pub fn store_passphrase(server: &str, username: &str) -> Result<String, AppError> {
    #[cfg(debug_assertions)]
    {
        // DEV: an unsigned `tauri dev` binary has no stable macOS Keychain ACL, so the OS re-prompts
        // ("<app> wants to use your confidential information…") on EVERY access and "Always Allow"
        // doesn't survive a rebuild — painfully slow logins. Use a deterministic dev passphrase
        // instead (no keychain, no prompt). `build_client` recreates a store it can't open, so the
        // switch from a prior keychain-encrypted store self-heals. Dev data is local + not CUI;
        // RELEASE (signed) builds use the OS keychain below — the real IL-4 data-at-rest store.
        Ok(format!(
            "dev-insecure-store-key-{}",
            account_key(server, username)
        ))
    }
    #[cfg(not(debug_assertions))]
    {
        let entry = keyring::Entry::new(KEYRING_SERVICE, &passphrase_key(server, username))
            .map_err(keychain_err)?;
        match entry.get_password() {
            Ok(pass) => Ok(pass),
            Err(keyring::Error::NoEntry) => {
                let pass = random_hex();
                entry.set_password(&pass).map_err(keychain_err)?;
                Ok(pass)
            }
            Err(e) => Err(keychain_err(e)),
        }
    }
}

/// Purge an account's at-rest crypto state on logout: the encrypted store dir (its decryptable
/// history), the keychain passphrase (the store's wrapping KEY), and the remembered device id.
/// Without this, sign-out leaves BOTH the ciphertext and its key on the device (N3) — an account
/// switch would also expose the prior account's CUI. Best-effort: a missing piece is not an error.
pub fn purge_account(data_dir: &Path, server: &str, username: &str) {
    let _ = std::fs::remove_dir_all(crypto_store_dir(data_dir, server, username));
    // Release: also drop the keychain passphrase (the store's wrapping key). Debug uses a
    // deterministic dev passphrase (no keychain entry), so there's nothing to delete.
    #[cfg(not(debug_assertions))]
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &passphrase_key(server, username)) {
        let _ = entry.delete_credential();
    }
    forget_device_id(data_dir, server, username);
}

/// Drop the remembered device id for an account (the device is deactivated server-side on
/// logout, so reusing it next login would fail). Best-effort.
fn forget_device_id(data_dir: &Path, server: &str, username: &str) {
    let path = devices_file(data_dir);
    let Some(mut map) = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(&raw).ok())
    else {
        return;
    };
    if map.remove(&account_key(server, username)).is_some() {
        if let Ok(json) = serde_json::to_string(&map) {
            let _ = std::fs::write(&path, json);
        }
    }
}

#[cfg_attr(debug_assertions, allow(dead_code))]
fn keychain_err(e: keyring::Error) -> AppError {
    AppError::of("ServerError", format!("crypto-store keychain: {e}"))
}

/// The homeserver URL + the login username + the authenticated session, persisted together so a
/// relaunch can rebuild the client against the SAME per-account store. `username` is the EXACT
/// login identifier the store/passphrase were keyed with at login — NOT the canonical Matrix
/// localpart, which may differ (case, a full user id, or a 3pid). Persisting it means restore +
/// purge open the same store/passphrase instead of a divergent one that loses the crypto/event
/// store (P2). server + username are non-secret but needed to re-key.
#[derive(serde::Serialize, serde::Deserialize)]
struct StoredSession {
    server: String,
    username: String,
    /// How the session was established (`"password"` / `"sso"`) — drives auth-type-specific UI
    /// (e.g. the devices dialog offers SSO re-auth instead of a password field). Defaults to
    /// `"password"` for sessions persisted before the field existed.
    #[serde(default = "default_auth_type")]
    auth_type: String,
    session: MatrixSession,
}

fn default_auth_type() -> String {
    "password".to_string()
}

/// Persist the authenticated session (access token + device) in the OS keychain, so relaunch
/// restores it instead of re-authenticating. `username` MUST be the same value passed to
/// `build_client`/`store_passphrase` at login (the store's account key). Approved data-at-rest
/// posture: native persists credentials keychain-protected (docs/data-at-rest-posture.md).
pub fn save_session(
    client: &Client,
    server: &str,
    username: &str,
    auth_type: &str,
) -> Result<(), AppError> {
    let session = client
        .matrix_auth()
        .session()
        .ok_or_else(|| AppError::of("ServerError", "no session to persist"))?;
    let json = serde_json::to_string(&StoredSession {
        server: server.to_string(),
        username: username.to_string(),
        auth_type: auth_type.to_string(),
        session,
    })
    .map_err(|e| AppError::of("ServerError", format!("session serialize: {e}")))?;
    #[cfg(debug_assertions)]
    {
        // DEV: a temp file (owner-only), not the keychain (avoids the unsigned-`tauri dev` re-prompt).
        dev_write_session(&json)
    }
    #[cfg(not(debug_assertions))]
    {
        keyring::Entry::new(KEYRING_SERVICE, KEYRING_SESSION_KEY)
            .map_err(keychain_err)?
            .set_password(&json)
            .map_err(keychain_err)
    }
}

/// The persisted (server, username, session) if one exists — for stay-signed-in restore + logout
/// purge. `username` is the login key the store was created with (use it, not the canonical
/// localpart, to hit the SAME store — P2).
pub fn load_session() -> Option<(String, String, String, MatrixSession)> {
    #[cfg(debug_assertions)]
    let json = dev_read_session()?;
    #[cfg(not(debug_assertions))]
    let json = keyring::Entry::new(KEYRING_SERVICE, KEYRING_SESSION_KEY)
        .ok()?
        .get_password()
        .ok()?;
    let stored: StoredSession = serde_json::from_str(&json).ok()?;
    Some((
        stored.server,
        stored.username,
        stored.auth_type,
        stored.session,
    ))
}

/// Read the dev session file, refusing to FOLLOW a symlink — an attacker in shared `/tmp` could
/// point the predictable path at a session file they control (a bogus/injected login). On Unix we
/// reject anything that isn't a regular file; macOS's per-user temp makes this moot but /tmp needs
/// it. (Pairs with `dev_write_session`'s fail-closed write.)
#[cfg(debug_assertions)]
fn dev_read_session() -> Option<String> {
    let path = dev_session_file();
    #[cfg(unix)]
    if !std::fs::symlink_metadata(&path).ok()?.file_type().is_file() {
        return None;
    }
    std::fs::read_to_string(&path).ok()
}

/// Remove the persisted session (explicit logout / a stale token on restore). Best-effort:
/// a missing entry is not an error.
pub fn clear_session() {
    #[cfg(debug_assertions)]
    {
        let _ = std::fs::remove_file(dev_session_file());
    }
    #[cfg(not(debug_assertions))]
    {
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_SESSION_KEY) {
            let _ = entry.delete_credential();
        }
    }
}

#[cfg_attr(debug_assertions, allow(dead_code))]
fn random_hex() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("OS RNG unavailable");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("chat-crypto-test-{tag}"));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn same_localpart_on_different_servers_does_not_collide() {
        let dir = tmp("collide");
        remember_device_id(&dir, "https://a.example", "alice", "DEV_A");
        remember_device_id(&dir, "https://b.example", "alice", "DEV_B");
        // Each account keeps its OWN device id (no cross-server reuse)…
        assert_eq!(
            remembered_device_id(&dir, "https://a.example", "alice").as_deref(),
            Some("DEV_A")
        );
        assert_eq!(
            remembered_device_id(&dir, "https://b.example", "alice").as_deref(),
            Some("DEV_B")
        );
        // …and a DISTINCT crypto store root.
        assert_ne!(
            crypto_store_dir(&dir, "https://a.example", "alice"),
            crypto_store_dir(&dir, "https://b.example", "alice"),
        );
    }

    #[test]
    fn sso_hint_round_trips_and_is_server_scoped() {
        let dir = tmp("sso-hint");
        remember_sso_device_hint(&dir, "https://a.example", "DEV_SSO");
        assert_eq!(
            sso_device_hint(&dir, "https://A.example/").as_deref(),
            Some("DEV_SSO"),
            "hint is normalized like account keys (case + trailing slash)"
        );
        assert_eq!(sso_device_hint(&dir, "https://b.example"), None);
    }

    #[test]
    fn sso_hint_falls_back_to_the_servers_only_account_then_goes_ambiguous() {
        let dir = tmp("sso-fallback");
        // One known (password) account on the server → its device is the hint (password→SSO
        // switch on a single-user machine keeps the store + E2EE intact).
        remember_device_id(&dir, "https://hs.example", "alice", "DEV_A");
        assert_eq!(
            sso_device_hint(&dir, "https://hs.example").as_deref(),
            Some("DEV_A")
        );
        // A second account makes it ambiguous → no hint (never guess between users).
        remember_device_id(&dir, "https://hs.example", "bob", "DEV_B");
        assert_eq!(sso_device_hint(&dir, "https://hs.example"), None);
        // An explicit SSO hint wins regardless of ambiguity.
        remember_sso_device_hint(&dir, "https://hs.example", "DEV_SSO");
        assert_eq!(
            sso_device_hint(&dir, "https://hs.example").as_deref(),
            Some("DEV_SSO")
        );
    }

    #[test]
    fn sso_hint_key_cannot_collide_with_an_account_entry() {
        let dir = tmp("sso-collide");
        remember_sso_device_hint(&dir, "https://hs.example", "DEV_SSO");
        // The hint must not read back as any account's remembered device.
        assert_eq!(
            remembered_device_id(&dir, "https://hs.example", "sso"),
            None
        );
        assert_eq!(
            remembered_device_id(&dir, "https://hs.example", "sso-hint"),
            None
        );
    }

    #[test]
    fn homeserver_is_normalized_for_trailing_slash_and_case() {
        let dir = tmp("normalize");
        remember_device_id(&dir, "https://Matrix.ORG/", "bob", "DEV1");
        // Same account despite trailing slash + case → same remembered device + store.
        assert_eq!(
            remembered_device_id(&dir, "https://matrix.org", "bob").as_deref(),
            Some("DEV1")
        );
        assert_eq!(
            crypto_store_dir(&dir, "https://Matrix.ORG/", "bob"),
            crypto_store_dir(&dir, "https://matrix.org", "bob"),
        );
    }

    #[test]
    fn full_mxid_and_bare_localpart_are_the_same_account() {
        let dir = tmp("mxid");
        remember_device_id(&dir, "https://matrix.org", "@alice:matrix.org", "DEV1");
        // Typing the bare localpart next time reuses the same device — not a fork.
        assert_eq!(
            remembered_device_id(&dir, "https://matrix.org", "alice").as_deref(),
            Some("DEV1")
        );
        assert_eq!(
            crypto_store_dir(&dir, "https://matrix.org", "@alice:matrix.org"),
            crypto_store_dir(&dir, "https://matrix.org", "alice"),
        );
    }

    /// The accept/reject vectors SHARED with the TS suite (a later task wires TS to the same file),
    /// so web (zxcvbn-ts) and native (the `zxcvbn` crate) provably enforce the IDENTICAL policy —
    /// no weaker native floor (Codex #4/#5).
    fn load_vectors() -> serde_json::Value {
        let raw = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/passphrase-vectors.json"
        ))
        .expect("shared passphrase-vectors.json must be readable");
        serde_json::from_str(&raw).expect("shared passphrase-vectors.json must be valid JSON")
    }

    #[test]
    fn passphrase_acceptable_matches_the_shared_vectors() {
        let vectors = load_vectors();
        for p in vectors["passphrases"]["accept"].as_array().unwrap() {
            let p = p.as_str().unwrap();
            assert!(
                passphrase_acceptable(p),
                "strength policy must ACCEPT the shared vector {p:?}"
            );
        }
        for p in vectors["passphrases"]["reject"].as_array().unwrap() {
            let p = p.as_str().unwrap();
            assert!(
                !passphrase_acceptable(p),
                "strength policy must REJECT the shared vector {p:?}"
            );
        }
    }

    #[test]
    fn rotation_is_allowed_only_when_recovery_is_fully_enabled() {
        // `reset_key()` on an incomplete/new-device state can strand recovery (it rebuilds the
        // default store from local secrets only), so rotation is refused unless FULLY Enabled.
        assert!(recovery_ready_for_rotation(RecoveryState::Enabled));
        assert!(!recovery_ready_for_rotation(RecoveryState::Incomplete));
        assert!(!recovery_ready_for_rotation(RecoveryState::Disabled));
        assert!(!recovery_ready_for_rotation(RecoveryState::Unknown));
    }

    #[test]
    fn descriptor_is_valid_matches_the_shared_vectors() {
        let vectors = load_vectors();
        for d in vectors["descriptors"]["accept"].as_array().unwrap() {
            assert!(
                descriptor_is_valid(d),
                "descriptor validator must ACCEPT the shared vector {d}"
            );
        }
        for d in vectors["descriptors"]["reject"].as_array().unwrap() {
            assert!(
                !descriptor_is_valid(d),
                "descriptor validator must REJECT the shared vector {d}"
            );
        }
    }
}
