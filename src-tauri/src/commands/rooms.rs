//! Room lifecycle + listing: list joined rooms, room detail, create/join/leave/invite, and the
//! server-admin probe.

use super::{qualify_invites, require_room, validated_name};
use crate::dto::{room_to_detail_dto, room_to_dto, EncryptionDto, RoomDetailDto, RoomDto};
use crate::error::{opaque, AppError};
use crate::state::AppState;
use futures_util::future::join_all;
use matrix_sdk::ruma::api::client::room::create_room::v3::{
    Request as CreateRoomRequest, RoomPreset,
};
use matrix_sdk::ruma::api::client::room::Visibility;
use matrix_sdk::ruma::events::room::encryption::RoomEncryptionEventContent;
use matrix_sdk::ruma::events::InitialStateEvent;
use matrix_sdk::ruma::{EventEncryptionAlgorithm, RoomOrAliasId, UserId};
use tauri::State;

#[tauri::command]
pub async fn list_rooms(state: State<'_, AppState>) -> Result<Vec<RoomDto>, AppError> {
    let client = state.require_client().await?;
    // Spaces live in the rail, not the Rooms list — an m.space room has isDm:false, so without
    // this filter it would leak into listRooms (and open as a RoomView). Mirrors the web filter;
    // the RoomFilter (isDm/hasUnread/search) is applied TS-side.
    // Map rooms → DTOs CONCURRENTLY (room_to_dto does several store reads each) rather than
    // N sequential awaits (N8).
    let mut rooms = join_all(
        client
            .joined_rooms()
            .into_iter()
            .filter(|room| !room.is_space())
            .map(|room| async move { room_to_dto(&room).await }),
    )
    .await;
    // Most-recently-active first — parity with WebDataLayer.listRooms (which sorts the same way), so
    // the rooms the user actually uses lead the list instead of arriving in arbitrary store order.
    // The TS RoomFilter (isDm / hasUnread / search) still applies on top.
    rooms.sort_by_key(|r| std::cmp::Reverse(r.last_activity_ts));
    Ok(rooms)
}
/// A room's detail view (`RoomDetailDTO`): the base room fields + settings (join rule,
/// history visibility, canonical alias). `spaceIds` is stubbed [] like the web.
#[tauri::command]
pub async fn get_room(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<RoomDetailDto, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    Ok(room_to_detail_dto(&room).await)
}
#[tauri::command]
pub async fn join_room(
    state: State<'_, AppState>,
    id_or_alias: String,
) -> Result<RoomDto, AppError> {
    let client = state.require_client().await?;
    let target = RoomOrAliasId::parse(&id_or_alias)?;
    // A bare room id carries no routing, so joining it needs a via-server hint or the
    // server answers "no servers provided"; the id's own domain is the canonical hint.
    // (Aliases resolve server-side; passing the domain there is harmless.)
    let via = target
        .server_name()
        .map(|s| vec![s.to_owned()])
        .unwrap_or_default();
    let room = client.join_room_by_id_or_alias(&target, &via).await?;
    Ok(room_to_dto(&room).await)
}
#[tauri::command]
pub async fn leave_room(state: State<'_, AppState>, room_id: String) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    // Dropped BEFORE the request: whatever it returns, the user has asked to
    // leave, and comments are room content they are on their way out of.
    state.forget_comments(room.room_id()).await;
    room.leave().await?;
    Ok(())
}
#[tauri::command]
pub async fn invite_user(
    state: State<'_, AppState>,
    room_id: String,
    user_id: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let uid = UserId::parse(&user_id)?;
    require_room(&client, &room_id)?
        .invite_user_by_id(&uid)
        .await?;
    Ok(())
}
#[tauri::command]
pub async fn create_room(
    state: State<'_, AppState>,
    name: String,
    visibility: String,
    invite: Vec<String>,
    encrypted: bool,
) -> Result<RoomDto, AppError> {
    let name = validated_name(&name)?; // reject a blank name before any SDK call (contract)
    let client = state.require_client().await?;
    let mut request = CreateRoomRequest::new();
    request.name = Some(name.clone());
    let public = visibility == "public";
    request.visibility = if public {
        Visibility::Public
    } else {
        Visibility::Private
    };
    // Preset drives the join rule + directory listing: PublicChat = open join, listed;
    // PrivateChat = invite-only. Matches the web layer's visibility mapping.
    request.preset = Some(if public {
        RoomPreset::PublicChat
    } else {
        RoomPreset::PrivateChat
    });
    // Qualify bare localparts ("bob" → "@bob:<our-domain>") so they're actually invited.
    request.invite = qualify_invites(&invite, &client);
    if encrypted {
        // Turn on E2EE at creation via an m.room.encryption initial state event.
        let enc = RoomEncryptionEventContent::new(EventEncryptionAlgorithm::MegolmV1AesSha2);
        request.initial_state = vec![InitialStateEvent::with_empty_state_key(enc).to_raw_any()];
    }
    let room = client.create_room(request).await?;
    // The just-created room hasn't synced its state yet, so room_to_dto reads STALE
    // values for the fields we just set (notably encryption → a security-relevant lie).
    // Override them from the authoritative inputs; the rest settles via the sync loop.
    let mut dto = room_to_dto(&room).await;
    dto.name = name;
    if encrypted {
        dto.encryption = EncryptionDto::E2ee {
            algorithm: "m.megolm.v1.aes-sha2".to_string(),
        };
    }
    Ok(dto)
}

