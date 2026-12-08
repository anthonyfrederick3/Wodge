//! serde mirrors of the TS DTOs + `matrix-sdk` → DTO conversions. These serialize
//! `camelCase` so the frontend receives the exact contract shapes. Kept hand-written
//! rather than ts-rs-generated on purpose: the TS DTOs (shared-types/dtos/*) are the
//! source of truth (the web layer is primary), and ts-rs would invert that direction.
//! Drift is gated instead by `src/data/tauri/dto-parity.test.ts`, which parses both
//! sides and fails if a Rust field isn't a real TS field or a REQUIRED TS field is
//! missing. The in-crate key + tagged-union checks below are the complementary guard.
//!
//! Boilerplate note: `room_to_dto` fills the cheaply-available fields; `unread` /
//! `power_level` / `last_activity_ts` are defaulted and are per-method refinement.

use matrix_sdk::ruma::events::room::message::MessageType;
use matrix_sdk::{Client, Room};
use serde::{Deserialize, Serialize};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDto {
    pub user_id: String,
    pub display_name: String,
    /// Raw `mxc://` avatar for the signed-in user (native resolves it authenticated via
    /// resolveMedia). Required for the profile-avatar contract: after setProfileAvatar,
    /// currentSession must report the new avatar. Omitted when the user has none set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_mxc: Option<String>,
    pub server_url: String,
    pub device_id: String,
    pub auth_type: String,
}

impl SessionDto {
    /// `auth_type` is how THIS session was established (`"password"` / `"sso"`) — the caller knows
    /// (login path, or the persisted session's stored value); it can't be derived from the client.
    /// Drives auth-specific UI: an SSO session's devices dialog offers IdP re-auth, not a password.
    pub async fn from_client(client: &Client, server_url: &str, auth_type: &str) -> Self {
        let user_id = client.user_id().map(|u| u.to_string()).unwrap_or_default();
        let device_id = client
            .device_id()
            .map(|d| d.to_string())
            .unwrap_or_default();
        let display_name = client
            .account()
            .get_display_name()
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| user_id.clone());
        let avatar_mxc = client
            .account()
            .get_avatar_url()
            .await
            .ok()
            .flatten()
            .map(|u| u.to_string());
        SessionDto {
            user_id,
            display_name,
            avatar_mxc,
            server_url: server_url.to_string(),
            device_id,
            auth_type: auth_type.to_string(),
        }
    }
}

/// `SearchHitDTO`: one search result row, denormalized for direct rendering. `fuzzy` is omitted
/// (the native search is exact server `/search`; no typo-tolerant fallback yet).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHitDto {
    pub event_id: String,
    pub room_id: String,
    pub room_name: String,
    pub sender_id: String,
    pub sender_display_name: String,
    pub ts: u64,
    pub snippet: String,
    pub msg_type: String,
    pub has_attachment: bool,
    pub encrypted_no_keys: bool,
}

/// One page of search results (contract `Page<SearchHitDTO>`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPageDto {
    pub items: Vec<SearchHitDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Map one homeserver `/search` result → `SearchHitDto`, resolving the room name + sender display
/// name from the local store. Non-message results (state events) are dropped.
pub async fn search_result_to_hit(
    result: &matrix_sdk::ruma::api::client::search::search_events::v3::SearchResult,
    client: &Client,
) -> Option<SearchHitDto> {
    use matrix_sdk::ruma::events::room::message::MessageType;
    use matrix_sdk::ruma::events::{AnyMessageLikeEvent, AnyTimelineEvent, MessageLikeEvent};
    let AnyTimelineEvent::MessageLike(AnyMessageLikeEvent::RoomMessage(
        MessageLikeEvent::Original(e),
    )) = result.result.as_ref()?.deserialize().ok()?
    else {
        return None;
    };
    let room = client.get_room(&e.room_id);
    let room_name = match &room {
        Some(r) => r
            .display_name()
            .await
            .map(|n| n.to_string())
            .unwrap_or_else(|_| e.room_id.to_string()),
        None => e.room_id.to_string(),
    };
    let sender_display_name = match &room {
        Some(r) => r
            .get_member_no_sync(&e.sender)
            .await
            .ok()
            .flatten()
            .and_then(|m| m.display_name().map(str::to_owned))
            .unwrap_or_else(|| e.sender.to_string()),
        None => e.sender.to_string(),
    };
    let msgtype = &e.content.msgtype;
    let has_attachment = matches!(
        msgtype,
        MessageType::Image(_)
            | MessageType::File(_)
            | MessageType::Audio(_)
            | MessageType::Video(_)
    );
    Some(SearchHitDto {
        event_id: e.event_id.to_string(),
        room_id: e.room_id.to_string(),
        room_name,
        sender_id: e.sender.to_string(),
        sender_display_name,
        ts: u64::from(e.origin_server_ts.0),
        snippet: msgtype.body().to_string(),
        msg_type: msgtype.msgtype().to_string(),
        has_attachment,
        // The server only searches CLEARTEXT — E2EE hits don't come back here, so a returned hit
        // always has a readable body (client-side encrypted-room indexing is the web's extra).
        encrypted_no_keys: false,
    })
}

/// `SsoProviderDTO`: one identity provider offered by the homeserver's SSO login flow.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SsoProviderDto {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
}

/// `SsoFlowDTO`: what `loginSsoStart` returns — the homeserver SSO URL to open + the CSRF nonce.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SsoFlowDto {
    pub authorize_url: String,
    pub state: String,
}

