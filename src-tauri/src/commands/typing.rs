//! Typing indicators: read a room's current typing set (cached by the sync bridge's typing
//! handler) and publish the current user's own typing notice.

use super::require_room;
use crate::dto::TypingDto;
use crate::error::AppError;
use crate::state::AppState;
use matrix_sdk::ruma::RoomId;
use tauri::State;

/// The typing notice timeout sent to the homeserver — 30s per the spec's re-send
/// guidance (the web layer passes the same 30_000ms to `sendTyping`). The
/// Composer re-sends while the user keeps typing.
const TYPING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The room's current typing state (getTyping). The SDK keeps no current typing
/// state of its own — the sync bridge's `m.typing` handler maintains the cache
/// this reads (REPLACE semantics, self included: the UI filters its own id).
#[tauri::command]
pub async fn get_typing(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<TypingDto, AppError> {
    let client = state.require_client().await?;
    let rid = RoomId::parse(&room_id)?;
    require_room(&client, &room_id)?; // NotFound for an unknown room, like the web requireRoom
    let (user_ids, updated_ts) = state.typing_for(&rid).await;
    Ok(TypingDto {
        room_id,
        user_ids,
        updated_ts,
    })
}

/// Publish (or withdraw) the current user's typing notice (setTyping). Sent as a
/// raw request rather than the SDK's `typing_notice` helper because that helper
/// hardcodes a 4s timeout; the contract specifies 30s (web parity).
#[tauri::command]
pub async fn set_typing(
    state: State<'_, AppState>,
    room_id: String,
    typing: bool,
) -> Result<(), AppError> {
    use matrix_sdk::ruma::api::client::typing::create_typing_event::v3::{
        Request, Typing, TypingInfo,
    };
    let client = state.require_client().await?;
    require_room(&client, &room_id)?; // NotFound for an unknown room
    let own = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?
        .to_owned();
    let rid = RoomId::parse(&room_id)?;
    let state_flag = if typing {
        Typing::Yes(TypingInfo::new(TYPING_TIMEOUT))
    } else {
        Typing::No
    };
    client
        .send(Request::new(own, rid.to_owned(), state_flag))
        .await
        .map_err(|e| crate::error::opaque("ServerError", "typing notice", e))?;
    Ok(())
}
