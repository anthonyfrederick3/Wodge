//! Session lifecycle: login, stay-signed-in restore, logout. Plus the shared client-build
//! helpers (per-account keychain-encrypted store) and the homeserver-URL validator.

use crate::bridge::spawn_sync;
use crate::dto::{ServerInfoDto, SessionDto, SsoProviderDto};
use crate::error::{login_error, opaque, AppError};
use crate::state::AppState;
use matrix_sdk::store::RoomLoadSettings;
use matrix_sdk::Client;
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager, State};
use url::Url;

/// Enforce that the homeserver URL is https (or http on loopback for dev) BEFORE
/// building the client — the Rust process does the networking under the native
/// layer, so nothing else constrains it to TLS (IL-4). Mirrors the web loader's
/// `isValidHomeserverUrl`.
pub(crate) fn require_valid_server(server: &str) -> Result<(), AppError> {
    let url =
        Url::parse(server).map_err(|_| AppError::of("InvalidInput", "Invalid homeserver URL"))?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() == "https" || (url.scheme() == "http" && loopback) {
        Ok(())
    } else {
        Err(AppError::of(
            "InvalidInput",
            "Homeserver must use https (http allowed only on loopback)",
        ))
    }
}
/// Per-user app data dir (holds the `crypto/` store + the remembered `devices.json`).
pub(crate) fn app_data_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map_err(|e| opaque("ServerError", "app data dir", e))
}
/// Build a client against `server` with the per-account keychain-encrypted sqlite store. Shared
/// by login (fresh auth) and current_session (restore a persisted session) so both land on the
/// SAME store dir + passphrase — otherwise a restored session couldn't see its own crypto store.
pub(crate) async fn build_client(
    data_dir: &std::path::Path,
    server: &str,
    username: &str,
) -> Result<Client, AppError> {
    let passphrase = crate::crypto::store_passphrase(server, username)?;
    // Per-account store dir (server + user) — never a single shared root, so two accounts
    // (incl. the same localpart on different homeservers) don't collide.
    let dir = crate::crypto::crypto_store_dir(data_dir, server, username);
    match Client::builder()
        .homeserver_url(server)
        .sqlite_store(&dir, Some(&passphrase))
        .build()
        .await
    {
        Ok(client) => Ok(client),
        // DEV: a store from a prior build (e.g. the OLD keychain passphrase, before the dev-key
        // switch) can't be decrypted with the current passphrase — wipe it and start fresh (dev
        // data only) so the switch self-heals. RELEASE surfaces the error: a store it can't open is
        // a real problem, not something to silently discard the crypto keys over.
        #[cfg(debug_assertions)]
        Err(e) => {
            eprintln!("[chat] dev: crypto store unopenable ({e}); recreating fresh");
            let _ = std::fs::remove_dir_all(&dir);
            Ok(Client::builder()
                .homeserver_url(server)
                .sqlite_store(&dir, Some(&passphrase))
                .build()
                .await?)
        }
        #[cfg(not(debug_assertions))]
        Err(e) => Err(e.into()),
    }
}
/// Holds a superseded login's uncommitted store and purges it on drop UNLESS disarmed — so a login
/// that takes that pending store but then fails (a mistyped password, a probe error) BEFORE it can
/// reuse the store still cleans it up on the early return instead of orphaning it (audit-6 P2). On
/// auth success the caller disarms it and settles the store (reuse if same account, else purge).
struct OrphanStoreGuard {
    data_dir: PathBuf,
    account: Option<(String, String)>,
}
impl OrphanStoreGuard {
    /// Stop the drop-purge and hand back the held account for the caller to settle.
    fn disarm(&mut self) -> Option<(String, String)> {
        self.account.take()
    }
}
impl Drop for OrphanStoreGuard {
    fn drop(&mut self) {
        if let Some((server, username)) = self.account.take() {
            crate::crypto::purge_account(&self.data_dir, &server, &username);
        }
    }
}