/// `ServerInfoDTO`: the result of homeserver discovery — the resolved URL + which login flows the
/// server offers. `supportsSlidingSync` is false natively (the native layer uses standard sync).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfoDto {
    pub url: String,
    pub supports_password: bool,
    pub supports_sso: bool,
    pub supports_sliding_sync: bool,
    pub sso_identity_providers: Vec<SsoProviderDto>,
}

/// `EncryptionDTO`: `{ kind: "off" }` | `{ kind: "e2ee", algorithm }`.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum EncryptionDto {
    Off,
    #[serde(rename = "e2ee")]
    E2ee {
        algorithm: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingDto {
    pub room_id: String,
    /// User IDs currently typing — REPLACE semantics (Matrix m.typing).
    pub user_ids: Vec<String>,
    /// When this state was last observed (epoch ms); 0 = never observed.
    pub updated_ts: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadDto {
    pub total: u64,
    pub highlight: u64,
    pub notification: u64,
}

/// `EncryptionBootstrapDTO`: the recovery key minted by a fresh bootstrap, to show once
/// (`null` when the account was already set up).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptionBootstrapDto {
    pub recovery_key: Option<String>,
}

/// `AdminUserDTO`: one account as the Synapse Admin API reports it (M8 server-admin console).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminUserDto {
    pub user_id: String,
    pub display_name: Option<String>,
    pub is_server_admin: bool,
    pub deactivated: bool,
}

/// `AdminRoomDTO`: one room as the Synapse Admin API reports it — org-wide oversight, INCLUDING
/// rooms the admin isn't a member of. Distinct from `RoomDTO` (the member's own synced view).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminRoomDto {
    pub room_id: String,
    pub name: Option<String>,
    pub joined_members: u64,
    pub encrypted: bool,
    pub is_public: bool,
    pub is_space: bool,
    pub creator: Option<String>,
}

/// `OwnDeviceDTO`: one of the signed-in user's sessions. All fields are required-but-nullable in
/// the contract (`string | null`), so they serialize as `null` (never omitted) when absent.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnDeviceDto {
    pub device_id: String,
    pub display_name: Option<String>,
    pub is_current: bool,
    /// Cross-signing verdict: Some(true/false) from the crypto stack, None when unknown (the
    /// device has no E2EE keys or crypto is unavailable).
    pub verified: Option<bool>,
    pub last_seen_ts: Option<u64>,
    pub last_seen_ip: Option<String>,
}

/// `EncryptionStateDTO`: the account's E2EE readiness for the UI (shields, prompts).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptionStateDto {
    pub available: bool,
    pub cross_signing_ready: bool,
    pub key_backup_enabled: bool,
    pub needs_recovery: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomDto {
    pub id: String,
    pub name: String,
    pub topic: Option<String>,
    /// Raw `mxc://` room avatar (the UI resolves it authenticated via resolveMedia — IL-4). Was
    /// missing entirely, so native room-list/DM rows always fell back to initials while the web
    /// showed pictures. Omitted (not null) when unset — the UI's guard is `=== undefined`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_mxc: Option<String>,
    pub member_count: u64,
    pub unread: UnreadDto,
    pub is_dm: bool,
    pub is_space: bool,
    /// Room visibility / join rule — drives the sidebar lock glyph. Independent of encryption.
    pub join_rule: String,
    pub encryption: EncryptionDto,
    pub power_level: i64,
    pub last_activity_ts: u64,
}

