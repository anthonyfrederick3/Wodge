//! Spaces + invites: the space rail (joined m.space rooms), pending invites, and space-child
//! membership (add/remove a room to/from a space).

use super::{qualify_invites, require_room, validated_name};
use crate::dto::{
    hierarchy_to_space_rooms, invite_to_dto, space_to_dto, space_to_tree_dto, RoomInviteDto,
    SpaceDto, SpaceRoomDto, SpaceTreeDto,
};
use crate::error::{opaque, AppError};
use crate::state::AppState;
use futures_util::future::join_all;
use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
use matrix_sdk::ruma::RoomId;
use matrix_sdk::Client;
use tauri::State;

/// Resolve a joined SPACE by id, or `NotFound` — the space-scoped ops must not run against a
/// regular room (mirrors the web `requireSpace`).
fn require_space(client: &Client, space_id: &str) -> Result<matrix_sdk::Room, AppError> {
    let space = require_room(client, space_id)?;
    if space.is_space() {
        Ok(space)
    } else {
        Err(AppError::of("NotFound", "Space not found"))
    }
}

/// The joined spaces (m.space rooms) for the space rail. Complement of list_rooms, which
/// excludes them. childCount + canManage are real (active m.space.child count + the power
/// threshold), so no stubbed fields here.
#[tauri::command]
pub async fn list_spaces(state: State<'_, AppState>) -> Result<Vec<SpaceDto>, AppError> {
    let client = state.require_client().await?;
    let spaces = join_all(
        client
            .joined_rooms()
            .into_iter()
            .filter(|room| room.is_space())
            .map(|room| async move { space_to_dto(&room).await }),
    )
    .await;
    Ok(spaces)
}
/// Pending invites (rooms in Invited state). Accept = joinRoom, decline = leaveRoom
/// (parity with the web — invited rooms live in the same store, keyed by membership).
#[tauri::command]
pub async fn list_invites(state: State<'_, AppState>) -> Result<Vec<RoomInviteDto>, AppError> {
    let client = state.require_client().await?;
    let invites = join_all(
        client
            .invited_rooms()
            .into_iter()
            .map(|room| async move { invite_to_dto(&room).await }),
    )
    .await;
    Ok(invites)
}

/// Add a room to a space as an `m.space.child` (state key = the child room id). `via` routes
/// joins to the child (its own server is the natural hint). `suggested` flags it for the
/// suggested-rooms surface. Power-gated server-side.
#[tauri::command]
pub async fn add_room_to_space(
    state: State<'_, AppState>,
    space_id: String,
    room_id: String,
    suggested: bool,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let space = require_space(&client, &space_id)?;
    let child = RoomId::parse(&room_id)?;
    // The child's own server is the join hint; fall back to ours if the id carries none.
    let via = child
        .server_name()
        .map(|s| s.to_owned())
        .or_else(|| client.user_id().map(|u| u.server_name().to_owned()))
        .map(|s| vec![s])
        .unwrap_or_default();
    let mut content = SpaceChildEventContent::new(via);
    content.suggested = suggested;
    space
        .send_state_event_for_key(&child, content)
        .await
        .map_err(|e| opaque("ServerError", "add room to space", e))?;
    Ok(())
}

/// Remove a room from a space: tombstone its `m.space.child` with empty content (no `via` →
/// inactive), keyed by the child room id.
#[tauri::command]
pub async fn remove_room_from_space(
    state: State<'_, AppState>,
    space_id: String,
    room_id: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let space = require_space(&client, &space_id)?;
    let child = RoomId::parse(&room_id)?;
    // Empty `via` = the child is no longer an active member of the space.
    space
        .send_state_event_for_key(&child, SpaceChildEventContent::new(vec![]))
        .await
        .map_err(|e| opaque("ServerError", "remove room from space", e))?;
    Ok(())
}

/// A space + its immediate children (getSpaceTree) — the space DTO plus one ref per active
/// `m.space.child`. Deeper levels page via further get_space_tree calls on sub-space ids.
#[tauri::command]
pub async fn get_space_tree(
    state: State<'_, AppState>,
    space_id: String,
) -> Result<SpaceTreeDto, AppError> {
    let client = state.require_client().await?;
    let space = require_space(&client, &space_id)?;
    Ok(space_to_tree_dto(&space, &client).await)
}

/// A space's direct child rooms with discover/join metadata (getSpaceRooms), via the homeserver
/// room-hierarchy API (maxDepth 1 = the space + direct children only). Pages through next_batch so
/// a space with >50 children isn't truncated; the space's own children_state (with the suggested
/// flags) rides along on page 1.
#[tauri::command]
pub async fn get_space_rooms(
    state: State<'_, AppState>,
    space_id: String,
) -> Result<Vec<SpaceRoomDto>, AppError> {
    use matrix_sdk::ruma::api::client::space::get_hierarchy;
    use matrix_sdk::ruma::UInt;
    let client = state.require_client().await?;
    let space = require_space(&client, &space_id)?;
    let sid = space.room_id().to_owned();
    let mut all = Vec::new();
    let mut from: Option<String> = None;
    loop {
        let mut req = get_hierarchy::v1::Request::new(sid.clone());
        req.max_depth = UInt::new(1);
        req.limit = UInt::new(50);
        req.from = from.clone();
        // `?` routes through From<HttpError> so a 403/404 from the hierarchy read is preserved as
        // Forbidden/NotFound (parity with the web getSpaceRooms), not flattened to ServerError.
        let resp = client.send(req).await?;
        all.extend(resp.rooms);
        match resp.next_batch {
            Some(next) => from = Some(next),
            None => break,
        }
    }
    Ok(hierarchy_to_space_rooms(all, &sid, &client))
}