/// The generation-guarded background install shared by password AND SSO login. Both authenticate on a
/// throwaway probe client, then hand the resulting `session` here; this records the pending store (so
/// a logout / superseding login during the pre-install window can purge it), then OFF-THREAD opens
/// the persistent encrypted store, restores the session into it, syncs, and installs via the
/// generation-checked `commit_restore` — session persist happens ONLY behind that install, so a
/// supersede can neither resurrect a session after logout nor overwrite a newer login. The invisible
/// cross-signing setup runs AFTER the install (a fresh SSO account's UIA step-up can poll the browser
/// for ~2 minutes — it must not hold the whole session hostage past require_client's wait; audit-7
/// P2). `commit_restore` marks `encryption_setup_pending` under the client lock before publishing, so
/// a passphrase-driven `bootstrap_encryption` fail-closed-waits for cross-signing before enabling
/// recovery (Codex #2/#3). The task lives in `restore_task`, so a logout/login supersede aborts+awaits it
/// before purging (no store recreate). `generation` MUST be captured by the caller right after its
/// own `invalidate_restore`. `bootstrap_password` is "" for SSO — `ensure_account_encryption` then
/// satisfies a fresh account's UIA via the SSO fallback page instead of a password echo. `auth_type`
/// is persisted with the session (drives SSO-vs-password UI). `pre_store` is the login's
/// device-continuity disk work — it runs inside the claim's lifecycle critical section, so a
/// superseded login can never purge/rewrite the newer login's store or device entries (audit-7 P1).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn spawn_session_install(
    state: &AppState,
    app: &AppHandle,
    data_dir: PathBuf,
    server: String,
    username: String,
    session: matrix_sdk::authentication::matrix::MatrixSession,
    bootstrap_password: String,
    auth_type: &'static str,
    generation: u64,
    pre_store: impl FnOnce() + Send,
) -> Result<(), AppError> {
    // A newer login / logout may have superseded us DURING auth (the probe, or SSO's long token
    // exchange) — the generation is then already bumped. If so, touch NO shared state: set_pending_store
    // would clobber the newer login's key (a later logout would purge the wrong store + orphan the
    // newer one), set_restoring(true) could strand require_client for the 30s timeout, and
    // set_restore_task would abort the newer login's install task. We opened no store yet (build_client
    // is in the task), so there's nothing to clean up — return Conflict so the UI does not treat the
    // stale login as successful (audit-6 P1).
    if state.restore_generation() != generation {
        return Err(AppError::of(
            "Conflict",
            "Sign-in was superseded by a newer session",
        ));
    }
    let account = (server.clone(), username.clone());
    let app_bg = app.clone();
    let (start_tx, start_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        // Do not open the store until the caller has atomically recorded our task + pending-store key;
        // otherwise logout could miss the handle/key in the tiny window right after tokio::spawn.
        if start_rx.await.is_err() {
            return;
        }
        let st = app_bg.state::<AppState>();
        // Bail BEFORE opening a store if already superseded — nothing on disk to clean up yet.
        if st.restore_generation() != generation {
            return;
        }
        let client = match build_client(&data_dir, &server, &username).await {
            Ok(c) => c,
            Err(e) => {
                eprintln!("[chat] login: store open failed: {e}");
                if st.restore_generation() == generation {
                    st.set_restoring(false);
                }
                return;
            }
        };
        if let Err(e) = client
            .matrix_auth()
            .restore_session(session, RoomLoadSettings::default())
            .await
        {
            eprintln!("[chat] login: restore into store failed: {e}");
            if st.restore_generation() == generation {
                st.set_restoring(false);
            }
            return;
        }
        // Subscribe the event cache BEFORE the first sync (activity/unread), sync LAZILY (member
        // counts). Best-effort.
        if let Err(e) = client.event_cache().subscribe() {
            eprintln!("[chat] event cache subscribe failed (activity/unread stubbed): {e}");
        }
        client
            .sync_once(crate::bridge::lazy_sync_settings())
            .await
            .ok();
        // Atomic, generation-checked install — a no-op (sync aborted) if a logout / newer login
        // superseded this login while it set up. Committed BEFORE the E2EE bootstrap: a fresh SSO
        // account's UIA step-up can poll the browser ~2 minutes, and require_client only waits ~30s
        // — the session must be live (rooms flowing) while that runs, not held hostage (audit-7 P2).
        let sync = spawn_sync(client.clone(), app_bg.clone());
        let persist = client.clone();
        let installed = st
            .commit_restore(
                generation,
                (server.clone(), username.clone()),
                auth_type,
                client,
                sync,
                true, // fresh login → mark cross-signing setup in-flight (see below)
            )
            .await;
        if !installed {
            // Superseded: pending_store stays set — whoever superseded us (teardown_session, which
            // awaited this task first, or a different-account login) owns purging the store. Cleanup
            // can't live here — this task can be ABORTED before reaching this point (audit-6 P2).
            return;
        }
        // The setup-pending flag was set INSIDE commit_restore, UNDER the client lock, BEFORE the
        // client was published (Codex race #2) — so a concurrent bootstrap_encryption that grabs the
        // freshly-published client always sees it and fail-closed-waits for cross-signing.
        // The store is now the live account, not a pending orphan — stop tracking it for purge.
        st.clear_pending_store().await;
        // Persist the session ONLY behind the generation-checked install, so a superseded login
        // can never write a stale session to the keychain over a newer one (audit-6 P1).
        if let Err(e) = crate::crypto::save_session(&persist, &server, &username, auth_type) {
            eprintln!("[chat] session persist failed (will re-auth next launch): {e}");
        }
        st.set_restoring(false);
        // Nudge the UI to refetch the session (real display name / avatar) — rooms flow from here.
        let _ = app_bg.emit(crate::bridge::MX_EVENT, session_state_event());
        // Post-install cross-signing setup (best-effort — a failure must not undo the login).
        // Recovery is NO LONGER auto-minted at login (Codex P0 #2): recovery-enable waits for the
        // user's passphrase in `bootstrap_encryption`. This only settles cross-signing so the
        // account is ready for the passphrase-driven recovery-enable.
        if let Err(e) =
            crate::crypto::ensure_account_encryption(&persist, &username, &bootstrap_password).await
        {
            eprintln!("[chat] E2EE cross-signing setup skipped: {e}");
        }
        // Settle the pending flag only if we're STILL the live session — a supersede mid-setup
        // aborted us conceptually (it force-cleared the flag and owns state now). The flag gates
        // `bootstrap_encryption`, which waits for cross-signing before enabling recovery.
        if st.restore_generation() == generation {
            st.set_encryption_setup_pending(false);
            // Second nudge: the encryption UI re-reads state now cross-signing has settled.
            let _ = app_bg.emit(crate::bridge::MX_EVENT, session_state_event());
        }
    });
    if !state
        .claim_session_install(generation, account, handle, pre_store)
        .await
    {
        return Err(AppError::of(
            "Conflict",
            "Sign-in was superseded by a newer session",
        ));
    }
    let _ = start_tx.send(());
    Ok(())
}