pub async fn room_to_dto(room: &Room) -> RoomDto {
    let name = room
        .display_name()
        .await
        .map(|n| n.to_string())
        .unwrap_or_else(|_| room.room_id().to_string());
    let encryption = if room.encryption_state().is_encrypted() {
        EncryptionDto::E2ee {
            algorithm: "m.megolm.v1.aes-sha2".to_string(),
        }
    } else {
        EncryptionDto::Off
    };
    // The current user's power level in the room (drives can-do-X gating in the UI).
    // Best-effort: a fetch hiccup falls back to 0 (default member) rather than failing the list.
    let power_level = match room.power_levels().await {
        Ok(pls) => user_power_level_i64(pls.for_user(room.own_user_id())),
        Err(_) => 0,
    };
    RoomDto {
        id: room.room_id().to_string(),
        name,
        topic: room.topic(),
        avatar_mxc: room.avatar_url().map(|u| u.to_string()),
        member_count: room.joined_members_count(),
        // Unread counts. These read `read_receipts.num_*`, populated once the event cache is
        // subscribed (login_password does this) — so they're real now, not stubbed.
        unread: UnreadDto {
            total: room.num_unread_messages(),
            highlight: room.num_unread_mentions(),
            notification: room.num_unread_notifications(),
        },
        is_dm: room.is_direct().await.unwrap_or(false),
        is_space: room.is_space(),
        join_rule: join_rule_str(room.join_rule()),
        encryption,
        power_level,
        // Timestamp of the room's latest event — real now that the event cache is subscribed
        // (spike-verified 2026-07-05: `latest_event_timestamp()` went None → Some once the cache
        // was subscribed + synced). Drives the room-list activity "5m ago" recency + sort.
        // NB: RoomDto has NO lastMessage field on purpose — a message-body preview in the list is
        // a CUI content-minimization tradeoff parked for a stakeholder call (docs/ROADMAP.md →
        // "Potential UX"), not an unfinished slice.
        last_activity_ts: room
            .latest_event_timestamp()
            .map(|ts| u64::from(ts.get()))
            .unwrap_or(0),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceDto {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_mxc: Option<String>,
    pub child_count: u64,
    pub can_manage: bool,
}

/// Count of the space's ACTIVE `m.space.child` entries. A removed child is a tombstone
/// (empty `via`), so it's excluded — mirrors the web `activeChildEvents`.
async fn active_space_children(room: &Room) -> u64 {
    use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
    let events = match room
        .get_state_events_static::<SpaceChildEventContent>()
        .await
    {
        Ok(e) => e,
        Err(_) => return 0,
    };
    // A joined space's child events are Sync originals; a removed child is a tombstone
    // with an empty `via`, so it's excluded (mirrors the web `activeChildEvents`).
    events
        .iter()
        .filter_map(|raw| raw.deserialize().ok())
        .filter(|ev| {
            ev.as_sync()
                .and_then(|s| s.as_original())
                .is_some_and(|o| !o.content.via.is_empty())
        })
        .count() as u64
}

pub async fn space_to_dto(room: &Room) -> SpaceDto {
    use matrix_sdk::ruma::events::StateEventType;
    let name = room
        .display_name()
        .await
        .map(|n| n.to_string())
        .unwrap_or_else(|_| room.room_id().to_string());
    // canManage: the user meets the power threshold to send m.space.child (the exact
    // Matrix rule via ruma, mirroring the web `canManageSpace`). A fetch hiccup → false.
    let can_manage = match room.power_levels().await {
        Ok(pl) => pl.user_can_send_state(room.own_user_id(), StateEventType::SpaceChild),
        Err(_) => false,
    };
    SpaceDto {
        id: room.room_id().to_string(),
        name,
        topic: room.topic(),
        avatar_mxc: room.avatar_url().map(|u| u.to_string()),
        child_count: active_space_children(room).await,
        can_manage,
    }
}

/// A reference to a direct child of a space (SpaceChildRefDTO). `avatarUrl` is omitted — the TS
/// field is an HTTPS URL that 401s on authenticated-media servers, and this DTO carries no
/// `avatarMxc` to resolve natively; name + kind + suggested drive the tree row.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceChildRefDto {
    pub id: String,
    pub name: String,
    pub kind: String, // "room" | "space"
    pub suggested: bool,
}

/// A space + its immediate children (SpaceTreeDTO), for rendering one sidebar tree level.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTreeDto {
    pub space: SpaceDto,
    pub children: Vec<SpaceChildRefDto>,
}

/// The space's ACTIVE `m.space.child` children as refs (mirrors the web `spaceChildRefs`): one per
/// non-tombstoned child, resolving name + room-vs-space from the local store when we know the
/// child (fallback to the id), carrying the `suggested` flag from the child event.
async fn space_child_refs(space: &Room, client: &Client) -> Vec<SpaceChildRefDto> {
    use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
    let events = space
        .get_state_events_static::<SpaceChildEventContent>()
        .await
        .unwrap_or_default();
    let mut refs = Vec::new();
    for raw in &events {
        let Ok(ev) = raw.deserialize() else { continue };
        let Some(orig) = ev.as_sync().and_then(|s| s.as_original()) else {
            continue;
        };
        if orig.content.via.is_empty() {
            continue; // tombstoned (removed) child
        }
        let child = client.get_room(&orig.state_key);
        let name = child
            .as_ref()
            .and_then(|c| c.name())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| orig.state_key.to_string());
        let kind = if child.as_ref().is_some_and(|c| c.is_space()) {
            "space"
        } else {
            "room"
        };
        refs.push(SpaceChildRefDto {
            id: orig.state_key.to_string(),
            name,
            kind: kind.to_string(),
            suggested: orig.content.suggested,
        });
    }
    refs
}

/// A space + its immediate children (getSpaceTree).
pub async fn space_to_tree_dto(space: &Room, client: &Client) -> SpaceTreeDto {
    SpaceTreeDto {
        space: space_to_dto(space).await,
        children: space_child_refs(space, client).await,
    }
}

/// A direct child of a space with enough metadata to render a discover/join row (SpaceRoomDTO),
/// including for rooms the user has NOT joined. `avatarUrl` (the web's HTTPS URL) is omitted in
/// favour of `avatarMxc` — native resolves media authenticated via the mxc.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceRoomDto {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_mxc: Option<String>,
    pub member_count: u64,
    pub suggested: bool,
    pub joined: bool,
    pub is_space: bool,
}

/// Map a room-hierarchy response into `SpaceRoomDto`s for a space's direct children (mirrors the
/// web `hierarchyToSpaceRooms`): drop the space itself; `suggested` comes from the space chunk's
/// own `children_state` (the m.space.child relations), `joined` from a joined local room, and
/// name/topic/avatar/member-count from each child's summary (so unjoined children still render).
pub fn hierarchy_to_space_rooms(
    rooms: Vec<matrix_sdk::ruma::api::client::space::SpaceHierarchyRoomsChunk>,
    space_id: &matrix_sdk::ruma::RoomId,
    client: &Client,
) -> Vec<SpaceRoomDto> {
    use matrix_sdk::ruma::room::RoomType;
    use matrix_sdk::RoomState;
    use std::collections::HashMap;
    // suggested flags ride on the SPACE chunk's children_state, keyed by child room id.
    let mut suggested_by_id: HashMap<String, bool> = HashMap::new();
    if let Some(space) = rooms.iter().find(|r| r.summary.room_id == space_id) {
        for raw in &space.children_state {
            if let Ok(ev) = raw.deserialize() {
                suggested_by_id.insert(ev.state_key.to_string(), ev.content.suggested);
            }
        }
    }
    rooms
        .into_iter()
        .filter(|r| r.summary.room_id != space_id)
        .map(|r| {
            let s = r.summary;
            let id = s.room_id.to_string();
            let joined = client
                .get_room(&s.room_id)
                .is_some_and(|room| room.state() == RoomState::Joined);
            let suggested = suggested_by_id.get(&id).copied().unwrap_or(false);
            let is_space = s.room_type == Some(RoomType::Space);
            SpaceRoomDto {
                name: s
                    .name
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| id.clone()),
                topic: s.topic,
                avatar_mxc: s.avatar_url.map(|u| u.to_string()),
                member_count: s.num_joined_members.into(),
                suggested,
                joined,
                is_space,
                id,
            }
        })
        .collect()
}

