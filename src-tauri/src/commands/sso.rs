//! Native SSO sign-in via a loopback redirect (RFC 8252 — "OAuth for Native Apps"). `login_sso_start`
//! opens the homeserver's SSO URL in the SYSTEM browser (so the IdP's WebAuthn/passkeys work — a
//! webview would break phishing-resistant MFA) and starts a one-shot `127.0.0.1` listener; the
//! homeserver redirects the `loginToken` there. `login_sso_complete` awaits that token, exchanges it
//! (`m.login.token`), and establishes the persistent session. IL-4-clean: the token transits
//! loopback only, in memory, never stored.
//!
//! Two native-only wrinkles the web (memory store, no UIA) doesn't have:
//! - The persistent crypto store is keyed by `(server, username)`, unknown before login — so we do
//!   a throwaway token exchange to learn the user (requesting the per-server SSO device hint so a
//!   repeat login reuses its device), then restore that SAME session into the real per-account store.
//! - E2EE bootstrap needs step-up auth. SSO has no password, so a genuinely-fresh account satisfies
//!   the bootstrap's UIA via the SSO fallback page (`ensure_account_encryption` opens it in the
//!   system browser + polls — same pattern as SSO device sign-out); an existing identity restores
//!   without it. Best-effort either way.

use super::{app_data_dir, require_valid_server};
use crate::dto::{SessionDto, SsoFlowDto};
use crate::error::{login_error, AppError};
use crate::state::{AppState, PendingSso};
use matrix_sdk::Client;
use std::time::Duration;
use tauri::{AppHandle, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use url::Url;

/// How long the loopback waits for the browser redirect before giving up (matches the web popup).
const SSO_TIMEOUT: Duration = Duration::from_secs(300);

/// A 128-bit hex CSRF nonce (getrandom — already the crypto-store passphrase source).
fn random_state() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::getrandom(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Accept ONE loopback connection (bounded), parse `?state=&loginToken=` from the request line,
/// reply with a "you can close this" page, and hand `(state, loginToken)` back over `tx`.
async fn loopback_capture(listener: TcpListener, tx: oneshot::Sender<(String, String)>) {
    let Ok(Ok((mut stream, _))) = tokio::time::timeout(SSO_TIMEOUT, listener.accept()).await else {
        return; // timed out or accept failed — login_sso_complete's own timeout then fires
    };
    let mut buf = [0u8; 4096];
    let n = stream.read(&mut buf).await.unwrap_or(0);
    let request = String::from_utf8_lossy(&buf[..n]);
    // Request line: "GET /callback?state=X&loginToken=Y HTTP/1.1"
    let target = request
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("");
    let (state, token) = parse_callback(target);
    let page = "<!doctype html><meta charset=utf-8><title>Signed in</title>\
        <body style=\"font-family:system-ui;padding:3rem;text-align:center\">\
        <h2>Signed in</h2><p>You can close this window and return to the app.</p>";
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        page.len(),
        page
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
    if let Some(token) = token {
        let _ = tx.send((state, token));
    }
}

/// Parse `state` + `loginToken` from a `/callback?...` request target (robust URL query decoding).
fn parse_callback(target: &str) -> (String, Option<String>) {
    let mut state = String::new();
    let mut token = None;
    if let Ok(url) = Url::parse(&format!("http://localhost{target}")) {
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "state" => state = value.into_owned(),
                "loginToken" => token = Some(value.into_owned()),
                _ => {}
            }
        }
    }
    (state, token)
}

/// The homeserver's SSO redirect URL: `/login/sso/redirect` (the server shows its own IdP picker),
/// or `/login/sso/redirect/{idpId}` when a per-provider button targets one IdP directly. The idp id
/// rides as a path segment (percent-encoded by `Url`), the callback as `redirectUrl`.
fn sso_redirect_url(
    server: &str,
    idp_id: Option<&str>,
    callback: &str,
) -> Result<String, AppError> {
    let mut authorize = Url::parse(&format!(
        "{}/_matrix/client/v3/login/sso/redirect",
        server.trim_end_matches('/')
    ))
    .map_err(|_| AppError::of("InvalidInput", "Invalid homeserver URL"))?;
    if let Some(idp) = idp_id.filter(|s| !s.is_empty()) {
        authorize
            .path_segments_mut()
            .map_err(|_| AppError::of("InvalidInput", "Invalid homeserver URL"))?
            .push(idp);
    }
    authorize
        .query_pairs_mut()
        .append_pair("redirectUrl", callback);
    Ok(authorize.to_string())
}

