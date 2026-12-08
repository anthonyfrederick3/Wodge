//! Member panel: paginated joined members + the room's power-level state.

use super::{power_levels_object, require_room};
use crate::dto::{member_to_dto, power_levels_to_dto, MemberDto, MemberPageDto, PowerLevelsDto};
use crate::error::{opaque, AppError};
use crate::state::AppState;
use matrix_sdk::ruma::api::client::state::get_state_event_for_key;
use matrix_sdk::ruma::events::StateEventType;
use matrix_sdk::ruma::{Int, UserId};
use serde_json::{Map, Value};
use tauri::State;

/// The state event the invite policy lives in — Matrix's own, not an app-private one,
/// which is why every other client honours a level set here.
const POWER_LEVELS_EVENT: &str = "m.room.power_levels";

/// A room's `m.room.power_levels` state — drives role display + can-do-X gating in the
/// member panel / room-info surface.
#[tauri::command]
pub async fn get_power_levels(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<PowerLevelsDto, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    // Tolerate the just-created-room window where sync hasn't delivered the power-levels state yet
    // (otherwise gating "add room" on a freshly created space threw "Local cache doesn't contain
    // all necessary data").
    let pl = crate::dto::power_levels_synced(&room)
        .await
        .map_err(|e| opaque("ServerError", "power levels", e))?;
    let own = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    Ok(power_levels_to_dto(&pl, own))
}
/// Paginated joined members for the member panel. Sorted power-desc then displayName-asc
/// (mirrors the web membersToDtos), with the same numeric-offset cursor as src/data/pagination.ts.
#[tauri::command]
pub async fn list_members(
    state: State<'_, AppState>,
    room_id: String,
    cursor: Option<String>,
    limit: usize,
) -> Result<MemberPageDto, AppError> {
    use matrix_sdk::RoomMemberships;
    if limit == 0 {
        return Err(AppError::of("InvalidInput", "limit must be positive"));
    }
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let members = room
        .members(RoomMemberships::JOIN)
        .await
        .map_err(|e| opaque("ServerError", "members", e))?;
    let mut dtos: Vec<MemberDto> = members.iter().map(member_to_dto).collect();
    dtos.sort_by(|a, b| {
        b.power_level
            .cmp(&a.power_level)
            .then_with(|| a.display_name.cmp(&b.display_name))
    });
    // Offset-cursor pagination: `cursor` is the next start index; omit next_cursor on the last page.
    let total = dtos.len();
    let start = cursor
        .as_deref()
        .and_then(|c| c.parse::<usize>().ok())
        .unwrap_or(0)
        .min(total);
    let end = (start + limit).min(total);
    let items: Vec<MemberDto> = dtos.drain(start..end).collect();
    let next_cursor = if end < total {
        Some(end.to_string())
    } else {
        None
    };
    Ok(MemberPageDto { items, next_cursor })
}

/// Paginated BANNED members for the moderation panel. Sorted displayName-asc (mirrors the web
/// bannedMembersToDtos), with the same numeric-offset cursor as list_members.
#[tauri::command]
pub async fn list_banned_members(
    state: State<'_, AppState>,
    room_id: String,
    cursor: Option<String>,
    limit: usize,
) -> Result<MemberPageDto, AppError> {
    use matrix_sdk::RoomMemberships;
    if limit == 0 {
        return Err(AppError::of("InvalidInput", "limit must be positive"));
    }
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let members = room
        .members(RoomMemberships::BAN)
        .await
        .map_err(|e| opaque("ServerError", "banned members", e))?;
    let mut dtos: Vec<MemberDto> = members.iter().map(member_to_dto).collect();
    dtos.sort_by(|a, b| a.display_name.cmp(&b.display_name));
    let total = dtos.len();
    let start = cursor
        .as_deref()
        .and_then(|c| c.parse::<usize>().ok())
        .unwrap_or(0)
        .min(total);
    let end = (start + limit).min(total);
    let items: Vec<MemberDto> = dtos.drain(start..end).collect();
    let next_cursor = if end < total {
        Some(end.to_string())
    } else {
        None
    };
    Ok(MemberPageDto { items, next_cursor })
}