/// A public-directory room/space entry (PublicRoomDTO). `avatarUrl` (an unauthenticated HTTPS URL
/// that 401s on authed-media servers) is omitted — this DTO carries no avatarMxc to resolve
/// natively; name/topic/alias/memberCount drive the discover row.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicRoomDto {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    pub member_count: u64,
}

/// A person found by `search_users` (contract `UserSearchResultDTO`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserSearchResultDto {
    pub user_id: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_mxc: Option<String>,
}

/// One page of public-directory results (contract `Page<PublicRoomDTO>`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicRoomsPageDto {
    pub items: Vec<PublicRoomDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Map a public-rooms directory chunk → `PublicRoomDto` (name falls back to the id, never the
/// alias — the alias is an internal handle, not a display label).
pub fn public_room_to_dto(chunk: &matrix_sdk::ruma::directory::PublicRoomsChunk) -> PublicRoomDto {
    let id = chunk.room_id.to_string();
    PublicRoomDto {
        name: chunk
            .name
            .clone()
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| id.clone()),
        topic: chunk.topic.clone(),
        alias: chunk.canonical_alias.as_ref().map(|a| a.to_string()),
        member_count: chunk.num_joined_members.into(),
        id,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomInviteDto {
    pub room_id: String,
    pub name: String,
    pub is_dm: bool,
    pub is_space: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inviter_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inviter_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_mxc: Option<String>,
}

/// Map an INVITED room to its invite row. Inviter comes from invite_details (inviter_id is
/// always present; the display name only if the inviter's member event is known). is_dm
/// reflects the invite's is_direct flag.
pub async fn invite_to_dto(room: &Room) -> RoomInviteDto {
    let name = room
        .display_name()
        .await
        .map(|n| n.to_string())
        .unwrap_or_else(|_| room.room_id().to_string());
    let (inviter_id, inviter_name) = match room.invite_details().await {
        Ok(invite) => (
            Some(invite.inviter_id.to_string()),
            invite
                .inviter
                .as_ref()
                .and_then(|m| m.display_name())
                .map(|s| s.to_string()),
        ),
        Err(_) => (None, None),
    };
    RoomInviteDto {
        room_id: room.room_id().to_string(),
        name,
        is_dm: room.is_direct().await.unwrap_or(false),
        is_space: room.is_space(),
        inviter_id,
        inviter_name,
        avatar_mxc: room.avatar_url().map(|u| u.to_string()),
    }
}

/// The i64 value of a `UserPowerLevel` (room-v12+ creators are "infinite" → i64::MAX; the
/// enum is `#[non_exhaustive]` → default 0). Shared by room_to_dto + getPowerLevels.
fn user_power_level_i64(
    level: matrix_sdk::ruma::events::room::power_levels::UserPowerLevel,
) -> i64 {
    use matrix_sdk::ruma::events::room::power_levels::UserPowerLevel;
    match level {
        UserPowerLevel::Int(i) => i.into(),
        UserPowerLevel::Infinite => i64::MAX,
        _ => 0,
    }
}

/// The RBAC role for a raw power level (mirrors the web `roleForLevel`): ≥100 admin,
/// ≥50 moderator, else member.
fn role_for_level(level: i64) -> &'static str {
    if level >= 100 {
        "admin"
    } else if level >= 50 {
        "moderator"
    } else {
        "member"
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerLevelsDto {
    pub default_user_level: i64,
    pub events: std::collections::BTreeMap<String, i64>,
    pub state_default: i64,
    pub users: std::collections::BTreeMap<String, i64>,
    pub redact: i64,
    pub invite: i64,
    pub own_level: i64,
}

/// Read a room's power levels, tolerating the brief window right after room/space creation where
/// sync hasn't yet delivered the `m.room.power_levels`/`m.room.create` state into the local store.
/// matrix-sdk returns `InsufficientData` ("Local cache doesn't contain all necessary data") in that
/// window; the running sync loop fills it within a cycle, so retry a bounded number of times before
/// giving up. Mirrors the web tolerating a not-yet-synced fresh room (which is why creating a space
/// then reading its power levels — e.g. to gate "add room" — throws on native but not on web).
pub async fn power_levels_synced(
    room: &Room,
) -> Result<matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels, matrix_sdk_base::Error> {
    // `Room::power_levels()` returns the matrix-sdk-BASE error; its `InsufficientData` variant is the
    // "Local cache…" race. ~3s ceiling (14 × 200ms + a final read); a local homeserver delivers the
    // state in well under one cycle, and a genuinely stalled sync surfaces the original error.
    for _ in 0..14 {
        match room.power_levels().await {
            Err(matrix_sdk_base::Error::InsufficientData) => {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
            other => return other,
        }
    }
    room.power_levels().await
}

/// Map a room's `m.room.power_levels` to the contract shape (mirrors the web
/// `powerLevelsToDto`): per-action `events`, per-user overrides, the `redact` floor for
/// others' events, the `invite` floor for inviting, the `state_default` bar for any state
/// event `events` does not name, and the current user's effective `own_level`. Both floors are always populated — ruma has already applied the Matrix
/// spec defaults (redact 50, invite 0) when the event omits them, exactly as the web
/// adapter fills them by hand.
pub fn power_levels_to_dto(
    pl: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    own: &matrix_sdk::ruma::UserId,
) -> PowerLevelsDto {
    PowerLevelsDto {
        default_user_level: pl.users_default.into(),
        events: pl
            .events
            .iter()
            .map(|(k, v)| (k.to_string(), (*v).into()))
            .collect(),
        state_default: pl.state_default.into(),
        users: pl
            .users
            .iter()
            .map(|(k, v)| (k.to_string(), (*v).into()))
            .collect(),
        redact: pl.redact.into(),
        invite: pl.invite.into(),
        own_level: user_power_level_i64(pl.for_user(own)),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberDto {
    pub user_id: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_mxc: Option<String>,
    pub power_level: i64,
    pub role: String,
    pub presence: String,
}

/// One page of members (mirrors the contract's `Page<MemberDTO>`): the slice + an optional
/// next-start-index cursor.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberPageDto {
    pub items: Vec<MemberDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

pub fn member_to_dto(m: &matrix_sdk::room::RoomMember) -> MemberDto {
    let power_level = user_power_level_i64(m.power_level());
    MemberDto {
        user_id: m.user_id().to_string(),
        // Raw set display name, else the user-id localpart (a friendly fallback). Mirrors the
        // web, which avoids RoomMember::name() because that returns the full user id when unset.
        display_name: m
            .display_name()
            .map(str::to_owned)
            .unwrap_or_else(|| m.user_id().localpart().to_owned()),
        avatar_mxc: m.avatar_url().map(|u| u.to_string()),
        power_level,
        role: role_for_level(power_level).to_string(),
        // Presence isn't populated by the basic sync loop (needs a presence sync), so stub
        // "offline" honestly rather than fabricate online/idle; lastActiveTs is omitted for the
        // same reason (both optional in the contract). Lights up when presence tracking lands.
        presence: "offline".to_string(),
    }
}

/// `RoomDetailDTO` = `RoomDTO` + room-settings fields. Flattens the base so it serializes as one
/// object. (Excluded from the dto-parity gate: the TS side is an intersection type the parser
/// can't read, and the base fields are already covered by RoomDto ⟷ RoomDTO.)
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomDetailDto {
    #[serde(flatten)]
    pub base: RoomDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canonical_alias: Option<String>,
    pub history_visibility: String,
    pub space_ids: Vec<String>,
}

/// The join rule as one of the contract's four values, else the conservative "invite" default
/// (mirrors the web, which treats anything outside the set — knock_restricted, private — as invite).
fn join_rule_str(jr: Option<matrix_sdk::ruma::events::room::join_rules::JoinRule>) -> String {
    use matrix_sdk::ruma::events::room::join_rules::JoinRule;
    match jr {
        Some(JoinRule::Public) => "public",
        Some(JoinRule::Invite) => "invite",
        Some(JoinRule::Knock) => "knock",
        Some(JoinRule::Restricted(_)) => "restricted",
        _ => "invite",
    }
    .to_string()
}

fn history_visibility_str(
    hv: matrix_sdk::ruma::events::room::history_visibility::HistoryVisibility,
) -> String {
    use matrix_sdk::ruma::events::room::history_visibility::HistoryVisibility;
    match hv {
        HistoryVisibility::Shared => "shared",
        HistoryVisibility::Joined => "joined",
        HistoryVisibility::Invited => "invited",
        HistoryVisibility::WorldReadable => "world_readable",
        _ => "shared",
    }
    .to_string()
}

pub async fn room_to_detail_dto(room: &Room) -> RoomDetailDto {
    RoomDetailDto {
        base: room_to_dto(room).await,
        canonical_alias: room.canonical_alias().map(|a| a.to_string()),
        history_visibility: history_visibility_str(room.history_visibility_or_default()),
        // Parent spaces need a reverse m.space.child walk — the web stubs this []; match it.
        space_ids: Vec::new(),
    }
}

/// `MessageContentDTO`: the timeline content variants. Text is fully mapped; media
/// (image/file/audio/video) falls back to `unknown` until native media handling lands.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MessageContentDto {
    Text {
        plain: String,
    },
    Redacted {
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Encrypted,
    /// An `m.room.member` change rendered as an inline system notice (join/leave/kick/ban/…).
    /// `user_id`/`display_name` are the TARGET; the event's sender is the actor.
    Membership {
        change: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "displayName")]
        display_name: String,
    },
    Unknown {
        raw: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionDto {
    pub emoji: String,
    pub count: u64,
    pub user_ids: Vec<String>,
    pub reacted_by_me: bool,
}

/// `EditStateDTO`: present on an event whose current content is an edit of an earlier message
/// (drives the "edited" indicator + the hover timestamp).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditStateDto {
    pub edited_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original: Option<MessageContentDto>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDto {
    pub id: String,
    pub room_id: String,
    pub sender_id: String,
    pub sender_display_name: String,
    /// The sender's avatar as a raw `mxc://` — the UI resolves it authenticated via resolveMedia
    /// (IL-4: no plaintext HTTP avatar URL). Omitted when the sender has none / it's unresolved.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_avatar_mxc: Option<String>,
    pub ts: u64,
    pub content: MessageContentDto,
    pub reactions: Vec<ReactionDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit: Option<EditStateDto>,
    pub status: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineDto {
    pub room_id: String,
    pub events: Vec<EventDto>,
    pub prev_cursor: Option<String>,
    pub next_cursor: Option<String>,
}

/// Map a matrix-sdk-ui membership change → the `membership` content variant, or `None` for changes
/// not worth a system line (no-op / error / knocks / not-implemented). The target user + display
/// name come from the change; the actor is the event's sender.
fn membership_content(
    mc: &matrix_sdk_ui::timeline::RoomMembershipChange,
) -> Option<MessageContentDto> {
    use matrix_sdk_ui::timeline::MembershipChange as Mc;
    let change = match mc.change()? {
        Mc::Joined | Mc::InvitationAccepted => "joined",
        Mc::Left => "left",
        Mc::Invited => "invited",
        Mc::Kicked => "kicked",
        Mc::Banned | Mc::KickedAndBanned => "banned",
        Mc::Unbanned => "unbanned",
        Mc::InvitationRejected | Mc::InvitationRevoked => "declined",
        _ => return None,
    };
    let user_id = mc.user_id().to_string();
    let display_name = mc
        .display_name()
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| mc.user_id().localpart().to_string());
    Some(MessageContentDto::Membership {
        change: change.to_string(),
        user_id,
        display_name,
    })
}

/// Map one aggregating-Timeline event item → `EventDto`, or `None` for items that don't render as
/// a message bubble (membership/state changes). Unlike a raw per-event mapping, this carries the
/// FOLDED reactions and the EDITED body (matrix-sdk-ui applies both): `content().as_message()`
/// already returns the latest edited content, and `reactions()` the aggregated tallies.
pub fn timeline_item_to_dto(
    ev: &matrix_sdk_ui::timeline::EventTimelineItem,
    room_id: &str,
    own: &matrix_sdk::ruma::UserId,
) -> Option<EventDto> {
    use matrix_sdk_ui::timeline::TimelineDetails;
    let event_id = ev.event_id()?.to_string();
    let sender = ev.sender().to_string();
    let sender_display_name = match ev.sender_profile() {
        TimelineDetails::Ready(p) => p.display_name.clone(),
        _ => None,
    }
    .filter(|n| !n.is_empty())
    .unwrap_or_else(|| sender.clone());
    // The sender's avatar rides the SAME resolved profile as the name (raw mxc — the UI resolves it
    // authenticated). Absent until the profile resolves, so a just-arrived event may render initials.
    let sender_avatar_mxc = match ev.sender_profile() {
        TimelineDetails::Ready(p) => p.avatar_url.as_ref().map(|u| u.to_string()),
        _ => None,
    };
    let content = ev.content();
    let ts = u64::from(ev.timestamp().0);
    // An edited message carries the "edited" indicator. matrix-sdk-ui exposes is_edited but not the
    // edit timestamp, so editedAt is the item's timestamp (best-effort — the original content is
    // only surfaced on the edit ECHO, not here).
    let mut edit = None;
    let content_dto = if let Some(m) = content.as_message() {
        if m.is_edited() {
            edit = Some(EditStateDto {
                edited_at: ts,
                original: None,
            });
        }
        match m.msgtype() {
            MessageType::Text(t) => MessageContentDto::Text {
                plain: t.body.clone(),
            },
            other => MessageContentDto::Unknown {
                raw: other.msgtype().to_string(),
            },
        }
    } else if let matrix_sdk_ui::timeline::TimelineItemContent::MembershipChange(mc) = content {
        // Surface join/leave/kick/ban as an inline system notice (security awareness — see who's in
        // the room). Noise changes (None/Error/knocks/not-implemented) still drop out.
        membership_content(mc)?
    } else if content.is_redacted() {
        MessageContentDto::Redacted { reason: None }
    } else if content.is_unable_to_decrypt() {
        MessageContentDto::Encrypted
    } else {
        return None; // other state / non-message items don't render as a bubble
    };
    let reactions = content
        .reactions()
        .map(|by_key| {
            by_key
                .iter()
                .map(|(emoji, senders)| ReactionDto {
                    emoji: emoji.clone(),
                    count: senders.len() as u64,
                    user_ids: senders.keys().map(|u| u.to_string()).collect(),
                    reacted_by_me: senders.keys().any(|u| u == own),
                })
                .collect()
        })
        .unwrap_or_default();
    Some(EventDto {
        id: event_id,
        room_id: room_id.to_string(),
        sender_id: sender,
        sender_display_name,
        sender_avatar_mxc,
        ts,
        content: content_dto,
        reactions,
        edit,
        status: "sent".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    use matrix_sdk::ruma::events::room::power_levels::{
        RoomPowerLevelsEventContent, RoomPowerLevelsSource,
    };
    use matrix_sdk::ruma::room_version_rules::AuthorizationRules;
    use matrix_sdk::ruma::{user_id, Int};

    /// Build `RoomPowerLevels` the way a synced room would, from event content.
    fn power_levels_from(
        content: RoomPowerLevelsEventContent,
    ) -> matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels {
        matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels::new(
            RoomPowerLevelsSource::Original(content),
            &AuthorizationRules::V1,
            [],
        )
    }

    #[test]
    fn power_levels_to_dto_carries_the_invite_and_redact_floors() {
        // `invite` is the field the room-info panel gates its Invite control on;
        // a DTO that dropped it (or answered a constant) would gate every room
        // the same way regardless of what the room actually says.
        let mut content = RoomPowerLevelsEventContent::new(&AuthorizationRules::V1);
        content.invite = Int::from(100);
        content.redact = Int::from(50);
        content.users_default = Int::from(0);
        content
            .users
            .insert(user_id!("@alice:agency.gov").to_owned(), Int::from(50));

        let dto = power_levels_to_dto(&power_levels_from(content), user_id!("@alice:agency.gov"));

        assert_eq!(dto.invite, 100);
        assert_eq!(dto.redact, 50);
        assert_eq!(dto.own_level, 50);
    }

    #[test]
    fn power_levels_to_dto_carries_the_state_default_bar() {
        // The level required for any state event `events` does not name. Every
        // "can I send this?" gate reads it; dropped from the DTO, they all fall
        // back to the spec's 50 and misjudge exactly the rooms that move it.
        let mut content = RoomPowerLevelsEventContent::new(&AuthorizationRules::V1);
        content.state_default = Int::from(0);

        let dto = power_levels_to_dto(&power_levels_from(content), user_id!("@alice:agency.gov"));

        assert_eq!(dto.state_default, 0);
    }

    #[test]
    fn power_levels_to_dto_reports_the_spec_default_invite_of_zero() {
        // Matrix's default for `invite` is 0, not redact's 50 — which is why an
        // unconfigured room lets any member invite. ruma applies the default on
        // deserialize; this pins that it survives the mapping.
        let content = RoomPowerLevelsEventContent::new(&AuthorizationRules::V1);

        let dto = power_levels_to_dto(&power_levels_from(content), user_id!("@alice:agency.gov"));

        assert_eq!(dto.invite, 0);
    }

    #[test]
    fn encryption_dto_serializes_tagged() {
        assert_eq!(
            serde_json::to_value(EncryptionDto::Off).unwrap(),
            json!({ "kind": "off" })
        );
        assert_eq!(
            serde_json::to_value(EncryptionDto::E2ee {
                algorithm: "m.megolm.v1.aes-sha2".into()
            })
            .unwrap(),
            json!({ "kind": "e2ee", "algorithm": "m.megolm.v1.aes-sha2" }),
        );
    }

    // In-crate drift guard: the Rust DTOs must serialize to the exact camelCase keys
    // the TS contract expects. The cross-language parity gate (which checks these
    // against the actual shared-types/dtos/* source) is dto-parity.test.ts.
    #[test]
    fn session_dto_matches_the_ts_contract_keys() {
        let v = serde_json::to_value(SessionDto {
            user_id: "@a:x".into(),
            display_name: "A".into(),
            avatar_mxc: Some("mxc://x/a".into()),
            server_url: "https://x".into(),
            device_id: "D".into(),
            auth_type: "password".into(),
        })
        .unwrap();
        for key in [
            "userId",
            "displayName",
            "avatarMxc",
            "serverUrl",
            "deviceId",
            "authType",
        ] {
            assert!(
                v.get(key).is_some(),
                "SessionDto missing contract key {key}"
            );
        }
    }

    #[test]
    fn room_dto_matches_the_ts_contract_keys() {
        let v = serde_json::to_value(RoomDto {
            id: "!r".into(),
            name: "R".into(),
            topic: None,
            avatar_mxc: Some("mxc://hs/room-pic".into()),
            member_count: 2,
            unread: UnreadDto {
                total: 0,
                highlight: 0,
                notification: 0,
            },
            is_dm: false,
            is_space: false,
            join_rule: "public".into(),
            encryption: EncryptionDto::Off,
            power_level: 0,
            last_activity_ts: 0,
        })
        .unwrap();
        for key in [
            "id",
            "name",
            "avatarMxc",
            "memberCount",
            "unread",
            "isDm",
            "isSpace",
            "joinRule",
            "encryption",
            "powerLevel",
            "lastActivityTs",
        ] {
            assert!(v.get(key).is_some(), "RoomDto missing contract key {key}");
        }
        // Unset avatar must be OMITTED, not null — the UI's fallback guard is `=== undefined`.
        let bare = serde_json::to_value(RoomDto {
            id: "!r".into(),
            name: "R".into(),
            topic: None,
            avatar_mxc: None,
            member_count: 2,
            unread: UnreadDto {
                total: 0,
                highlight: 0,
                notification: 0,
            },
            is_dm: false,
            is_space: false,
            join_rule: "public".into(),
            encryption: EncryptionDto::Off,
            power_level: 0,
            last_activity_ts: 0,
        })
        .unwrap();
        assert!(bare.get("avatarMxc").is_none());
    }
}

/// One board's catalogue entry — the content of a `us.teambespin.chat.board` state
/// event. Deserialized as well as serialized: `put_board_event` receives one from the
/// frontend, and `list_board_events` parses one back out of room state.
/// Closed sets, not `String`. Once a room opts in, any ordinary member may write
/// this state event, so `kind: "bogus"` from one client would otherwise reach every
/// other member's catalogue. serde rejects an unknown variant outright.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum BoardKindDto {
    Jam,
    Design,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum BoardLifecycleDto {
    Active,
    Archived,
    Deleted,
}

/// JavaScript's `Number.MAX_SAFE_INTEGER`. Timestamps must round-trip through the
/// TypeScript side unchanged, and `i64` alone is a WIDER domain than JS numbers —
/// 2^53 deserializes fine here but is rejected by `Number.isSafeInteger`, so the same
/// Matrix event would render on desktop and vanish on web.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn safe_integer<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::de::Error as _;
    let value = i64::deserialize(deserializer)?;
    // Range check, NOT `value.abs() > MAX`. `i64::MIN.abs()` has no `i64`
    // representation: it panics under overflow checks and wraps back to
    // `i64::MIN` without them — which is not greater than MAX, so the very
    // value being guarded against would sail through in a release build.
    if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value) {
        return Err(D::Error::custom(format!(
            "timestamp {value} is outside the safe-integer range shared with the web client"
        )));
    }
    Ok(value)
}

/// Why a board exists when a SESSION owns it rather than a person. A closed
/// set like `BoardKindDto` — but unlike `kind`, an UNKNOWN purpose must not
/// reject the record: the TS parser reads it as an ordinary board (defence in
/// depth, room-activities design §3.1), and this side must agree or a board a
/// newer client purpose-tags would vanish from desktop while web still lists
/// it. That is why deserialization goes through `BoardEventContentWire` below
/// instead of putting this enum straight on the field.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum BoardPurposeDto {
    Retro,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", from = "BoardEventContentWire")]
pub struct BoardEventContentDto {
    pub kind: BoardKindDto,
    pub title: String,
    pub lifecycle: BoardLifecycleDto,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// Present iff `session_id` is — the wire conversion enforces the pair.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purpose: Option<BoardPurposeDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// The deserialization shape `BoardEventContentDto` is built FROM. Purpose
/// arrives as a plain string so an unknown value degrades instead of
/// rejecting; the conversion below applies the same whole-tag rule as the TS
/// parser: a KNOWN purpose paired with a non-empty session id survives,
/// anything else reads as an ordinary board. Half a tag is worse than none —
/// `purpose` without its session resolves no owner, and `sessionId` without
/// `purpose` would dodge every purpose-based exclusion while claiming one.
/// A tag field as WHATEVER another client wrote. A non-string — `purpose:
/// 42`, `sessionId: {}` — is a broken tag, not a broken record: the TS
/// parser keeps the board and drops the tag, and desktop must agree or the
/// same event renders on web while vanishing here. Typing the field
/// `Option<String>` would fail the whole DTO instead.
fn lenient_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<serde_json::Value>::deserialize(deserializer)?
        .and_then(|value| value.as_str().map(str::to_owned)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoardEventContentWire {
    kind: BoardKindDto,
    title: String,
    lifecycle: BoardLifecycleDto,
    created_by: String,
    #[serde(deserialize_with = "safe_integer")]
    created_at: i64,
    #[serde(deserialize_with = "safe_integer")]
    updated_at: i64,
    #[serde(default, deserialize_with = "lenient_string")]
    purpose: Option<String>,
    #[serde(default, deserialize_with = "lenient_string")]
    session_id: Option<String>,
}

impl From<BoardEventContentWire> for BoardEventContentDto {
    fn from(wire: BoardEventContentWire) -> Self {
        let tagged = matches!(
            (wire.purpose.as_deref(), wire.session_id.as_deref()),
            (Some("retro"), Some(session)) if !session.is_empty()
        );
        BoardEventContentDto {
            kind: wire.kind,
            title: wire.title,
            lifecycle: wire.lifecycle,
            created_by: wire.created_by,
            created_at: wire.created_at,
            updated_at: wire.updated_at,
            purpose: tagged.then_some(BoardPurposeDto::Retro),
            session_id: if tagged { wire.session_id } else { None },
        }
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BoardStateEventDto {
    pub board_id: String,
    pub content: BoardEventContentDto,
}

/// A board's thumbnail, in its own state event keyed by board id — see the TS
/// contract for why it is not a field on `BoardEventContentDto`.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BoardThumbnailContentDto {
    pub uri: String,
    #[serde(deserialize_with = "safe_integer")]
    pub updated_at: i64,
}

/// A pin-precise position inside a node. Finite coordinates, not integers.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct BoardPointDto {
    pub x: f64,
    pub y: f64,
}

/// `us.teambespin.chat.board_comment` content, in its ON-THE-WIRE form.
///
/// snake_case because this is what rides the timeline, unlike the camelCase
/// DTOs the webview exchanges. The TS parser reads exactly these fields.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct BoardCommentWireDto {
    pub board_id: String,
    pub node_id: String,
    #[serde(default)]
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub point: Option<BoardPointDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolves: Option<String>,
}

/// The camelCase shape the webview sends and receives.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BoardCommentContentDto {
    pub board_id: String,
    pub node_id: String,
    #[serde(default)]
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub point: Option<BoardPointDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolves: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BoardCommentEventDto {
    pub event_id: String,
    pub sender: String,
    #[serde(deserialize_with = "safe_integer")]
    pub ts: i64,
    pub content: BoardCommentContentDto,
}

/// A room's board comments as the native layer holds them, and how far they go.
///
/// Mirrors `BoardCommentHistoryDTO` on the TypeScript side, field for field:
/// the board layer reads the same three facts from both adapters, and a
/// disagreement here is a discussion that appears on one platform and not the
/// other.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardCommentHistoryDto {
    pub comments: Vec<BoardCommentEventDto>,
    /// Whether a load walked back until the server had nothing older to offer.
    pub complete: bool,
    /// Whether asking for more would fetch anything. Not derivable from
    /// `comments`: a step back through an encrypted room is several pages of
    /// ordinary traffic and may hold no board comments at all.
    pub can_extend: bool,
}
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BoardThumbnailEventDto {
    pub board_id: String,
    pub content: BoardThumbnailContentDto,
}