/// Create a space (an m.space room, via creation_content.type). Mirrors create_room's
/// visibility/invite handling. The web also mints a default landing channel — deferred here (a
/// space is usable without it, and createRoom + addRoomToSpace already cover adding one).
#[tauri::command]
pub async fn create_space(
    state: State<'_, AppState>,
    name: String,
    visibility: String,
    invite: Vec<String>,
) -> Result<SpaceDto, AppError> {
    use matrix_sdk::ruma::api::client::room::create_room::v3::{CreationContent, Request};
    use matrix_sdk::ruma::api::client::room::{create_room::v3::RoomPreset, Visibility};
    use matrix_sdk::ruma::room::RoomType;
    use matrix_sdk::ruma::serde::Raw;
    let name = validated_name(&name)?; // reject a blank name before any SDK call (contract)
    let client = state.require_client().await?;
    let mut request = Request::new();
    request.name = Some(name.clone());
    let public = visibility == "public";
    request.visibility = if public {
        Visibility::Public
    } else {
        Visibility::Private
    };
    request.preset = Some(if public {
        RoomPreset::PublicChat
    } else {
        RoomPreset::PrivateChat
    });
    // Qualify bare localparts so invitees are actually invited (mirrors the web).
    request.invite = qualify_invites(&invite, &client);
    // Mark it a SPACE via creation_content.type (what makes list_spaces/get_space_tree treat it
    // as a space rather than a chat room).
    let mut creation = CreationContent::new();
    creation.room_type = Some(RoomType::Space);
    request.creation_content =
        Some(Raw::new(&creation).map_err(|e| opaque("ServerError", "space creation content", e))?);
    let space = client.create_room(request).await?;

    // Give the space a default "general" channel (parity with the web: a place to chat from
    // the start), linked as a SUGGESTED m.space.child. Best-effort — a space without its landing
    // channel is still usable, so a failure here doesn't fail the whole creation.
    if let Err(e) = mint_landing_channel(&client, &space, LANDING_CHANNEL_NAME, public).await {
        eprintln!("[chat] create_space: landing channel skipped: {e}");
    }

    // Not synced yet → space_to_dto reads a stale/empty name AND can't read power levels (the
    // "Local cache" race), so override both from what we authoritatively know: the input name, and
    // that the creator is always an admin of the space they just made.
    let mut dto = space_to_dto(&space).await;
    dto.name = name;
    dto.can_manage = true;
    Ok(dto)
}

/// The name of every new space's landing channel. Mirrors `LANDING_CHANNEL_NAME` in the TS
/// contracts (`packages/contracts/src/dtos/spaces.ts`).
const LANDING_CHANNEL_NAME: &str = "general";

/// Mint a space's default landing channel: a room named after the space, restricted to the space's
/// members for a private space (so accepting the single space invite grants access), linked as a
/// suggested `m.space.child`. The child link goes through the freshly-created space's Room handle —
/// `send_state_event_for_key` only needs the room joined (not synced), so it doesn't hit the
/// power-levels cache race. Mirrors the web `createSpace`.
async fn mint_landing_channel(
    client: &matrix_sdk::Client,
    space: &matrix_sdk::Room,
    name: &str,
    public: bool,
) -> Result<(), matrix_sdk::Error> {
    use matrix_sdk::ruma::api::client::room::create_room::v3::{Request, RoomPreset};
    use matrix_sdk::ruma::api::client::room::Visibility;
    use matrix_sdk::ruma::events::room::join_rules::{
        AllowRule, JoinRule, Restricted, RoomJoinRulesEventContent,
    };

    let mut req = Request::new();
    req.name = Some(name.to_string());
    req.visibility = if public {
        Visibility::Public
    } else {
        Visibility::Private
    };
    req.preset = Some(if public {
        RoomPreset::PublicChat
    } else {
        RoomPreset::PrivateChat
    });
    let child = client.create_room(req).await?;

    // Private space → restrict the child to parent-space members (join_rules has an empty state
    // key, so `send_state_event`).
    if !public {
        let allow = vec![AllowRule::room_membership(space.room_id().to_owned())];
        let content = RoomJoinRulesEventContent::new(JoinRule::Restricted(Restricted::new(allow)));
        child.send_state_event(content).await?;
    }

    // Route joins to the child via its own server (fall back to ours).
    let via = child
        .room_id()
        .server_name()
        .map(|s| s.to_owned())
        .or_else(|| client.user_id().map(|u| u.server_name().to_owned()))
        .map(|s| vec![s])
        .unwrap_or_default();
    let mut sc = SpaceChildEventContent::new(via);
    sc.suggested = true;
    space.send_state_event_for_key(child.room_id(), sc).await?;
    Ok(())
}
