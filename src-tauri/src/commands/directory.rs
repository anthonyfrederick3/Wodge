//! Public-room directory search (searchPublicRooms / searchPublicSpaces) via the homeserver's
//! `/publicRooms` filtered endpoint. The web layer also merges locally-known-but-undirectoried
//! rooms + a broad client-side term fallback — deferred here; this is the server directory query.

use crate::dto::{public_room_to_dto, PublicRoomDto, PublicRoomsPageDto, UserSearchResultDto};
use crate::error::AppError;
use crate::state::AppState;
use matrix_sdk::ruma::room::RoomType;
use tauri::State;

/// Shared directory query. `spaces` picks the room-type filter: spaces ask for `m.space`, rooms
/// for non-space — filtered server-side, then re-applied client-side (some servers ignore
/// `room_types`) so a page can't fill with the wrong type.
async fn search_directory(
    state: State<'_, AppState>,
    query: String,
    cursor: Option<String>,
    limit: usize,
    spaces: bool,
) -> Result<PublicRoomsPageDto, AppError> {
    use matrix_sdk::ruma::api::client::directory::get_public_rooms_filtered::v3::Request;
    use matrix_sdk::ruma::directory::{Filter, RoomTypeFilter};
    use matrix_sdk::ruma::UInt;
    if limit == 0 {
        return Err(AppError::of("InvalidInput", "limit must be positive"));
    }
    let client = state.require_client().await?;
    let mut filter = Filter::new();
    let term = query.trim();
    if !term.is_empty() {
        filter.generic_search_term = Some(term.to_string());
    }
    filter.room_types = vec![if spaces {
        RoomTypeFilter::Space
    } else {
        RoomTypeFilter::Default
    }];
    let mut request = Request::new();
    request.filter = filter;
    request.limit = UInt::new(limit as u64);
    request.since = cursor;
    // `?` routes through From<HttpError> so a 403/404 is classified, not flattened to ServerError.
    let resp = client.public_rooms_filtered(request).await?;
    let items: Vec<PublicRoomDto> = resp
        .chunk
        .iter()
        .filter(|c| (c.room_type == Some(RoomType::Space)) == spaces)
        .map(public_room_to_dto)
        .collect();
    Ok(PublicRoomsPageDto {
        items,
        next_cursor: resp.next_batch,
    })
}

/// Public NON-space rooms by free-text term (spaces excluded — a space has no timeline to open).
#[tauri::command]
pub async fn search_public_rooms(
    state: State<'_, AppState>,
    query: String,
    cursor: Option<String>,
    limit: usize,
) -> Result<PublicRoomsPageDto, AppError> {
    search_directory(state, query, cursor, limit, false).await
}

/// Public spaces by free-text term — the counterpart to search_public_rooms.
#[tauri::command]
pub async fn search_public_spaces(
    state: State<'_, AppState>,
    query: String,
    cursor: Option<String>,
    limit: usize,
) -> Result<PublicRoomsPageDto, AppError> {
    search_directory(state, query, cursor, limit, true).await
}

/// People by display name or user id, from the homeserver's user directory — the suggestions
/// shown while typing into an invite or new-DM field. Never includes the signed-in user. The web
/// layer also merges locally-known people; deferred here, as for the room directory above.
#[tauri::command]
pub async fn search_users(
    state: State<'_, AppState>,
    term: String,
    limit: u64,
) -> Result<Vec<UserSearchResultDto>, AppError> {
    if limit == 0 {
        return Err(AppError::of("InvalidInput", "limit must be positive"));
    }
    let term = term.trim();
    if term.is_empty() {
        return Ok(Vec::new());
    }
    let client = state.require_client().await?;
    let me = client.user_id().map(|id| id.to_owned());
    let resp = client.search_users(term, limit).await?;
    Ok(resp
        .results
        .into_iter()
        .filter(|u| Some(&u.user_id) != me.as_ref())
        .map(|u| UserSearchResultDto {
            display_name: u
                .display_name
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| u.user_id.localpart().to_string()),
            avatar_mxc: u.avatar_url.map(|m| m.to_string()),
            user_id: u.user_id.to_string(),
        })
        .collect())
}
