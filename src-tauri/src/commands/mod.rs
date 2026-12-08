//! The `#[tauri::command]` handlers the TS `TauriDataLayer` calls via `invoke`. Grouped by
//! domain (one module per area) so this stays navigable instead of one growing file; `lib.rs`
//! registers each command by its re-exported name. Each command starts from `state`
//! (+ `require_client` for authenticated ones), does `matrix-sdk` work, maps errors via `?`
//! (the `From` impls in `error`), and returns a serde DTO.

mod admin;
mod auth;
mod boards;
mod devices;
mod directory;
mod encryption;
mod media;
mod members;
mod profile;
mod rooms;
mod search;
mod spaces;
mod sso;
mod timeline;
mod typing;

pub use admin::*;
pub use auth::*;
pub use boards::*;
pub use devices::*;
pub use directory::*;
pub use encryption::*;
pub use media::*;
pub use members::*;
pub use profile::*;
pub use rooms::*;
pub use search::*;
pub use spaces::*;
pub use sso::*;
pub use timeline::*;
pub use typing::*;

use crate::error::{opaque, AppError};
use matrix_sdk::deserialized_responses::{RawAnySyncOrStrippedState, TimelineEvent};
use matrix_sdk::ruma::events::StateEventType;
use matrix_sdk::ruma::{EventId, OwnedUserId, RoomId, UserId};
use matrix_sdk::{Client, Room};
use serde_json::{Map, Value};
use tauri::Manager;

/// Reveal the main window — called by the frontend once it has PAINTED, so the user never sees the
/// blank webview between window creation and the first React frame (anti-flash: the window is
/// created `visible: false` in `tauri.conf.json`). `lib.rs` arms a failsafe that shows it after a
/// few seconds regardless, so a wedged frontend can't leave the app running invisibly.
#[tauri::command]
pub async fn show_main_window(app: tauri::AppHandle) -> Result<(), AppError> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

/// Resolve a joined room by id, or `NotFound`. Shared by the room-scoped commands.
pub(crate) fn require_room(client: &Client, room_id: &str) -> Result<Room, AppError> {
    let rid = RoomId::parse(room_id)?;
    client
        .get_room(&rid)
        .ok_or_else(|| AppError::of("NotFound", "Room not found"))
}

/// Fetch an event by id, or `NotFound` — the reaction/edit contract preflights that the target
/// exists (parity with the web `findEventById`) instead of letting a bad id surface as a server
/// error. A network hiccup also maps to NotFound; the action is user-initiated + retryable.
pub(crate) async fn require_event(
    room: &Room,
    event_id: &EventId,
) -> Result<TimelineEvent, AppError> {
    room.event(event_id, None)
        .await
        .map_err(|_| AppError::of("NotFound", "Unknown event"))
}

/// The room's raw `m.room.power_levels` content, or an empty object when the room has
/// none yet. Read raw rather than through the normalised DTO because `state_default`
/// and `users_default` are exactly the fields that DTO drops — and every writer here
/// merges into this map rather than rebuilding the event, so dropping a field would
/// erase it from the room. Shared by the boards opt-in and the invite policy.
pub(crate) async fn power_levels_object(room: &Room) -> Result<Map<String, Value>, AppError> {
    let raw = room
        .get_state_event(StateEventType::RoomPowerLevels, "")
        .await
        .map_err(|e| opaque("ServerError", "read power levels", e))?;
    let Some(raw) = raw else {
        return Ok(Map::new());
    };
    let value = match &raw {
        RawAnySyncOrStrippedState::Sync(raw) => raw.deserialize_as::<Value>(),
        RawAnySyncOrStrippedState::Stripped(raw) => raw.deserialize_as::<Value>(),
    }
    .map_err(|e| opaque("ServerError", "decode power levels", e))?;
    Ok(value
        .get("content")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default())
}

/// Trim + reject a blank room/space name before any SDK call — the shared create-room/create-space
/// contract rejects a whitespace-only name with InvalidInput (web + in-memory enforce this too).
pub(crate) fn validated_name(name: &str) -> Result<String, AppError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::of("InvalidInput", "A name is required"));
    }
    Ok(trimmed.to_string())
}

/// Qualify each invitee, then parse (mirrors the web `qualifyUserId`): a bare localpart ("bob")
/// gets our home domain, a "user:server" gets a leading '@', a full id passes through. A genuinely
/// unparseable entry is dropped (best-effort, like the web's filter) — but "bob" now actually
/// invites `@bob:<our-domain>` instead of being silently discarded.
pub(crate) fn qualify_invites(invite: &[String], client: &Client) -> Vec<OwnedUserId> {
    let home = client
        .user_id()
        .map(|u| u.server_name().to_string())
        .unwrap_or_default();
    invite
        .iter()
        .filter_map(|raw| {
            let v = raw.trim();
            let qualified = if v.starts_with('@') {
                v.to_string()
            } else if v.contains(':') {
                format!("@{v}")
            } else {
                format!("@{v}:{home}")
            };
            UserId::parse(&qualified).ok()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validated_name_rejects_blank_and_trims() {
        assert_eq!(validated_name("  Ops  ").unwrap(), "Ops");
        assert_eq!(validated_name("   ").unwrap_err().code, "InvalidInput");
        assert_eq!(validated_name("").unwrap_err().code, "InvalidInput");
    }
}