async fn register_request(url: &str, body: &Value) -> Result<(u16, Value), AppError> {
    let resp = reqwest::Client::new()
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(serde_json::to_vec(body).unwrap_or_default())
        .send()
        .await
        .map_err(|_| AppError::of("NetworkError", "Could not reach the homeserver"))?;
    let status = resp.status().as_u16();
    let bytes = resp
        .bytes()
        .await
        .map_err(|_| AppError::of("ServerError", "Malformed homeserver response"))?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}

fn dummy_auth_session(status: u16, body: &Value) -> Option<&str> {
    if status != 401 {
        return None;
    }
    let open = body["flows"].as_array()?.iter().any(|flow| {
        flow["stages"]
            .as_array()
            .is_some_and(|stages| stages.iter().all(|stage| stage == "m.login.dummy"))
    });
    body["session"].as_str().filter(|_| open)
}

fn register_error(status: u16, body: &Value) -> AppError {
    match (status, body["errcode"].as_str().unwrap_or_default()) {
        (_, "M_USER_IN_USE" | "M_EXCLUSIVE") => AppError::of("Conflict", "That username is taken"),
        (_, "M_INVALID_USERNAME") => {
            AppError::of("InvalidInput", "That username can't be used. Try another.")
        }
        (_, code) if code == "M_WEAK_PASSWORD" || code.starts_with("M_PASSWORD_") => {
            AppError::of("InvalidInput", "Choose a stronger password.")
        }
        (429, _) => AppError::of("RateLimited", "Too many sign-up attempts"),
        (401 | 403, _) => AppError::of("Forbidden", "This server doesn't allow sign-ups"),
        _ => AppError::of("ServerError", "The homeserver rejected the sign-up"),
    }
}

