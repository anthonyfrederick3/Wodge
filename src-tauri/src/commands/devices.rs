//! Own-device management: list this account's sessions (with cross-signing verdicts) and sign
//! them out. Sign-out is a UIA-guarded op — a first request 401s with a UIA session, then we satisfy
//! it: a PASSWORD account echoes the password back; an SSO account (no password to echo) re-auths at
//! the IdP via Synapse's SSO fallback page in the system browser, then we retry with a fallback
//! acknowledgement. Parity with the web's `satisfyUia`, which opens the same page in a popup.

use crate::dto::OwnDeviceDto;
use crate::error::{opaque, AppError};
use crate::state::AppState;
use matrix_sdk::ruma::api::client::uiaa;
use matrix_sdk::ruma::OwnedDeviceId;
use matrix_sdk::Client;
use std::time::Duration;
use tauri::State;

/// The signed-in user's sessions (listOwnDevices): the REST device list merged with each device's
/// cross-signing verdict from the crypto stack. Sorted current-first, then most-recently-seen.
#[tauri::command]
pub async fn list_own_devices(state: State<'_, AppState>) -> Result<Vec<OwnDeviceDto>, AppError> {
    let client = state.require_client().await?;
    let own = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    let current = client.device_id().map(|d| d.to_owned());
    // `?` routes through From<HttpError> so a 401/5xx is classified.
    let devices = client.devices().await?;
    let encryption = client.encryption();
    let mut out = Vec::new();
    for d in devices.devices {
        // Cross-signing verdict — None when the device has no E2EE keys or crypto is unavailable.
        let verified = match encryption.get_device(own, &d.device_id).await {
            Ok(Some(device)) => Some(device.is_verified()),
            _ => None,
        };
        out.push(OwnDeviceDto {
            device_id: d.device_id.to_string(),
            display_name: d.display_name,
            is_current: current.as_deref() == Some(&d.device_id),
            verified,
            last_seen_ts: d.last_seen_ts.map(|ts| u64::from(ts.0)),
            last_seen_ip: d.last_seen_ip,
        });
    }
    out.sort_by(|a, b| {
        b.is_current
            .cmp(&a.is_current)
            .then_with(|| b.last_seen_ts.cmp(&a.last_seen_ts))
    });
    Ok(out)
}

use crate::crypto::{offers_stage, uia_sso_fallback_url};

/// Satisfy an SSO account's UIA challenge: open the SSO fallback page in the system browser, then
/// POLL the operation with a fallback acknowledgement until Synapse reports the SSO stage complete
/// (the user finished at the IdP) or we time out. Native has no popup-close signal like the web's
/// popup, so it polls the same UIA session rather than waiting on a window event.
async fn complete_sso_uia(
    client: &Client,
    devices: &[OwnedDeviceId],
    session: &str,
) -> Result<(), AppError> {
    let url = uia_sso_fallback_url(client.homeserver().as_str(), session);
    open::that(&url).map_err(|e| opaque("ServerError", "open the SSO re-auth page", e))?;
    // ~2 min (40 * 3s). Each retry either completes (stage satisfied) or 401s again (still pending).
    for _ in 0..40u32 {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let ack = uiaa::AuthData::FallbackAcknowledgement(uiaa::FallbackAcknowledgement::new(
            session.to_owned(),
        ));
        match client.delete_devices(devices, Some(ack)).await {
            Ok(_) => return Ok(()),
            Err(e) if e.as_uiaa_response().is_some() => continue, // user hasn't finished yet
            Err(e) => return Err(AppError::from(e)),
        }
    }
    Err(AppError::of(
        "Timeout",
        "SSO re-authentication wasn’t completed in time — try again.",
    ))
}

/// Delete devices, satisfying the UIA challenge the server 401s with. Attempt unauthenticated →
/// capture the UIA session → satisfy it. SSO accounts (challenge offers `m.login.sso`) re-auth via
/// the browser fallback; password accounts echo the password. A wrong password (a second UIA
/// rejection) surfaces as InvalidInput, not a raw 401.
async fn delete_with_uia(
    client: &Client,
    devices: &[OwnedDeviceId],
    password: String,
) -> Result<(), AppError> {
    if devices.is_empty() {
        return Ok(());
    }
    // First attempt — expect a 401 carrying the UIA session (or Ok inside the re-auth grace window).
    let info = match client.delete_devices(devices, None).await {
        Ok(_) => return Ok(()),
        Err(e) => match e.as_uiaa_response() {
            Some(info) => info.clone(),
            None => return Err(AppError::from(e)),
        },
    };
    let session = info
        .session
        .clone()
        .ok_or_else(|| AppError::of("ServerError", "Re-auth challenge had no session"))?;
    // Prefer SSO when the challenge offers it — an SSO account has no password to echo back (parity
    // with the web's satisfyUia). Password accounts fall through to the password stage.
    if offers_stage(&info, "m.login.sso") {
        return complete_sso_uia(client, devices, &session).await;
    }
    let own = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    if password.is_empty() {
        return Err(AppError::of(
            "InvalidInput",
            "Your password is required to sign out a device",
        ));
    }
    let mut pw = uiaa::Password::new(
        uiaa::UserIdentifier::Matrix(uiaa::MatrixUserIdentifier::new(own.localpart().to_owned())),
        password,
    );
    pw.session = Some(session);
    match client
        .delete_devices(devices, Some(uiaa::AuthData::Password(pw)))
        .await
    {
        Ok(_) => Ok(()),
        // A second UIA rejection means the password was wrong — a correctable input error.
        Err(e) if e.as_uiaa_response().is_some() => {
            Err(AppError::of("InvalidInput", "Incorrect password"))
        }
        Err(e) => Err(AppError::from(e)),
    }
}

/// Sign out a single device (signOutDevice) — UIA-guarded (password OR SSO fallback).
#[tauri::command]
pub async fn sign_out_device(
    state: State<'_, AppState>,
    device_id: String,
    password: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let id = OwnedDeviceId::from(device_id);
    // Deleting THIS session's device would invalidate our own access token outside logout's cleanup
    // (leaving the sync loop + stores orphaned). The contract reserves that for `sign out`; the
    // web/in-memory layers reject it, so native must too.
    if client.device_id() == Some(&id) {
        return Err(AppError::of(
            "InvalidInput",
            "Use sign out to end this session",
        ));
    }
    delete_with_uia(&client, &[id], password).await
}

/// Sign out every OTHER session (signOutOtherDevices) — all devices except the current one, one UIA
/// challenge (password or SSO) for the whole batch.
#[tauri::command]
pub async fn sign_out_other_devices(
    state: State<'_, AppState>,
    password: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let current = client.device_id().map(|d| d.to_owned());
    let devices = client
        .devices()
        .await?
        .devices
        .into_iter()
        .map(|d| d.device_id)
        .filter(|id| current.as_ref() != Some(id))
        .collect::<Vec<_>>();
    delete_with_uia(&client, &devices, password).await
}

#[cfg(test)]
mod tests {
    use super::uia_sso_fallback_url;

    #[test]
    fn fallback_url_strips_trailing_slash_and_encodes_the_session() {
        assert_eq!(
            uia_sso_fallback_url("https://hs.agency.gov/", "abc/1 2"),
            "https://hs.agency.gov/_matrix/client/v3/auth/m.login.sso/fallback/web?session=abc%2F1+2"
        );
    }
}