/// Begin SSO (loginSsoStart): start the loopback listener, build the homeserver SSO URL pointing at
/// it, open it in the system browser, and return the URL + CSRF nonce.
#[tauri::command]
pub async fn login_sso_start(
    state: State<'_, AppState>,
    server: String,
    idp_id: Option<String>,
) -> Result<SsoFlowDto, AppError> {
    require_valid_server(&server)?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| AppError::of("ServerError", "Could not start the SSO callback listener"))?;
    let port = listener
        .local_addr()
        .map_err(|_| AppError::of("ServerError", "No local address for the SSO listener"))?
        .port();
    let sso_state = random_state();
    // The homeserver appends `?loginToken=...` to redirectUrl; we pre-seed `state` for the CSRF echo.
    let callback = format!("http://127.0.0.1:{port}/callback?state={sso_state}");
    let authorize_url = sso_redirect_url(&server, idp_id.as_deref(), &callback)?;
    let (tx, rx) = oneshot::channel();
    tokio::spawn(loopback_capture(listener, tx));
    state
        .set_pending_sso(PendingSso {
            state: sso_state.clone(),
            server,
            rx,
        })
        .await;
    // Best-effort: open the system browser (so IdP WebAuthn/passkeys work). If it fails, the
    // frontend still has authorize_url to open some other way.
    let _ = open::that(&authorize_url);
    Ok(SsoFlowDto {
        authorize_url,
        state: sso_state,
    })
}

