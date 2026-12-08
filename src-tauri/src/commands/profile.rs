//! Own-account profile: display name + avatar.

use super::validated_name;
use crate::error::{opaque, AppError};
use crate::state::AppState;
use tauri::State;

/// Set the signed-in user's display name (global profile, not per-room). Trims + rejects a blank
/// name (contract: an empty display name is InvalidInput — parity with the web).
#[tauri::command]
pub async fn set_display_name(state: State<'_, AppState>, name: String) -> Result<(), AppError> {
    let name = validated_name(&name)?;
    let client = state.require_client().await?;
    client
        .account()
        .set_display_name(Some(&name))
        .await
        .map_err(|e| opaque("ServerError", "set display name", e))?;
    Ok(())
}

/// Set the signed-in user's profile avatar (setProfileAvatar): upload the image bytes + point the
/// account avatar_url at the resulting mxc, in one SDK call. `mime` is the Blob's content-type.
#[tauri::command]
pub async fn set_profile_avatar(
    state: State<'_, AppState>,
    bytes: Vec<u8>,
    mime: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let content_type: mime::Mime = mime.parse().unwrap_or(mime::APPLICATION_OCTET_STREAM);
    client
        .account()
        .upload_avatar(&content_type, bytes)
        .await
        .map_err(|e| opaque("ServerError", "set profile avatar", e))?;
    Ok(())
}

/// The user's GLOBAL account data event of `event_type`, or `None` when never
/// written. Fetched from the SERVER, not the sync cache: account data written
/// on another device must be visible on the next read here, not on the next
/// sync catch-up. The web layer makes the same choice for the same reason.
#[tauri::command]
pub async fn get_global_account_data(
    state: State<'_, AppState>,
    event_type: String,
    expected_user_id: Option<String>,
) -> Result<Option<serde_json::Value>, AppError> {
    let client = state.require_client().await?;
    // Verified against the ONE client this command reads with, mirroring the
    // set: a caller-side session check runs over a separate command, and a
    // sign-out-and-back-in landing between the two would hand one account's
    // caller another account's data.
    if let Some(expected) = expected_user_id {
        let actual = client.user_id().map(|u| u.to_string());
        if actual.as_deref() != Some(expected.as_str()) {
            return Err(AppError::of("Forbidden", "The signed-in account changed"));
        }
    }
    let raw = client
        .account()
        .fetch_account_data(event_type.as_str().into())
        .await
        .map_err(|e| opaque("ServerError", "read account data", e))?;
    match raw {
        None => Ok(None),
        Some(raw) => raw
            .deserialize_as::<serde_json::Value>()
            .map(Some)
            .map_err(|e| opaque("ServerError", "read account data", e)),
    }
}

/// Write the user's global account data event of `event_type`, replacing it
/// whole — Matrix account data has no merge, so partial updates are
/// read-modify-write at the caller.
#[tauri::command]
pub async fn set_global_account_data(
    state: State<'_, AppState>,
    event_type: String,
    content: serde_json::Value,
    expected_user_id: Option<String>,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    // Verified against the ONE client this command writes with: the caller's
    // own session check runs over a separate command, and a sign-out-and-back-
    // in landing between the two would let the write cross accounts.
    if let Some(expected) = expected_user_id {
        let actual = client.user_id().map(|u| u.to_string());
        if actual.as_deref() != Some(expected.as_str()) {
            return Err(AppError::of("Forbidden", "The signed-in account changed"));
        }
    }
    // `cast_unchecked` rather than `cast`: ruma's checked cast only accepts
    // types it can prove castable, and a custom event type's content is by
    // definition outside that proof. Any JSON object IS valid content for a
    // custom global account data event, which is the whole claim being cast.
    let raw = matrix_sdk::ruma::serde::Raw::new(&content)
        .map_err(|e| opaque("ServerError", "serialise account data", e))?
        .cast_unchecked();
    client
        .account()
        .set_account_data_raw(event_type.as_str().into(), raw)
        .await
        .map_err(|e| opaque("ServerError", "save account data", e))?;
    Ok(())
}