/// Update room settings — name, topic, and/or visibility (join rule). Only the provided fields
/// change (mirrors the web RoomSettingsPatch). Each edit is power-gated server-side. Directory
/// listing + alias minting (the web's best-effort extras on going public) are not mirrored — the
/// join-rule change is the meaningful, surfaced part.
#[tauri::command]
pub async fn update_room(
    state: State<'_, AppState>,
    room_id: String,
    name: Option<String>,
    topic: Option<String>,
    visibility: Option<String>,
) -> Result<(), AppError> {
    use matrix_sdk::ruma::events::room::join_rules::{JoinRule, RoomJoinRulesEventContent};
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    if let Some(name) = name {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(AppError::of("InvalidInput", "Room name is required"));
        }
        room.set_name(trimmed.to_string())
            .await
            .map_err(|e| opaque("ServerError", "set room name", e))?;
    }
    if let Some(topic) = topic {
        room.set_room_topic(&topic)
            .await
            .map_err(|e| opaque("ServerError", "set room topic", e))?;
    }
    if let Some(visibility) = visibility {
        let join_rule = if visibility == "public" {
            JoinRule::Public
        } else {
            JoinRule::Invite
        };
        room.send_state_event(RoomJoinRulesEventContent::new(join_rule))
            .await
            .map_err(|e| opaque("ServerError", "set join rule", e))?;
    }
    Ok(())
}

