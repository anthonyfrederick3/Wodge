//! Authenticated media: fetch avatars/images as raw in-memory bytes (never persisted at rest).

use crate::error::{opaque, AppError};
use crate::state::AppState;
use tauri::State;

/// Fetch authenticated media (avatars, images) and return the raw bytes to the webview as an
/// in-memory blob — the TS layer wraps them in a Blob + object URL. `use_cache=false` keeps the
/// bytes out of the on-disk media store (parity with the web's `cache: "no-store"`), so media is
/// never persisted at rest. Returns raw bytes (tauri::ipc::Response) rather than a JSON number
/// array, so images don't balloon across the bridge.
#[tauri::command]
pub async fn resolve_media(
    state: State<'_, AppState>,
    mxc: String,
) -> Result<tauri::ipc::Response, AppError> {
    use matrix_sdk::media::{MediaFormat, MediaRequestParameters};
    use matrix_sdk::ruma::events::room::MediaSource;
    use matrix_sdk::ruma::OwnedMxcUri;
    let client = state.require_client().await?;
    let request = MediaRequestParameters {
        source: MediaSource::Plain(OwnedMxcUri::from(mxc)),
        format: MediaFormat::File,
    };
    let bytes = client
        .media()
        .get_media_content(&request, false)
        .await
        .map_err(|e| opaque("ServerError", "resolve media", e))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Upload bytes as media and return the resulting `mxc://` uri.
///
/// The generic counterpart to `set_room_avatar` / `set_profile_avatar`, which
/// upload and then point a state event at the result in one call. Board
/// thumbnails need the uri itself, because what it gets attached to is a board
/// state event the TS layer writes.
#[tauri::command]
pub async fn upload_media(
    state: State<'_, AppState>,
    bytes: Vec<u8>,
    mime: String,
) -> Result<String, AppError> {
    let client = state.require_client().await?;
    // An unparseable content type must not fail the upload: the server stores
    // the bytes regardless, and octet-stream is what an omitted type means.
    let content_type: mime::Mime = mime.parse().unwrap_or(mime::APPLICATION_OCTET_STREAM);
    let response = client
        .media()
        .upload(&content_type, bytes, None)
        .await
        .map_err(|e| opaque("ServerError", "upload media", e))?;
    Ok(response.content_uri.to_string())
}