/// Complete SSO (loginSsoComplete): await the loopback's `loginToken` (or take the caller's `code`,
/// for web parity), verify the CSRF state, exchange the token, and establish the persistent session.
#[tauri::command]
pub async fn login_sso_complete(
    state: State<'_, AppState>,
    app: AppHandle,
    sso_state: String,
    code: String,
) -> Result<SessionDto, AppError> {
    let pending = state
        .take_pending_sso()
        .await
        .ok_or_else(|| AppError::of("InvalidInput", "No SSO sign-in is in progress"))?;
    if pending.state != sso_state {
        return Err(AppError::of(
            "NotAuthenticated",
            "SSO sign-in could not be verified",
        ));
    }
    // Resolve the data dir BEFORE invalidate_restore consumes the pending store: if it fails, we must
    // return WITHOUT having removed the pending store from state (else it's neither tracked nor
    // purged — audit-6 P3). Reused below for build_client.
    let data_dir = app_data_dir(&app)?;
    // Invalidate any in-flight stay-signed-in restore / progressive password login NOW, BEFORE we
    // persist the SSO session — else a superseded restore could still see the old generation, fail,
    // and clear_session() away the session we're about to save (audit-5 P2). Matches login_password's
    // early invalidate. It also hands back any store a superseded PASSWORD login opened but never
    // committed. Purge it UNCONDITIONALLY and NOW — this SSO sign-in opens its own store (its own
    // device/session) regardless, so there's nothing to reuse, and doing it before the token exchange
    // means a failed exchange can't skip the cleanup and orphan the store (audit-6 P2).
    if let Some((prev_server, prev_user)) = state.invalidate_restore().await {
        crate::crypto::purge_account(&data_dir, &prev_server, &prev_user);
    }
    // Capture the generation right after our invalidate — a logout / newer login during the (possibly
    // long) token exchange or the background install then bumps it past this value, so commit_restore
    // refuses to install (no resurrection / overwrite of a newer session — audit-6 P1).
    let generation = state.restore_generation();
    // The loginToken: from the caller (web-parity path) or the loopback capture (native path).
    let token = if !code.is_empty() {
        code
    } else {
        let (cb_state, token) = tokio::time::timeout(SSO_TIMEOUT, pending.rx)
            .await
            .map_err(|_| AppError::of("NetworkError", "SSO sign-in timed out"))?
            .map_err(|_| AppError::of("NotAuthenticated", "SSO sign-in was cancelled"))?;
        if cb_state != pending.state {
            return Err(AppError::of(
                "NotAuthenticated",
                "SSO sign-in could not be verified",
            ));
        }
        token
    };
    let server = pending.server;
    // Discover the user with a throwaway (memory-store) token exchange — the loginToken is
    // single-use, so we then restore that SAME session into the persistent (server, username) store.
    let probe = Client::builder().homeserver_url(&server).build().await?;
    let mut login = probe
        .matrix_auth()
        .login_token(&token)
        .initial_device_display_name("AstroNote (desktop)");
    // Request the per-server SSO device hint (the username is unknown until AFTER the exchange, so
    // this can't use the per-account remembered id like the password path). A repeat SSO login then
    // REUSES its device, keeping the persistent crypto store valid — invisible E2EE, no recovery
    // re-prompt. If a different user signs in, they just mint a fresh device under the hinted id
    // (ids are namespaced per user); the mismatch check below handles their store.
    if let Some(ref device_id) = crate::crypto::sso_device_hint(&data_dir, &server) {
        login = login.device_id(device_id);
    }
    login.await.map_err(login_error)?;
    let username = probe
        .user_id()
        .map(|u| u.localpart().to_string())
        .ok_or_else(|| AppError::of("NotAuthenticated", "SSO login returned no user"))?;
    let session = probe
        .matrix_auth()
        .session()
        .ok_or_else(|| AppError::of("NotAuthenticated", "SSO login produced no session"))?;
    // Device continuity, as the claim's pre_store — INSIDE the lifecycle critical section, never
    // before it: if this SSO completion was superseded during the token exchange, running this
    // eagerly could purge the NEWER login's store for the same account (audit-7 P1). Once the claim
    // succeeds we are the live login: if the account's store belongs to a DIFFERENT device (the hint
    // missed — first SSO login here, or another user), purge it so the install creates a fresh store
    // for THIS device (restoring into the old device's store would fail; E2EE then restores via the
    // recovery flow once). When the hint hit, the store carries straight over — the invisible path.
    // Then remember the device for both lookup paths. The prev-read lives in the closure too, so it
    // can't go stale between a read out here and the claimed write.
    let pre_store = {
        let (data_dir, server, username) = (data_dir.clone(), server.clone(), username.clone());
        let device_id = probe.device_id().map(|d| d.to_string());
        move || {
            if let Some(device_id) = device_id {
                let prev = crate::crypto::remembered_device_id(&data_dir, &server, &username);
                if prev.is_some() && prev.as_deref() != Some(device_id.as_str()) {
                    crate::crypto::purge_account(&data_dir, &server, &username);
                }
                crate::crypto::remember_device_id(&data_dir, &server, &username, &device_id);
                crate::crypto::remember_sso_device_hint(&data_dir, &server, &device_id);
            }
        }
    };
    // Identity for the shell from the probe (no sync needed). Then open the persistent store + first
    // sync + E2EE bootstrap + install OFF the critical path via the SHARED, generation-guarded install
    // path — so SSO gets the same protections as password login: commit_restore refuses to install
    // over a supersede, the store is tracked in pending_store (a logout during the pre-install window
    // can purge it), and its task lives in restore_task so a supersede aborts+awaits it (audit-6 P1).
    // Bootstrap password is "" — a fresh SSO account's cross-signing needs SSO-UIA (a follow-up).
    let session_dto = SessionDto::from_client(&probe, &server, "sso").await;
    crate::commands::auth::spawn_session_install(
        &state,
        &app,
        data_dir,
        server,
        username,
        session,
        String::new(),
        "sso",
        generation,
        pre_store,
    )
    .await?;
    Ok(session_dto)
}

#[cfg(test)]
mod tests {
    use super::sso_redirect_url;

    #[test]
    fn redirect_url_without_idp_uses_the_servers_picker() {
        assert_eq!(
            sso_redirect_url("https://hs.agency.gov/", None, "http://127.0.0.1:1/callback").unwrap(),
            "https://hs.agency.gov/_matrix/client/v3/login/sso/redirect?redirectUrl=http%3A%2F%2F127.0.0.1%3A1%2Fcallback"
        );
    }

    #[test]
    fn redirect_url_with_idp_targets_that_provider_encoded() {
        let url =
            sso_redirect_url("https://hs.agency.gov", Some("oidc-keycloak/x"), "http://c").unwrap();
        assert_eq!(
            url,
            "https://hs.agency.gov/_matrix/client/v3/login/sso/redirect/oidc-keycloak%2Fx?redirectUrl=http%3A%2F%2Fc"
        );
        // An empty idp id falls back to the picker URL, never a trailing empty segment.
        let bare = sso_redirect_url("https://hs.agency.gov", Some(""), "http://c").unwrap();
        assert!(bare.ends_with("/login/sso/redirect?redirectUrl=http%3A%2F%2Fc"));
    }
}