/// Start (or reuse) a direct message with a user (createDm). Qualifies a bare localpart with our
/// home domain, then REUSES an existing still-joined DM from `m.direct` rather than spawning a
/// duplicate (mirrors the web's primary reuse path); otherwise creates a TrustedPrivateChat DM,
/// records it in `m.direct` (best-effort), and returns it flagged isDm.
#[tauri::command]
pub async fn create_dm(state: State<'_, AppState>, user_id: String) -> Result<RoomDto, AppError> {
    use matrix_sdk::ruma::events::direct::DirectEventContent;
    use matrix_sdk::RoomState;
    let client = state.require_client().await?;
    let trimmed = user_id.trim();
    if trimmed.is_empty() {
        return Err(AppError::of("InvalidInput", "userId is required"));
    }
    let own = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    // Accept a bare localpart ("bob") — qualify with our home domain.
    let qualified = if trimmed.starts_with('@') {
        trimmed.to_string()
    } else {
        format!("@{trimmed}:{}", own.server_name())
    };
    let target = UserId::parse(&qualified)?;
    // Current m.direct map (user → their DM room ids).
    let direct = client
        .account()
        .account_data::<DirectEventContent>()
        .await
        .ok()
        .flatten()
        .and_then(|raw| raw.deserialize().ok());
    // Reuse a still-JOINED DM with this user — the store retains LEFT rooms, and reusing one we
    // can't post in would 404 on send. Require joined membership.
    if let Some(map) = &direct {
        if let Some((_, room_ids)) = map.iter().find(|(k, _)| k.as_str() == target.as_str()) {
            for rid in room_ids {
                if let Some(room) = client.get_room(rid) {
                    if room.state() == RoomState::Joined {
                        return Ok(room_to_dto(&room).await);
                    }
                }
            }
        }
    }
    // Reconcile: a joined DM with this user may exist that ISN'T in our m.direct — an auto-accepted
    // invite whose m.direct write failed, or a DM started from another client. Find it via the
    // room's own direct_targets, heal m.direct, and reuse rather than spawning a duplicate (mirrors
    // the web's joined-DM reconcile scan). Without this, a lost m.direct write duplicates DMs.
    for room in client.joined_rooms() {
        if room
            .direct_targets()
            .iter()
            .any(|d| d.as_str() == target.as_str())
        {
            let mut healed = direct.as_ref().map(|d| d.0.clone()).unwrap_or_default();
            healed
                .entry(target.clone().into())
                .or_default()
                .push(room.room_id().to_owned());
            let _ = client
                .account()
                .set_account_data(DirectEventContent(healed))
                .await;
            let mut dto = room_to_dto(&room).await;
            dto.is_dm = true;
            return Ok(dto);
        }
    }
    // None joined → create a fresh DM.
    let mut request = CreateRoomRequest::new();
    request.is_direct = true;
    request.invite = vec![target.clone()];
    request.preset = Some(RoomPreset::TrustedPrivateChat);
    let room = client.create_room(request).await?;
    // Record it in m.direct so it's recognised as a DM (drives isDm). Best-effort — the room
    // already exists, so a failed bookkeeping write must not fail the whole call.
    let mut updated = direct.map(|d| d.0).unwrap_or_default();
    updated
        .entry(target.into())
        .or_default()
        .push(room.room_id().to_owned());
    let _ = client
        .account()
        .set_account_data(DirectEventContent(updated))
        .await;
    // m.direct may not have echoed yet; we KNOW it's a DM, so flag it.
    let mut dto = room_to_dto(&room).await;
    dto.is_dm = true;
    Ok(dto)
}

/// Turn on E2EE for an existing room (one-way, irreversible). Refuses if already encrypted —
/// Matrix has no un-encrypt, so re-enabling is a no-op the UI shouldn't offer (InvalidInput,
/// parity with the web). Sends m.room.encryption via the SDK helper; power-gated server-side.
#[tauri::command]
pub async fn enable_room_encryption(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    if room.encryption_state().is_encrypted() {
        return Err(AppError::of(
            "InvalidInput",
            "This room is already encrypted",
        ));
    }
    room.enable_encryption()
        .await
        .map_err(|e| opaque("ServerError", "enable encryption", e))?;
    Ok(())
}

/// Set a room's avatar (setRoomAvatar): upload the image bytes + point m.room.avatar at the mxc,
/// in one SDK call. Power-gated server-side. `mime` is the Blob's content-type.
#[tauri::command]
pub async fn set_room_avatar(
    state: State<'_, AppState>,
    room_id: String,
    bytes: Vec<u8>,
    mime: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let content_type: mime::Mime = mime.parse().unwrap_or(mime::APPLICATION_OCTET_STREAM);
    room.upload_avatar(&content_type, bytes, None)
        .await
        .map_err(|e| opaque("ServerError", "set room avatar", e))?;
    Ok(())
}