/// One user's membership state in a room — the `m.room.member` wire string ("join" /
/// "invite" / "leave" / "ban" / "knock"), for ANY user, not just our own account — or `None`
/// (null over the bridge) when the room records no membership event for them. The boards UI
/// asks this about the deployment's board-service account to offer re-provisioning exactly
/// when it is missing; paging list_members to find one user would fetch hundreds of members
/// per room per render. Unknown room → NotFound (require_room), never None: "unknown room"
/// and "no membership recorded" are different answers.
#[tauri::command]
pub async fn get_membership(
    state: State<'_, AppState>,
    room_id: String,
    user_id: String,
) -> Result<Option<String>, AppError> {
    let client = state.require_client().await?;
    // Existence check only: the read below goes straight to the homeserver.
    let _room = require_room(&client, &room_id)?;
    let uid = UserId::parse(&user_id)?;
    // ONE state event from the server, not Room::get_member — under lazy member
    // loading that call sync_members()es the entire room list first, which is
    // exactly the hundreds-of-members fetch this API exists to avoid. The web
    // adapter reads the same endpoint.
    let rid = matrix_sdk::ruma::RoomId::parse(&room_id)?;
    let req =
        get_state_event_for_key::v3::Request::new(rid, StateEventType::RoomMember, uid.to_string());
    match client.send(req).await {
        Ok(resp) => {
            // The default format returns the CONTENT alone, as raw JSON. Only the
            // membership field is wanted; the rest of the member event (display
            // name, avatar) is not this API's business.
            let content: serde_json::Value = serde_json::from_str(resp.event_or_content.get())
                .map_err(|e| opaque("ServerError", "membership content", e))?;
            Ok(content
                .get("membership")
                .and_then(|m| m.as_str())
                .map(|m| m.to_owned()))
        }
        Err(e) => {
            // 404 is the room answering: no membership event, never joined.
            // Anything else is the question going unanswered, and unanswered
            // must not become "not a member". Status-classified the same way
            // From<HttpError> does, because the raw send path surfaces API
            // failures as HttpError::Api.
            let not_found = e
                .as_client_api_error()
                .map(|api| api.status_code.as_u16() == 404)
                .unwrap_or(false);
            if not_found {
                return Ok(None);
            }
            Err(e.into())
        }
    }
}

/// Change a member's power level (moderation). The homeserver authorizes via the room's
/// power-level policy; a rejection surfaces as ServerError (opaque).
#[tauri::command]
pub async fn set_power_level(
    state: State<'_, AppState>,
    room_id: String,
    user_id: String,
    level: i64,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let uid = UserId::parse(&user_id)?;
    let lvl =
        Int::new(level).ok_or_else(|| AppError::of("InvalidInput", "power level out of range"))?;
    room.update_power_levels(vec![(uid.as_ref(), lvl)])
        .await
        .map_err(|e| opaque("ServerError", "set power level", e))?;
    Ok(())
}

/// `m.room.power_levels` with the invite floor set, everything else preserved.
///
/// Pure, and separated from the write so the merge is testable: rebuilding this event
/// instead of merging would drop `users`, `redact`, `events` and every ban/kick
/// threshold — one "who can invite" change would erase the room's moderation model.
pub fn with_invite_level(content: &Map<String, Value>, level: i64) -> Map<String, Value> {
    let mut next = content.clone();
    next.insert("invite".to_owned(), Value::from(level));
    next
}