#[tauri::command]
pub async fn register_account(
    server: String,
    username: String,
    password: String,
) -> Result<(), AppError> {
    require_valid_server(&server)?;
    if username.is_empty() || password.is_empty() {
        return Err(AppError::of(
            "InvalidInput",
            "Username and password are required",
        ));
    }
    let url = format!(
        "{}/_matrix/client/v3/register",
        server.trim_end_matches('/')
    );
    let mut body = json!({ "username": username, "password": password, "inhibit_login": true });
    let (mut status, mut reply) = register_request(&url, &body).await?;
    if let Some(session) = dummy_auth_session(status, &reply) {
        body["auth"] = json!({ "type": "m.login.dummy", "session": session });
        (status, reply) = register_request(&url, &body).await?;
    }
    if status == 200 {
        Ok(())
    } else {
        Err(register_error(status, &reply))
    }
}

#[tauri::command]
pub async fn login_password(
    state: State<'_, AppState>,
    app: AppHandle,
    server: String,
    username: String,
    password: String,
) -> Result<SessionDto, AppError> {
    require_valid_server(&server)?;
    let data_dir = app_data_dir(&app)?;
    // A background stay-signed-in restore / progressive login may still be in flight; invalidate it
    // so its late commit_restore can't overwrite the client THIS login installs (audit-5 P1). It
    // hands back any store that login opened but never committed. Hold it in a guard that purges it
    // if we return early (below) before we can reuse it — the same-account skip only applies once
    // auth SUCCEEDS, else a mistyped-password retry would drop the tracking + orphan it (audit-6 P2).
    let mut orphan = OrphanStoreGuard {
        data_dir: data_dir.clone(),
        account: state.invalidate_restore().await,
    };
    // Capture the generation NOW, right after our own invalidate — a supersede during the probe below
    // (or the background install) then bumps it past this value and commit_restore refuses to install.
    let generation = state.restore_generation();
    // Check credentials on a THROWAWAY memory client — it has no encrypted store to open, so a WRONG
    // password fails in ~one round-trip instead of first paying the store's key derivation (a debug
    // build clocks that at ~8s; a release build ~0.3s — but a wrong password should pay neither). The
    // persistent, encrypted store is then opened OFF the critical path and this SAME session restored
    // into it — the exact probe-then-store pattern the SSO path uses.
    let probe = Client::builder().homeserver_url(&server).build().await?;
    let mut login = probe
        .matrix_auth()
        .login_username(&username, &password)
        .initial_device_display_name("AstroNote (desktop)");
    // Reuse the remembered device id so the restored session matches the persistent store's crypto
    // keys (device reuse — no E2EE re-bootstrap across relaunch).
    let remembered = crate::crypto::remembered_device_id(&data_dir, &server, &username);
    if let Some(ref device_id) = remembered {
        login = login.device_id(device_id);
    }
    login.await.map_err(login_error)?; // a 403 here is bad credentials → NotAuthenticated (fast)
    let mx_session = probe
        .matrix_auth()
        .session()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Login produced no session"))?;
    // Identity for the shell (cheap profile reads on the probe — no sync needed). The login screen
    // dismisses NOW; the store open + first sync + E2EE bootstrap all run in the background, exactly
    // like the stay-signed-in restore (and the web, which never awaits the initial sync).
    let session = SessionDto::from_client(&probe, &server, "password").await;
    // Device-remember happens as the claim's pre_store (inside the lifecycle critical section), so a
    // login superseded during the probe can never rewrite the newer login's device entry (audit-7 P1).
    let pre_store = {
        let (data_dir, server, username) = (data_dir.clone(), server.clone(), username.clone());
        let device_id = probe.device_id().map(|d| d.to_string());
        move || {
            if let Some(device_id) = device_id {
                crate::crypto::remember_device_id(&data_dir, &server, &username, &device_id);
            }
        }
    };
    // Open the store + first sync + install + E2EE bootstrap OFF the critical path (generation-guarded
    // background task in restore_task), so the login screen dismisses immediately to a roomless
    // homescreen — the SAME shared install path SSO uses.
    spawn_session_install(
        &state,
        &app,
        data_dir.clone(),
        server.clone(),
        username.clone(),
        mx_session,
        password,
        "password",
        generation,
        pre_store,
    )
    .await?;
    // The install claim succeeded — disarm the guard and settle the superseded store: REUSE it if it's
    // the same account this login will open (its device keys match, via device reuse), else purge the
    // different-account store. If the claim had failed, the still-armed guard would have purged it.
    if let Some((prev_server, prev_user)) = orphan.disarm() {
        if prev_server != server || prev_user != username {
            crate::crypto::purge_account(&data_dir, &prev_server, &prev_user);
        }
    }
    Ok(session)
}
#[tauri::command]
pub async fn current_session(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<Option<SessionDto>, AppError> {
    // Already signed in THIS run? Clone the client out and RELEASE the lock before the network
    // read (from_client fetches the display name). NB: this MUST be a `let` binding, not
    // `if let ... = ...lock().await.clone()` — in edition 2021 the guard temporary in an `if let`
    // scrutinee lives to the END of the block, so it would be held across the await (the A6/N7
    // stall, invisible to clippy). Binding first drops the guard at the `;`.
    let existing = state.client.lock().await.clone();
    if let Some(client) = existing {
        let hs = client.homeserver().to_string();
        // The LIVE session's auth type, installed by commit_restore — never the persisted copy,
        // which is best-effort (a keychain save failure / stale session would misreport an SSO
        // session as password and break the devices dialog's IdP re-auth — audit-7 P2). Persisted
        // auth type is only for the relaunch restore below, where it's the only source.
        let auth_type = state
            .live_auth_type()
            .await
            .unwrap_or_else(|| "password".to_string());
        return Ok(Some(
            SessionDto::from_client(&client, &hs, &auth_type).await,
        ));
    }
    // Otherwise, restore a keychain-persisted session (stay-signed-in — docs/data-at-rest-posture).
    // Use the PERSISTED login username (the exact key the store was created with), NOT the
    // canonical localpart — they can differ, and the canonical one would open a different, empty
    // store and lose the original crypto/event store (P2).
    let Some((server, username, auth_type, session)) = crate::crypto::load_session() else {
        return Ok(None);
    };
    // FAST PATH: return the identity from the persisted session IMMEDIATELY so the shell renders
    // now, and build the client (restore_session eagerly loads EVERY room — seconds for a big
    // account) in the BACKGROUND. require_client waits for it, so the room list + other queries
    // stream in once it lands instead of the whole app blocking on "Loading…". displayName is the
    // localpart placeholder until the background restore emits session.state and the UI refetches
    // the real profile.
    let fast = SessionDto {
        user_id: session.meta.user_id.to_string(),
        display_name: session.meta.user_id.localpart().to_string(),
        avatar_mxc: None,
        server_url: server.clone(),
        device_id: session.meta.device_id.to_string(),
        auth_type: auth_type.clone(),
    };
    // Spawn the restore ONCE — a useSession refetch while it's in flight returns `fast` again. The
    // generation captured here lets `commit_restore` REFUSE to install the client if a logout / a
    // newer login supersedes this restore before it finishes, so it can't resurrect or overwrite
    // the live session (audit-5 P1).
    if state.claim_restore() {
        let generation = state.restore_generation();
        let app_bg = app.clone();
        let (start_tx, start_rx) = tokio::sync::oneshot::channel();
        let handle = tokio::spawn(async move {
            // Do not open the persisted store until logout/new login can see and abort this handle.
            if start_rx.await.is_err() {
                return;
            }
            let st = app_bg.state::<AppState>();
            // Every side effect on SHARED state (restoring flag, the persisted session, the UI
            // nudge) must first confirm THIS restore is still current: if a logout / newer login
            // bumped the generation, a superseded task must touch NOTHING — else e.g. its failure
            // path would clear_session() and delete the session the new login just saved (audit-5
            // P2). commit_restore is already generation-gated; these guards cover the other paths.
            let data_dir = match app_data_dir(&app_bg) {
                Ok(d) => d,
                Err(e) => {
                    eprintln!("[chat] restore: app data dir: {e}");
                    if st.restore_generation() == generation {
                        st.set_restoring(false);
                    }
                    return;
                }
            };
            let client = match build_client(&data_dir, &server, &username).await {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("[chat] restore: build client failed: {e}");
                    if st.restore_generation() == generation {
                        st.set_restoring(false);
                    }
                    return;
                }
            };
            if let Err(e) = client
                .matrix_auth()
                .restore_session(session, RoomLoadSettings::default())
                .await
            {
                eprintln!("[chat] restore failed: {e}");
                // Only drop the persisted session + nudge the UI if we're STILL the current restore
                // — otherwise a newer login owns the session and we'd wipe it.
                if st.restore_generation() == generation {
                    // Stale / revoked token — clear it so the UI refetch falls back to login.
                    crate::crypto::clear_session();
                    st.set_restoring(false);
                    let _ = app_bg.emit(crate::bridge::MX_EVENT, session_state_event());
                }
                return;
            }
            if let Err(e) = client.event_cache().subscribe() {
                eprintln!("[chat] event cache subscribe failed on restore: {e}");
            }
            // Atomic, generation-checked install — a no-op (and the sync is aborted) if superseded.
            // For a relaunch restore the PERSISTED auth type is the only source, so it's what
            // becomes the live one here.
            let sync = spawn_sync(client.clone(), app_bg.clone());
            let installed = st
                // Relaunch restore of an already-set-up account: NO post-install cross-signing setup
                // runs after this, so it must NOT mark the setup-pending flag (nothing would clear
                // it, and it would strand a later bootstrap_encryption's wait).
                .commit_restore(
                    generation,
                    (server, username),
                    &auth_type,
                    client,
                    sync,
                    false,
                )
                .await;
            if installed {
                // We ARE the current restore — clear the flag + nudge the UI to refetch the session.
                st.set_restoring(false);
                let _ = app_bg.emit(crate::bridge::MX_EVENT, session_state_event());
            }
            // If superseded (logout / a newer login), nothing was installed and we touch nothing —
            // the live session (its restoring flag included) is owned by whoever superseded us.
        });
        if state.claim_restore_task(generation, handle).await {
            let _ = start_tx.send(());
        }
    }
    Ok(Some(fast))
}