/// Set the level required to invite into a room (Matrix `m.room.power_levels.invite`).
/// The homeserver authorizes — it refuses when our level is below the bar for sending
/// power levels, or when the current/new invite value is above our own level.
///
/// A refusal must reach the UI AS a refusal: the contract says this rejects with
/// `Forbidden`, and the panel renders that message beside the control. Classified via
/// `From<matrix_sdk::Error>` (403 → Forbidden), not `opaque("ServerError", …)`, which
/// would flatten "you may not do this" into "something went wrong" and leave a user
/// retrying a write that can never land. The raw SDK detail still goes only to stderr.
#[tauri::command]
pub async fn set_invite_power_level(
    state: State<'_, AppState>,
    room_id: String,
    level: i64,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    // Range-checked before the round trip: `invite` is a Matrix power level, and a
    // value the wire type cannot hold is a caller bug, not a server failure.
    Int::new(level).ok_or_else(|| AppError::of("InvalidInput", "power level out of range"))?;
    let content = power_levels_object(&room).await?;
    let next = with_invite_level(&content, level);
    // Raw send, matching enable_boards: the typed content struct would round-trip every
    // field through ruma's defaults, silently rewriting keys this room set deliberately.
    room.send_state_event_raw(POWER_LEVELS_EVENT, "", Value::Object(next))
        .await?;
    Ok(())
}

/// Kick a member (they can re-join). Optional reason recorded in the m.room.member event.
#[tauri::command]
pub async fn kick_member(
    state: State<'_, AppState>,
    room_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let uid = UserId::parse(&user_id)?;
    room.kick_user(&uid, reason.as_deref())
        .await
        .map_err(|e| opaque("ServerError", "kick", e))?;
    Ok(())
}

/// Ban a member (removed + blocked from re-joining until unbanned). Optional reason.
#[tauri::command]
pub async fn ban_member(
    state: State<'_, AppState>,
    room_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let uid = UserId::parse(&user_id)?;
    room.ban_user(&uid, reason.as_deref())
        .await
        .map_err(|e| opaque("ServerError", "ban", e))?;
    Ok(())
}

/// Lift a ban so the user can be invited / re-join.
#[tauri::command]
pub async fn unban_member(
    state: State<'_, AppState>,
    room_id: String,
    user_id: String,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let uid = UserId::parse(&user_id)?;
    room.unban_user(&uid, None)
        .await
        .map_err(|e| opaque("ServerError", "unban", e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn obj(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap_or_default()
    }

    #[test]
    fn with_invite_level_preserves_the_rest_of_the_moderation_model() {
        // The whole point of merging: a "who can invite" change must not cost the
        // room its per-user grants, its redaction floor or its event thresholds.
        let content = obj(json!({
            "users": { "@alice:agency.gov": 100 },
            "users_default": 0,
            "state_default": 50,
            "redact": 50,
            "ban": 50,
            "events": { "m.room.name": 100 },
        }));

        let next = with_invite_level(&content, 50);

        assert_eq!(next.get("invite"), Some(&Value::from(50)));
        assert_eq!(next.get("users"), content.get("users"));
        assert_eq!(next.get("users_default"), content.get("users_default"));
        assert_eq!(next.get("state_default"), content.get("state_default"));
        assert_eq!(next.get("redact"), content.get("redact"));
        assert_eq!(next.get("ban"), content.get("ban"));
        assert_eq!(next.get("events"), content.get("events"));
    }

    #[test]
    fn with_invite_level_replaces_an_existing_invite_floor() {
        let content = obj(json!({ "invite": 100, "redact": 50 }));

        let next = with_invite_level(&content, 0);

        assert_eq!(next.get("invite"), Some(&Value::from(0)));
        assert_eq!(next.get("redact"), Some(&Value::from(50)));
    }

    #[test]
    fn with_invite_level_writes_into_a_room_with_no_power_levels_yet() {
        // power_levels_object answers an empty map for a room that never had the
        // event; the merge still has to produce a valid one rather than nothing.
        let next = with_invite_level(&Map::new(), 100);

        assert_eq!(next.len(), 1);
        assert_eq!(next.get("invite"), Some(&Value::from(100)));
    }
}