/// The `session.state` DataLayerEvent the sync bridge forwards — used to nudge the UI to refetch
/// the session after a background restore lands (so the placeholder identity fills in).
fn session_state_event() -> serde_json::Value {
    serde_json::json!({ "type": "session.state", "state": "online" })
}
#[tauri::command]
pub async fn logout(state: State<'_, AppState>, app: AppHandle) -> Result<(), AppError> {
    // Atomic teardown under the client lock: bumps the restore generation, aborts the restore +
    // sync tasks, and takes the client + account key — all serialized with commit_restore so an
    // in-flight background restore can't reinstall the session (P1) OR leave a sync loop running by
    // writing its sync task in the gap between our teardown steps (P2). The account key it returns
    // is the EXACT one the store was built with (captured at login/restore) — authoritative for the
    // purge even if the best-effort session persist failed.
    let (active, client, pending) = state.teardown_session().await;
    // Comments are room content, and this session no longer has rooms. A
    // different account signing in next would otherwise read the previous
    // one's discussions straight out of memory.
    state.clear_comments().await;
    // Typing state is likewise per-session room ephemera.
    state.clear_typing().await;
    let stored = crate::crypto::load_session();
    crate::crypto::clear_session();
    // Purge THIS account's at-rest crypto state — encrypted store, keychain passphrase, remembered
    // device id — even if NO client was installed: a logout during a login's pre-install window still
    // opened a store, and `pending` carries its key when active/stored/client are all absent (audit-6
    // P2). Key preference: installed active account > stored session > client identity > pending.
    if let Ok(dir) = app_data_dir(&app) {
        let key = active
            .or_else(|| {
                stored
                    .as_ref()
                    .map(|(server, username, _, _)| (server.clone(), username.clone()))
            })
            .or_else(|| {
                client.as_ref().and_then(|c| {
                    c.user_id()
                        .map(|uid| (c.homeserver().to_string(), uid.localpart().to_string()))
                })
            })
            .or(pending);
        if let Some((server, username)) = key {
            crate::crypto::purge_account(&dir, &server, &username);
        }
    }
    // Best-effort: server-side token revocation; local state is already cleared.
    if let Some(client) = client {
        let _ = client.matrix_auth().logout().await;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_https_and_http_loopback() {
        assert!(require_valid_server("https://chat.agency.gov").is_ok());
        assert!(require_valid_server("http://localhost:8008").is_ok());
        assert!(require_valid_server("http://127.0.0.1:8008").is_ok());
    }

    #[test]
    fn rejects_cleartext_non_loopback_and_garbage() {
        assert_eq!(
            require_valid_server("http://evil.example")
                .unwrap_err()
                .code,
            "InvalidInput"
        );
        // A loopback-lookalike host must not slip through the scheme check.
        assert_eq!(
            require_valid_server("http://localhost.evil.com")
                .unwrap_err()
                .code,
            "InvalidInput"
        );
        assert_eq!(
            require_valid_server("not-a-url").unwrap_err().code,
            "InvalidInput"
        );
    }
}

/// Discover a homeserver from a domain (discoverHomeserver): resolve `.well-known` to the base URL
/// and read which login flows it offers (password / SSO + identity providers). Builds a throwaway
/// unauthenticated client — takes no AppState. `supportsSlidingSync` is false (native uses standard
/// sync).
#[tauri::command]
pub async fn discover_homeserver(host: String) -> Result<ServerInfoDto, AppError> {
    use matrix_sdk::ruma::api::client::session::get_login_types::v3::LoginType;
    let client = Client::builder()
        .server_name_or_homeserver_url(host.trim())
        .build()
        .await
        .map_err(|_| {
            AppError::of(
                "NetworkError",
                "Could not reach the homeserver — check the address",
            )
        })?;
    let url = client.homeserver().to_string();
    let flows = client.matrix_auth().get_login_types().await?; // From<HttpError> classifies
    let mut supports_password = false;
    let mut supports_sso = false;
    let mut sso_identity_providers = Vec::new();
    for flow in flows.flows {
        match flow {
            LoginType::Password(_) => supports_password = true,
            LoginType::Sso(sso) => {
                supports_sso = true;
                sso_identity_providers = sso
                    .identity_providers
                    .into_iter()
                    .map(|p| SsoProviderDto {
                        id: p.id,
                        name: p.name,
                        icon_url: p.icon.map(|u| u.to_string()),
                    })
                    .collect();
            }
            _ => {}
        }
    }
    Ok(ServerInfoDto {
        url,
        supports_password,
        supports_sso,
        supports_sliding_sync: false,
        sso_identity_providers,
    })
}
