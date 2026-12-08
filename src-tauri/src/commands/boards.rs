//! Board catalogue: `us.teambespin.chat.board` room state plus the power-level opt-in.
//!
//! Deliberately board-shaped rather than a general `get_state_event`/`set_state_event`
//! pair. Arbitrary room-state access is a far broader capability than boards need, and
//! every adapter — web, Tauri, in-memory — would owe an implementation of it forever.

use super::{power_levels_object, require_room};
use crate::dto::{
    BoardCommentContentDto, BoardCommentEventDto, BoardCommentHistoryDto, BoardCommentWireDto,
    BoardEventContentDto, BoardStateEventDto, BoardThumbnailContentDto, BoardThumbnailEventDto,
};
use crate::error::{opaque, AppError};
use crate::state::{AppState, CommentLoadKind, CommentReadPlan};
use matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState;
use matrix_sdk::ruma::events::StateEventType;
use matrix_sdk::ruma::RoomId;
use serde::Serialize;
use serde_json::{Map, Value};
use tauri::State;

/// The catalogue's state-event type, and Matrix's default power level for sending
/// state when a room's `m.room.power_levels` omits `state_default`.
const BOARD_STATE_EVENT_TYPE: &str = "us.teambespin.chat.board";
/// Separate from the catalogue entry so a capture cannot undo a rename.
const BOARD_THUMBNAIL_EVENT_TYPE: &str = "us.teambespin.chat.board.thumbnail";
/// Board comments ride the TIMELINE, not room state — two people commenting on
/// one shape must not overwrite each other, and a state event has one value per
/// key. Deliberately absent from the power-level provisioning below: comments
/// stay at `events_default` so a read-mostly deployment can still discuss a
/// board.
const BOARD_COMMENT_EVENT_TYPE: &str = "us.teambespin.chat.board_comment";
const STATE_DEFAULT_LEVEL: i64 = 50;
const POWER_LEVELS_EVENT: &str = "m.room.power_levels";

/// Every board entry in a room.
///
/// A state event whose content is an empty object is how Matrix models deletion, and a
/// board without a title or kind cannot be rendered — both are skipped rather than
/// surfaced as malformed entries.
#[tauri::command]
pub async fn list_board_events(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<Vec<BoardStateEventDto>, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let raw = room
        .get_state_events(StateEventType::from(BOARD_STATE_EVENT_TYPE))
        .await
        .map_err(|e| opaque("ServerError", "list board events", e))?;

    let mut out = Vec::new();
    for item in raw {
        // The store returns joined-room events and invite "stripped" ones as one
        // enum; both carry the same JSON shape for our purposes.
        let Ok(value) = (match &item {
            RawAnySyncOrStrippedState::Sync(raw) => raw.deserialize_as::<Value>(),
            RawAnySyncOrStrippedState::Stripped(raw) => raw.deserialize_as::<Value>(),
        }) else {
            continue;
        };
        let Some(object) = value.as_object() else {
            continue;
        };
        let board_id = object
            .get("state_key")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        // Same rule as the write path and as the TypeScript adapters: trimmed,
        // not merely non-empty. Another client can write a state key of "   "
        // directly, and an `is_empty()` check would surface on desktop what web
        // ignores.
        if !is_valid_board_id(&board_id) {
            continue;
        }
        let Some(content) = object.get("content") else {
            continue;
        };
        let Ok(parsed) = serde_json::from_value::<BoardEventContentDto>(content.clone()) else {
            // Cleared or malformed content: not a board.
            continue;
        };
        out.push(BoardStateEventDto {
            board_id,
            content: parsed,
        });
    }
    Ok(out)
}

/// Create or replace one board's catalogue entry.
///
/// The `room.updated` the frontend needs arrives through the sync bridge, the same way
/// every other state write reaches it — no board-specific event type is introduced.
#[tauri::command]
pub async fn put_board_event(
    state: State<'_, AppState>,
    room_id: String,
    board_id: String,
    content: BoardEventContentDto,
) -> Result<(), AppError> {
    if !is_valid_board_id(&board_id) {
        return Err(AppError::of("InvalidInput", "A board id is required"));
    }
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let body = serde_json::to_value(&content)
        .map_err(|e| opaque("ServerError", "encode board event", e))?;
    room.send_state_event_raw(BOARD_STATE_EVENT_TYPE, &board_id, body)
        .await
        .map_err(|e| opaque("ServerError", "put board event", e))?;
    Ok(())
}

/// A board id becomes a Matrix state key. Blank — including whitespace-only — is
/// rejected on write and ignored on read, matching `isValidBoardId` in
/// `@chat/contracts/boards/parse`. One rule, applied at both boundaries on both
/// platforms.
pub fn is_valid_board_id(board_id: &str) -> bool {
    !board_id.trim().is_empty()
}

/// The power level required to send a given state event type, per Matrix's rules.
///
/// Pure so it can be tested without a homeserver. The rule is easy to get wrong: an
/// event type ABSENT from `events` requires `state_default`, not zero, and
/// `state_default` itself defaults to 50.
pub fn required_level_for(content: &Map<String, Value>, event_type: &str) -> i64 {
    content
        .get("events")
        .and_then(Value::as_object)
        .and_then(|events| events.get(event_type))
        .and_then(Value::as_i64)
        .or_else(|| content.get("state_default").and_then(Value::as_i64))
        .unwrap_or(STATE_DEFAULT_LEVEL)
}

/// The default level an ordinary member holds.
pub fn users_default_for(content: &Map<String, Value>) -> i64 {
    content
        .get("users_default")
        .and_then(Value::as_i64)
        .unwrap_or(0)
}

/// `m.room.power_levels` with the board event granted, everything else preserved.
///
/// Pure, and separated from the write so the merge is testable: rebuilding this event
/// instead of merging would drop `users`, `redact` and every ban/kick threshold.
pub fn with_boards_enabled(
    content: &Map<String, Value>,
    level: i64,
    manager_level: i64,
) -> Map<String, Value> {
    let mut next = content.clone();
    let mut events = content
        .get("events")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    // Both types at the deployment's threshold — provisioning at
    // `users_default` would let any member write board state however
    // restrictive the deployment's own policy is.
    for event_type in BOARD_EVENT_TYPES {
        events.insert((*event_type).to_owned(), Value::from(level));
    }
    // And the ceremony entries, in the same write: the one actor with power
    // over m.room.power_levels is acting NOW.
    for (event_type, value) in ceremony_overrides(manager_level) {
        events.insert(event_type.to_owned(), Value::from(value));
    }
    next.insert("events".to_owned(), Value::Object(events));
    next
}

/// Every board thumbnail in a room.
#[tauri::command]
pub async fn list_board_thumbnails(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<Vec<BoardThumbnailEventDto>, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let raw = room
        .get_state_events(StateEventType::from(BOARD_THUMBNAIL_EVENT_TYPE))
        .await
        .map_err(|e| opaque("ServerError", "list board thumbnails", e))?;

    let mut out = Vec::new();
    for item in raw {
        let Ok(value) = (match &item {
            RawAnySyncOrStrippedState::Sync(raw) => raw.deserialize_as::<Value>(),
            RawAnySyncOrStrippedState::Stripped(raw) => raw.deserialize_as::<Value>(),
        }) else {
            continue;
        };
        let Some(object) = value.as_object() else {
            continue;
        };
        let board_id = object
            .get("state_key")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if !is_valid_board_id(&board_id) {
            continue;
        }
        let Some(content) = object.get("content") else {
            continue;
        };
        let Ok(parsed) = serde_json::from_value::<BoardThumbnailContentDto>(content.clone()) else {
            continue;
        };
        if parsed.uri.is_empty() {
            continue;
        }
        out.push(BoardThumbnailEventDto {
            board_id,
            content: parsed,
        });
    }
    Ok(out)
}

/// Record one board's thumbnail, touching nothing else about the board.
#[tauri::command]
pub async fn put_board_thumbnail(
    state: State<'_, AppState>,
    room_id: String,
    board_id: String,
    content: BoardThumbnailContentDto,
) -> Result<(), AppError> {
    if !is_valid_board_id(&board_id) {
        return Err(AppError::of("InvalidInput", "A board id is required"));
    }
    if content.uri.trim().is_empty() {
        return Err(AppError::of("InvalidInput", "A thumbnail uri is required"));
    }
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let body = serde_json::to_value(&content)
        .map_err(|e| opaque("ServerError", "encode board thumbnail", e))?;
    room.send_state_event_raw(BOARD_THUMBNAIL_EVENT_TYPE, &board_id, body)
        .await
        .map_err(|e| opaque("ServerError", "put board thumbnail", e))?;
    Ok(())
}

/// Both state event types a board occupies. Provisioning must cover BOTH: a room
/// that lowered only the catalogue entry lets a member create a board and then
/// refuses their thumbnail with a 403.
const BOARD_EVENT_TYPES: [&str; 2] = [BOARD_STATE_EVENT_TYPE, BOARD_THUMBNAIL_EVENT_TYPE];

/// The ceremony session record — facilitator-only, like managing the board record.
const CEREMONY_STATE_EVENT_TYPE: &str = "us.teambespin.chat.ceremony";
/// Per-voter ballots — any participant writes their own.
const CEREMONY_VOTE_EVENT_TYPE: &str = "us.teambespin.chat.ceremony.vote";
/// Mirrors `DEFAULT_BOARD_CAPABILITY_CONFIG.managerPowerLevel` in the TS
/// contracts. The web layer defaults the optional `managerLevel` the same way;
/// the two must agree or the platforms disagree about what "enabled" means.
const DEFAULT_MANAGER_LEVEL: i64 = 50;

/// The ceremony entries `enable_boards` writes and `boards_enabled` expects —
/// the SAME pair `ceremonyPowerLevelOverrides` produces in the TS contracts.
/// Rides the boards opt-in because that is the one actor holding power over
/// `m.room.power_levels`; a facilitator cannot apply overrides later, so a
/// room without them keeps its Retro surface while every ordinary member's
/// vote is refused.
fn ceremony_overrides(manager_level: i64) -> [(&'static str, i64); 2] {
    [
        (CEREMONY_VOTE_EVENT_TYPE, 0),
        (CEREMONY_STATE_EVENT_TYPE, manager_level),
    ]
}

/// Whether an ordinary member may create boards here.
///
/// The comparison lives in the adapter because Matrix's rule is not obvious: an event
/// type ABSENT from `events` requires `state_default` — not zero — and `state_default`
/// itself defaults to 50. A caller reading the normalised `PowerLevelsDto` cannot work
/// this out, because that DTO deliberately omits `state_default`.
#[tauri::command]
pub async fn boards_enabled(
    state: State<'_, AppState>,
    room_id: String,
    level: i64,
    manager_level: Option<i64>,
) -> Result<bool, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let content = power_levels_object(&room).await?;
    Ok(provisioned_for_boards(
        &content,
        level,
        manager_level.unwrap_or(DEFAULT_MANAGER_LEVEL),
    ))
}

/// Whether BOTH board event types have an EXPLICIT entry at exactly `level`.
///
/// No `state_default` fallback: falling back answers "may this level write?",
/// which is a permission question, not "has this room opted in?". A fresh room
/// happens to require 50 for any state event, so a level-50 policy would read as
/// already enabled and skip an opt-in nobody performed.
pub fn provisioned_for_boards(
    content: &Map<String, Value>,
    level: i64,
    manager_level: i64,
) -> bool {
    let events = content.get("events").and_then(Value::as_object);
    let entry = |event_type: &str| {
        events
            .and_then(|events| events.get(event_type))
            .and_then(Value::as_i64)
    };
    BOARD_EVENT_TYPES
        .iter()
        .all(|event_type| entry(event_type) == Some(level))
        // The ceremony overrides are part of what "enabled" MEANS now,
        // matching the web layer: a room provisioned by a release predating
        // them reads as needing setup again, and the re-offered enable action
        // is the migration — the only actor with authority over the entries.
        && ceremony_overrides(manager_level)
            .iter()
            .all(|(event_type, value)| entry(event_type) == Some(*value))
}

/// The level required to rewrite `m.room.power_levels`, and this user's own level.
///
/// Pure, and separate from the command so the fallback chain is testable: the required
/// level is that event's own `events` entry, falling back to `state_default`, falling
/// back to 50. A room setting `state_default: 100` needs 100 — a hardcoded 50 would
/// offer an "Enable boards" action the homeserver then rejects.
pub fn own_level_for(content: &Map<String, Value>, user_id: &str) -> i64 {
    content
        .get("users")
        .and_then(Value::as_object)
        .and_then(|users| users.get(user_id))
        .and_then(Value::as_i64)
        .unwrap_or_else(|| users_default_for(content))
}

/// Whether this user may perform the power-levels rewrite `enable_boards` does.
#[tauri::command]
pub async fn can_enable_boards(
    state: State<'_, AppState>,
    room_id: String,
    level: i64,
    manager_level: Option<i64>,
) -> Result<bool, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let user_id = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?
        .to_string();
    let content = power_levels_object(&room).await?;
    Ok(can_grant_board_event(
        &content,
        &user_id,
        level,
        manager_level.unwrap_or(DEFAULT_MANAGER_LEVEL),
    ))
}

/// Whether this user could actually perform the `enable_boards` rewrite.
///
/// TWO checks, per the room-version authorization rules. Permission to send
/// `m.room.power_levels` is necessary but not sufficient: changing an `events` entry
/// also requires that BOTH its current and new values are within the sender's level.
/// A room with the board event at 100 rejects a PL50 caller lowering it to 0, even
/// though that caller may send the containing event.
pub fn can_grant_board_event(
    content: &Map<String, Value>,
    user_id: &str,
    level: i64,
    manager_level: i64,
) -> bool {
    let mine = own_level_for(content, user_id);
    if mine < required_level_for(content, POWER_LEVELS_EVENT) {
        return false;
    }
    let current_of = |event_type: &str| {
        content
            .get("events")
            .and_then(Value::as_object)
            .and_then(|events| events.get(event_type))
            .and_then(Value::as_i64)
    };
    for event_type in BOARD_EVENT_TYPES {
        if current_of(event_type).is_some_and(|current| current > mine) {
            return false;
        }
    }
    // The ceremony overrides ship in the same enable write, under the same
    // rule — current AND new value within the sender's level — so a yes here
    // must cover them too, or the button passes its check and the homeserver
    // rejects the write.
    for (event_type, value) in ceremony_overrides(manager_level) {
        if current_of(event_type).is_some_and(|current| current > mine) {
            return false;
        }
        if value > mine {
            return false;
        }
    }
    level <= mine
}

/// Grant `us.teambespin.chat.board` to the default user level.
///
/// Read-modify-write: `m.room.power_levels` carries the room's whole moderation model,
/// so the existing event is merged into rather than reconstructed. Rebuilding it would
/// drop `users`, `redact` and every ban/kick threshold along with them.
#[tauri::command]
pub async fn enable_boards(
    state: State<'_, AppState>,
    room_id: String,
    level: i64,
    manager_level: Option<i64>,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let content = power_levels_object(&room).await?;
    let next = with_boards_enabled(
        &content,
        level,
        manager_level.unwrap_or(DEFAULT_MANAGER_LEVEL),
    );
    room.send_state_event_raw(POWER_LEVELS_EVENT, "", Value::Object(next))
        .await
        .map_err(|e| opaque("ServerError", "enable boards", e))?;
    Ok(())
}

/// Where the board sync relay lives. Configuration, because the relay is deployed
/// alongside the web app rather than at a location this build can derive: the
/// homeserver's origin is a different service, and guessing it would send a
/// credential to whatever answers there.
const JAM_SYNC_URL_ENV: &str = "CHAT_JAM_SYNC_URL";
/// The design gateway's base URL (its same-origin prefix on the deployment, e.g.
/// `https://chat.agency.gov/design-assets`). The mint endpoint hangs off it at
/// `/design/ticket`. Read from the environment for the same reason the relay is:
/// the desktop webview's origin is the shell, not the deployment.
const DESIGN_GATEWAY_URL_ENV: &str = "CHAT_DESIGN_GATEWAY_URL";

/// Normalise the shell's relay configuration: a set-but-blank variable is unset.
///
/// Shared by the mint and `board_sync_url` so the two cannot disagree about
/// whether a relay is configured — a mint that works while the socket reports
/// "none" (or the reverse) would present as a board that half-opens.
fn sync_url_from(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Where this machine's board sync socket connects, or `None` when no relay is
/// configured. Read from the shell's environment because the desktop webview's
/// page origin is the shell, not a deployment — the web build derives this from
/// `location`, and here there is no location worth deriving from.
///
/// Carries NO credential in either direction: the URL is the answer, the
/// ticket (minted separately, token held in Rust) is the credential.
#[tauri::command]
pub fn board_sync_url() -> Option<String> {
    sync_url_from(std::env::var(JAM_SYNC_URL_ENV).ok())
}

/// The scope half of a board id — the room whose access control applies.
///
/// Mirrors `board-identity`'s `scopeOf`, including its refusals: a second
/// separator makes the boundary ambiguous, and picking one would be picking which
/// room governs the board. Duplicated rather than shared because this process
/// cannot import TypeScript; the shared surface is the GRAMMAR, and both sides
/// have tests that pin the same cases.
fn scope_of(board_id: &str) -> Option<&str> {
    let at = board_id.find('|')?;
    if at == 0 || at == board_id.len() - 1 {
        return None;
    }
    let (scope, rest) = board_id.split_at(at);
    if rest[1..].contains('|') {
        return None;
    }
    Some(scope)
}

/// One HTTP exchange with the relay, and everything the caller may observe of it.
///
/// A struct rather than a `reqwest::Response` so the request can be inspected and
/// the reply stated. The token is a field here for one reason: a test has to be
/// able to check that it does not come back.
#[derive(Debug)]
pub(crate) struct TicketRequest {
    pub url: String,
    pub bearer: String,
    pub body: Value,
}

#[derive(Debug)]
pub(crate) struct TicketReply {
    pub status: u16,
    pub body: Value,
}

/// Build a reply, reading the body ONLY for a success.
///
/// A refusal is decided by its status alone, so reading an error body first means a
/// relay that answers 403 and then stalls its body delays — or never delivers — a
/// refusal already fully determined. 401, 403, 410 and every 5xx are answered from
/// the status line.
///
/// `read_body` is a thunk rather than a value so "never consumed" is a fact a test
/// can OBSERVE. Keeping this rule inside the transport closure put it on the side of
/// the seam that tests replace, which turned ordinary production logic into an
/// untestable claim — the seam was one level too high.
pub(crate) async fn reply_from<F, Fut>(status: u16, read_body: F) -> TicketReply
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Value>,
{
    let body = if (200..300).contains(&status) {
        read_body().await
    } else {
        Value::Null
    };
    TicketReply { status, body }
}

/// Mint a ticket over an INJECTED exchange.
///
/// Split from the command so the confidentiality rule below is asserted rather
/// than argued. The command's `String` return type proves nothing on its own — a
/// string can contain anything, including the access token the desktop build keeps
/// in Rust precisely so the web bundle cannot reach it. Difficulty testing that was
/// evidence this boundary needed a seam.
///
/// `send` returns `Err` for a transport failure; a relay that answered with a
/// status, any status, is a `TicketReply`.
pub(crate) async fn mint_ticket<F, Fut>(
    base: &str,
    token: &str,
    board_id: &str,
    send: F,
) -> Result<String, AppError>
where
    F: FnOnce(TicketRequest) -> Fut,
    Fut: std::future::Future<Output = Result<TicketReply, String>>,
{
    // Parsed before anything else: an id whose scope cannot be determined never
    // reaches the network.
    if scope_of(board_id).is_none() {
        return Err(AppError::of("InvalidInput", "Not a board id"));
    }

    let request = TicketRequest {
        url: format!("{}/ticket", base.trim_end_matches('/')),
        // In a HEADER, never the URL: query strings are logged by proxies, kept in
        // history and forwarded in `Referer`, and the relay refuses that form.
        bearer: token.to_string(),
        body: serde_json::json!({ "boardId": board_id }),
    };

    let reply = send(request).await.map_err(|detail| {
        opaque(
            "NetworkError",
            "Couldn't reach the board sync service",
            detail,
        )
        .retryable()
    })?;

    match reply.status {
        403 => return Err(AppError::of("Forbidden", "You cannot open that board")),
        401 => {
            return Err(AppError::of(
                "NotAuthenticated",
                "The board sync service rejected the session",
            ))
        }
        410 => return Err(AppError::of("NotFound", "That board was deleted")),
        _ => {}
    }
    if !(200..300).contains(&reply.status) {
        // Includes the relay's own 503 for a homeserver it could not reach.
        let message = format!("Board sync service returned {}", reply.status);
        return Err(AppError::of("NetworkError", message).retryable());
    }

    let ticket = reply
        .body
        .get("ticket")
        .and_then(Value::as_str)
        .unwrap_or("");
    if ticket.is_empty() {
        return Err(
            AppError::of("NetworkError", "Board sync service returned no ticket").retryable(),
        );
    }

    // The ticket crosses back into the web bundle, so ANYTHING embedded in it
    // crosses too. A relay that echoed the access token — misconfigured, or
    // replaced — would hand the desktop's one privileged secret to the layer this
    // whole arrangement keeps it away from. Refused rather than returned: there is
    // no legitimate reason for a signed ticket to contain the credential that
    // bought it, and the check costs a substring search per connection.
    if ticket.contains(token) {
        return Err(AppError::of(
            "ServerError",
            "The board sync service echoed the session credential",
        ));
    }

    Ok(ticket.to_string())
}

/// Mint a board sync ticket using the NATIVELY-held access token.
///
/// The desktop build keeps that token in Rust so the web bundle cannot reach it.
/// Minting in TypeScript would mean handing it out, spending that property to save
/// duplicating this function — so the request is made here and only the ticket
/// crosses back.
///
/// A refusal and an unreachable relay stay distinguishable, because the caller acts
/// on them differently: `Forbidden` is final, `NetworkError` is retried by the next
/// reconnect. `NotFound` for a deleted board is terminal too — retrying it forever
/// would present a deletion as a service fault.
#[tauri::command]
pub async fn mint_board_sync_ticket(
    state: State<'_, AppState>,
    board_id: String,
) -> Result<String, AppError> {
    // FIRST, before configuration or session state. A malformed id is malformed
    // whatever else is true, and the other layers refuse it without consulting
    // anything — so deferring this would answer `Unsupported` on a machine with no
    // relay configured, and `NotAuthenticated` when signed out, for the same input
    // that web calls `InvalidInput`. `mint_ticket` checks again because it is the
    // seam's own guarantee and is called directly.
    if scope_of(&board_id).is_none() {
        return Err(AppError::of("InvalidInput", "Not a board id"));
    }

    let base = sync_url_from(std::env::var(JAM_SYNC_URL_ENV).ok())
        .ok_or_else(|| AppError::of("Unsupported", "No board sync service is configured"))?;

    let client = state.require_client().await?;
    let token = client
        .access_token()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;

    mint_ticket(&base, &token, &board_id, |request| async move {
        let res = reqwest::Client::new()
            .post(&request.url)
            .bearer_auth(&request.bearer)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(serde_json::to_vec(&request.body).unwrap_or_default())
            .send()
            .await
            .map_err(|err| err.to_string())?;
        let status = res.status().as_u16();
        // WHETHER to read is `reply_from`'s decision, and tested there. All that is
        // left here is the read itself: a body that is not JSON becomes `Null`,
        // which reads as "no ticket" below — the same answer as an empty one, and
        // the caller retries either way.
        Ok(reply_from(status, || async {
            res.json::<Value>().await.unwrap_or(Value::Null)
        })
        .await)
    })
    .await
}

/// The design mint's answer, serialized to the shape the web `DesignTicket` reads:
/// `{ ticket, expiresAt, target: { fileId, pageId, teamId } }`.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesignTargetDto {
    pub file_id: String,
    pub page_id: String,
    pub team_id: String,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesignTicketDto {
    pub ticket: String,
    pub expires_at: i64,
    pub target: DesignTargetDto,
}

/// Mint a DESIGN ticket over an INJECTED exchange — the design sibling of
/// `mint_ticket`, split from the command for the same reason: the confidentiality
/// rule (the ticket must not carry the access token back) is asserted rather than
/// argued, and the parse is tested without a network.
///
/// Unlike the jam ticket, the design mint returns a STRUCTURE — the editor cannot
/// open without the server-derived file/page/team — so an answer missing any of
/// those is refused, retryably, like a missing ticket.
pub(crate) async fn mint_design_ticket_over<F, Fut>(
    base: &str,
    token: &str,
    board_id: &str,
    send: F,
) -> Result<DesignTicketDto, AppError>
where
    F: FnOnce(TicketRequest) -> Fut,
    Fut: std::future::Future<Output = Result<TicketReply, String>>,
{
    if scope_of(board_id).is_none() {
        return Err(AppError::of("InvalidInput", "Not a board id"));
    }

    let request = TicketRequest {
        url: format!("{}/design/ticket", base.trim_end_matches('/')),
        bearer: token.to_string(),
        body: serde_json::json!({ "boardId": board_id }),
    };

    let reply = send(request).await.map_err(|detail| {
        opaque("NetworkError", "Couldn't reach the design service", detail).retryable()
    })?;

    match reply.status {
        403 => return Err(AppError::of("Forbidden", "You cannot open that board")),
        401 => {
            return Err(AppError::of(
                "NotAuthenticated",
                "The design service rejected the session",
            ))
        }
        _ => {}
    }
    if !(200..300).contains(&reply.status) {
        let message = format!("Design service returned {}", reply.status);
        return Err(AppError::of("NetworkError", message).retryable());
    }

    let str_field = |parent: &Value, key: &str| -> Option<String> {
        parent
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let target = reply.body.get("target").cloned().unwrap_or(Value::Null);
    let ticket = str_field(&reply.body, "ticket");
    let expires_at = reply.body.get("expiresAt").and_then(Value::as_i64);
    let file_id = str_field(&target, "fileId");
    let page_id = str_field(&target, "pageId");
    let team_id = str_field(&target, "teamId");

    match (ticket, expires_at, file_id, page_id, team_id) {
        (Some(ticket), Some(expires_at), Some(file_id), Some(page_id), Some(team_id)) => {
            // The ticket crosses back into the web bundle, so anything embedded in
            // it crosses too — refuse a mint that echoed the desktop's access token.
            if ticket.contains(token) {
                return Err(AppError::of(
                    "ServerError",
                    "The design service echoed the session credential",
                ));
            }
            Ok(DesignTicketDto {
                ticket,
                expires_at,
                target: DesignTargetDto {
                    file_id,
                    page_id,
                    team_id,
                },
            })
        }
        _ => Err(AppError::of(
            "NetworkError",
            "Design service returned an incomplete ticket",
        )
        .retryable()),
    }
}

/// Mint a design-board ticket using the NATIVELY-held access token — the design
/// sibling of `mint_board_sync_ticket`. The token stays in Rust; only the ticket
/// and its (non-secret) target cross back.
#[tauri::command]
pub async fn mint_design_ticket(
    state: State<'_, AppState>,
    board_id: String,
) -> Result<DesignTicketDto, AppError> {
    if scope_of(&board_id).is_none() {
        return Err(AppError::of("InvalidInput", "Not a board id"));
    }

    let base = sync_url_from(std::env::var(DESIGN_GATEWAY_URL_ENV).ok())
        .ok_or_else(|| AppError::of("Unsupported", "No design service is configured"))?;

    let client = state.require_client().await?;
    let token = client
        .access_token()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;

    mint_design_ticket_over(&base, &token, &board_id, |request| async move {
        let res = reqwest::Client::new()
            .post(&request.url)
            .bearer_auth(&request.bearer)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(serde_json::to_vec(&request.body).unwrap_or_default())
            .send()
            .await
            .map_err(|err| err.to_string())?;
        let status = res.status().as_u16();
        Ok(reply_from(status, || async {
            res.json::<Value>().await.unwrap_or(Value::Null)
        })
        .await)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dto::BoardPointDto;
    use crate::dto::{BoardKindDto, BoardLifecycleDto, BoardPurposeDto};
    use serde_json::json;

    fn obj(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap_or_default()
    }

    #[test]
    fn sync_url_reads_a_configured_relay_and_trims_it() {
        assert_eq!(
            sync_url_from(Some("  wss://relay.agency.gov/jam-sync ".into())),
            Some("wss://relay.agency.gov/jam-sync".into())
        );
    }

    #[test]
    fn sync_url_treats_blank_as_unconfigured() {
        // A set-but-blank variable is how a template deploys with the value
        // left unfilled; "configured as nothing" must read as "not configured",
        // for the mint and the socket alike — they share this normalisation.
        assert_eq!(sync_url_from(None), None);
        assert_eq!(sync_url_from(Some(String::new())), None);
        assert_eq!(sync_url_from(Some("   ".into())), None);
    }

    const TOKEN: &str = "syt_YWxpY2U_averyrealaccesstoken_1a2b3c";
    const BOARD: &str = "!room:agency.gov|abc";

    /// Answer with whatever the relay is pretending to be, capturing the request.
    async fn mint_against(
        status: u16,
        body: Value,
        seen: &std::cell::RefCell<Option<TicketRequest>>,
    ) -> Result<String, AppError> {
        mint_ticket("https://relay.agency.gov", TOKEN, BOARD, |request| async {
            *seen.borrow_mut() = Some(request);
            Ok(TicketReply { status, body })
        })
        .await
    }

    #[tokio::test]
    async fn a_ticket_is_minted_without_returning_the_token() {
        // The `String` return type proves nothing by itself — a string can contain
        // anything. This is the assertion behind the claim that the desktop's
        // access token stays in Rust.
        let seen = std::cell::RefCell::new(None);
        let ticket = mint_against(200, json!({ "ticket": "opaque.signed.value" }), &seen)
            .await
            .expect("minted");
        assert!(!ticket.contains(TOKEN));
        assert_ne!(ticket, TOKEN);
    }

    #[tokio::test]
    async fn the_token_travels_in_a_header_and_not_the_url() {
        // A query parameter would be logged by proxies, kept in history and
        // forwarded in `Referer`.
        let seen = std::cell::RefCell::new(None);
        mint_against(200, json!({ "ticket": "t" }), &seen)
            .await
            .expect("minted");
        let request = seen.borrow();
        let request = request.as_ref().expect("sent");
        assert_eq!(request.url, "https://relay.agency.gov/ticket");
        assert!(!request.url.contains(TOKEN));
        assert!(!request.body.to_string().contains(TOKEN));
        assert_eq!(request.bearer, TOKEN);
        assert_eq!(request.body, json!({ "boardId": BOARD }));
    }

    #[tokio::test]
    async fn a_relay_that_echoes_the_token_is_refused() {
        // The ticket crosses into the web bundle, so anything embedded in it
        // crosses too — a misconfigured or replaced relay must not be able to
        // launder the credential back through the ticket field.
        let seen = std::cell::RefCell::new(None);
        for echoed in [
            TOKEN.to_string(),
            format!("prefix.{TOKEN}"),
            format!("{TOKEN}.suffix"),
        ] {
            let error = mint_against(200, json!({ "ticket": echoed }), &seen)
                .await
                .expect_err("refused");
            assert_eq!(error.code, "ServerError");
            assert!(!error.message.contains(TOKEN));
        }
    }

    // ---- design ticket ----

    async fn design_mint_against(
        status: u16,
        body: Value,
        seen: &std::cell::RefCell<Option<TicketRequest>>,
    ) -> Result<DesignTicketDto, AppError> {
        mint_design_ticket_over(
            "https://chat.agency.gov/design-assets",
            TOKEN,
            BOARD,
            |request| async {
                *seen.borrow_mut() = Some(request);
                Ok(TicketReply { status, body })
            },
        )
        .await
    }

    fn granted_design_body() -> Value {
        json!({
            "ticket": "opaque.signed.value",
            "expiresAt": 2_000_000_000_000i64,
            "target": { "fileId": "f-1", "pageId": "pg-1", "teamId": "tm-1" }
        })
    }

    #[tokio::test]
    async fn a_design_ticket_carries_the_target_without_returning_the_token() {
        let seen = std::cell::RefCell::new(None);
        let minted = design_mint_against(200, granted_design_body(), &seen)
            .await
            .expect("minted");
        assert_eq!(minted.ticket, "opaque.signed.value");
        assert_eq!(minted.expires_at, 2_000_000_000_000);
        assert_eq!(
            minted.target,
            DesignTargetDto {
                file_id: "f-1".into(),
                page_id: "pg-1".into(),
                team_id: "tm-1".into(),
            }
        );
        assert!(!minted.ticket.contains(TOKEN));
        // Minted at the gateway's design endpoint, token in the header.
        let request = seen.borrow();
        let request = request.as_ref().expect("sent");
        assert_eq!(
            request.url,
            "https://chat.agency.gov/design-assets/design/ticket"
        );
        assert_eq!(request.bearer, TOKEN);
        assert_eq!(request.body, json!({ "boardId": BOARD }));
    }

    #[tokio::test]
    async fn a_design_mint_missing_the_target_is_refused() {
        // The editor cannot open without the server-derived target, so a ticket
        // without one is as useless as no ticket — refused, retryably.
        let seen = std::cell::RefCell::new(None);
        let error = design_mint_against(200, json!({ "ticket": "t", "expiresAt": 1 }), &seen)
            .await
            .expect_err("refused");
        assert_eq!(error.code, "NetworkError");
    }

    #[tokio::test]
    async fn a_design_relay_that_echoes_the_token_is_refused() {
        let seen = std::cell::RefCell::new(None);
        let body = json!({
            "ticket": format!("prefix.{TOKEN}"),
            "expiresAt": 1,
            "target": { "fileId": "f", "pageId": "p", "teamId": "t" }
        });
        let error = design_mint_against(200, body, &seen)
            .await
            .expect_err("refused");
        assert_eq!(error.code, "ServerError");
        assert!(!error.message.contains(TOKEN));
    }

    #[tokio::test]
    async fn a_design_refusal_is_a_terminal_permission_error() {
        let seen = std::cell::RefCell::new(None);
        let error = design_mint_against(403, Value::Null, &seen)
            .await
            .expect_err("refused");
        assert_eq!(error.code, "Forbidden");
    }

    #[tokio::test]
    async fn an_error_body_is_never_consumed() {
        // A refusal is fully determined by its status, so a relay that answers 403
        // and then stalls its body must not be waited on. Observed rather than
        // reasoned about: the thunk records whether anything asked for the body.
        for status in [401u16, 403, 410, 500, 502, 503, 504] {
            let read = std::cell::Cell::new(false);
            let reply = reply_from(status, || {
                read.set(true);
                async { json!({ "error": "should not be read" }) }
            })
            .await;
            assert!(!read.get(), "status {status} consumed its body");
            assert_eq!(reply.body, Value::Null);
            assert_eq!(reply.status, status);
        }
    }

    #[tokio::test]
    async fn a_successful_body_is_read() {
        // The other half: a rule that never read anything would pass the case above
        // and break every mint.
        let read = std::cell::Cell::new(false);
        let reply = reply_from(200, || {
            read.set(true);
            async { json!({ "ticket": "t" }) }
        })
        .await;
        assert!(read.get());
        assert_eq!(reply.body, json!({ "ticket": "t" }));
    }

    #[tokio::test]
    async fn a_refusal_and_an_outage_are_different_answers() {
        let seen = std::cell::RefCell::new(None);
        for (status, code, recoverable) in [
            (403u16, "Forbidden", false),
            (401, "NotAuthenticated", false),
            (410, "NotFound", false),
            (500, "NetworkError", true),
            (503, "NetworkError", true),
        ] {
            let error = mint_against(status, json!({}), &seen)
                .await
                .expect_err("refused");
            assert_eq!(error.code, code, "status {status}");
            assert_eq!(error.recoverable, recoverable, "status {status}");
        }
    }

    #[tokio::test]
    async fn a_transport_failure_is_retryable() {
        let error = mint_ticket("https://relay.agency.gov", TOKEN, BOARD, |_| async {
            Err("connection refused".to_string())
        })
        .await
        .expect_err("failed");
        assert_eq!(error.code, "NetworkError");
        assert!(error.recoverable);
        // Opaque to the UI: the detail is logged, not surfaced.
        assert!(!error.message.contains("connection refused"));
    }

    #[tokio::test]
    async fn a_reply_without_a_ticket_is_not_one() {
        let seen = std::cell::RefCell::new(None);
        for body in [
            json!({}),
            json!({ "ticket": "" }),
            json!({ "ticket": 7 }),
            Value::Null,
        ] {
            let error = mint_against(200, body, &seen).await.expect_err("refused");
            assert_eq!(error.code, "NetworkError");
            assert!(error.recoverable);
        }
    }

    #[tokio::test]
    async fn an_unparseable_board_id_never_reaches_the_network() {
        for bad in [
            "no-separator",
            "|abc",
            "!r:agency.gov|",
            "!r:agency.gov|a|b",
            "",
        ] {
            let mut sent = false;
            let error = mint_ticket("https://relay.agency.gov", TOKEN, bad, |_| {
                sent = true;
                async {
                    Ok(TicketReply {
                        status: 200,
                        body: json!({ "ticket": "t" }),
                    })
                }
            })
            .await
            .expect_err("refused");
            assert_eq!(error.code, "InvalidInput");
            assert!(!sent, "{bad} reached the relay");
        }
    }

    /// Both platforms must classify a relay outage the same way: a caller cannot
    /// branch on which one it is running on, and `AppError::of` defaults
    /// `recoverable` to false — right for a refusal, wrong for an outage.
    #[test]
    fn a_relay_outage_is_retryable_and_a_refusal_is_not() {
        assert!(AppError::of("NetworkError", "down").retryable().recoverable);
        assert!(!AppError::of("Forbidden", "no").recoverable);
        assert!(!AppError::of("NotFound", "deleted").recoverable);
    }

    /// The same cases `board-identity`'s tests pin, because a parser that
    /// disagrees with the builder returns a wrong-but-plausible room — and the
    /// room is what grades the board.
    #[test]
    fn scope_of_accepts_only_what_the_builder_produces() {
        assert_eq!(scope_of("!room:agency.gov|abc"), Some("!room:agency.gov"));
        assert_eq!(scope_of("no-separator"), None);
        assert_eq!(scope_of("|abc"), None);
        assert_eq!(scope_of("!room:agency.gov|"), None);
        // Ambiguous: choosing a boundary is choosing which room governs the board.
        assert_eq!(scope_of("!room:agency.gov|a|b"), None);
        assert_eq!(scope_of(""), None);
    }

    #[test]
    fn absent_event_type_requires_state_default_not_zero() {
        let content = obj(json!({ "users_default": 0, "state_default": 50, "events": {} }));
        assert_eq!(required_level_for(&content, BOARD_STATE_EVENT_TYPE), 50);
    }

    #[test]
    fn absent_state_default_falls_back_to_fifty() {
        let content = obj(json!({ "users_default": 0 }));
        assert_eq!(required_level_for(&content, BOARD_STATE_EVENT_TYPE), 50);
    }

    #[test]
    fn an_explicit_grant_wins_over_state_default() {
        let content = obj(json!({
            "state_default": 50,
            "events": { BOARD_STATE_EVENT_TYPE: 0 },
        }));
        assert_eq!(required_level_for(&content, BOARD_STATE_EVENT_TYPE), 0);
    }

    #[test]
    fn enabling_preserves_every_other_key() {
        let content = obj(json!({
            "users_default": 0,
            "state_default": 50,
            "users": { "@alice:example.org": 100 },
            "redact": 50,
            "ban": 50,
            "events": { "m.room.name": 50 },
        }));
        let next = with_boards_enabled(&content, 0, 50);
        // Rebuilding rather than merging would drop moderation room-wide.
        assert_eq!(next.get("users"), content.get("users"));
        assert_eq!(next.get("redact"), content.get("redact"));
        assert_eq!(next.get("ban"), content.get("ban"));
        let events = next.get("events").and_then(Value::as_object).unwrap();
        assert_eq!(events.get("m.room.name"), Some(&Value::from(50)));
        assert_eq!(events.get(BOARD_STATE_EVENT_TYPE), Some(&Value::from(0)));
    }

    #[test]
    fn enabling_then_checking_reports_enabled() {
        let content = obj(json!({ "users_default": 0, "state_default": 50 }));
        assert!(required_level_for(&content, BOARD_STATE_EVENT_TYPE) > users_default_for(&content));
        let next = with_boards_enabled(&content, 0, 50);
        assert!(required_level_for(&next, BOARD_STATE_EVENT_TYPE) <= users_default_for(&next));
    }

    #[test]
    fn a_bogus_kind_or_lifecycle_is_rejected() {
        // Matches the TS parser: any member may write this event once a room
        // opts in, so an unknown variant must not reach the catalogue.
        let good = json!({
            "kind": "jam", "title": "Kickoff", "lifecycle": "active",
            "createdBy": "@a:example.org", "createdAt": 0, "updatedAt": 0
        });
        assert!(serde_json::from_value::<BoardEventContentDto>(good.clone()).is_ok());

        for bad in [
            json!({ "kind": "bogus", "title": "x", "lifecycle": "active",
                    "createdBy": "@a:e.org", "createdAt": 0, "updatedAt": 0 }),
            json!({ "kind": "jam", "title": "x", "lifecycle": "whatever",
                    "createdBy": "@a:e.org", "createdAt": 0, "updatedAt": 0 }),
            json!({ "kind": "jam", "title": "x", "lifecycle": "active", "createdAt": 0 }),
            json!("not-an-object"),
        ] {
            assert!(serde_json::from_value::<BoardEventContentDto>(bad).is_err());
        }
    }

    #[test]
    fn enabling_requires_the_rooms_own_power_levels_threshold() {
        // A room that raised the bar for rewriting power levels: a PL50 user
        // must NOT be offered the action, which a hardcoded 50 would allow.
        let content = obj(json!({
            "users_default": 0,
            "state_default": 50,
            "users": { "@mod:example.org": 50, "@admin:example.org": 100 },
            "events": { POWER_LEVELS_EVENT: 100 },
        }));
        assert_eq!(required_level_for(&content, POWER_LEVELS_EVENT), 100);
        assert!(own_level_for(&content, "@mod:example.org") < 100);
        assert!(own_level_for(&content, "@admin:example.org") >= 100);
        // And an unlisted user falls back to users_default, not to zero by luck.
        assert_eq!(own_level_for(&content, "@nobody:example.org"), 0);
    }

    #[test]
    fn sending_power_levels_is_not_enough_to_lower_a_higher_board_entry() {
        // The caller may send m.room.power_levels (50 >= 50) but the board entry
        // currently sits at 100, above their level — the homeserver rejects the
        // change, so no "Enable boards" action should be offered.
        let locked = obj(json!({
            "users_default": 0,
            "state_default": 50,
            "users": { "@mod:example.org": 50 },
            "events": { POWER_LEVELS_EVENT: 50, BOARD_STATE_EVENT_TYPE: 100 },
        }));
        assert!(
            own_level_for(&locked, "@mod:example.org")
                >= required_level_for(&locked, POWER_LEVELS_EVENT)
        );
        assert!(!can_grant_board_event(&locked, "@mod:example.org", 0, 50));

        // An admin above the current value can.
        let admin = obj(json!({
            "users_default": 0,
            "state_default": 50,
            "users": { "@admin:example.org": 100 },
            "events": { POWER_LEVELS_EVENT: 50, BOARD_STATE_EVENT_TYPE: 100 },
        }));
        assert!(can_grant_board_event(&admin, "@admin:example.org", 0, 50));
    }

    #[test]
    fn a_new_board_entry_is_bounded_by_users_default() {
        // Nothing to compare against when the entry is absent, so only the NEW
        // value matters — and it is users_default, which cannot exceed a
        // sender who is already at or above it.
        let content = obj(json!({
            "users_default": 0,
            "state_default": 50,
            "users": { "@mod:example.org": 50 },
        }));
        assert!(can_grant_board_event(&content, "@mod:example.org", 0, 50));
        // A PL0 member cannot send m.room.power_levels at all.
        assert!(!can_grant_board_event(
            &content,
            "@nobody:example.org",
            0,
            50
        ));
    }

    #[test]
    fn power_levels_rewrite_falls_back_to_state_default() {
        let content = obj(json!({ "users_default": 0, "state_default": 100 }));
        // No explicit entry for m.room.power_levels: state_default governs.
        assert_eq!(required_level_for(&content, POWER_LEVELS_EVENT), 100);
    }

    #[test]
    fn a_fresh_room_is_not_provisioned_even_at_the_default_state_level() {
        // Both entries are absent and `state_default` is 50. A fallback-based
        // check would call this "already enabled" for a level-50 policy.
        let fresh = obj(json!({ "users_default": 0, "state_default": 50 }));
        assert!(!provisioned_for_boards(&fresh, 50, 50));
        assert!(!provisioned_for_boards(&fresh, 0, 50));

        let next = with_boards_enabled(&fresh, 50, 50);
        assert!(provisioned_for_boards(&next, 50, 50));
    }

    #[test]
    fn a_pre_ceremony_room_reads_as_needing_setup_again() {
        // Provisioned by a release predating the ceremony overrides: board
        // entries present, ceremony entries absent. "Enabled" now includes
        // them, and the re-offered enable action is the migration — without
        // this the room keeps its Retro surface while every ordinary
        // member's vote is refused, and no path ever repairs it.
        let content = obj(json!({
            "users_default": 0,
            "state_default": 50,
            "events": { BOARD_STATE_EVENT_TYPE: 0, BOARD_THUMBNAIL_EVENT_TYPE: 0 },
        }));
        assert!(!provisioned_for_boards(&content, 0, 50));

        let next = with_boards_enabled(&content, 0, 50);
        assert!(provisioned_for_boards(&next, 0, 50));
        // And under a DIFFERENT manager threshold it reads as needing setup
        // again too — the entries encode the deployment's policy.
        assert!(!provisioned_for_boards(&next, 0, 75));
    }

    #[test]
    fn enabling_writes_the_ceremony_entries_at_the_managers_threshold() {
        let fresh = obj(json!({ "users_default": 0, "state_default": 50 }));
        let next = with_boards_enabled(&fresh, 0, 75);
        let events = next.get("events").and_then(Value::as_object).unwrap();
        // Any participant writes their own ballot; session control stays with
        // the facilitator, matching canManage.
        assert_eq!(events.get(CEREMONY_VOTE_EVENT_TYPE), Some(&Value::from(0)));
        assert_eq!(
            events.get(CEREMONY_STATE_EVENT_TYPE),
            Some(&Value::from(75))
        );
    }

    #[test]
    fn granting_covers_the_ceremony_entries_under_the_same_rule() {
        // The NEW ceremony value must be within the sender's level: a PL50
        // moderator cannot write a 75 session threshold, and offering the
        // action would have the homeserver reject the write.
        let content = obj(json!({
            "users_default": 0,
            "state_default": 50,
            "users": { "@mod:example.org": 50 },
        }));
        assert!(can_grant_board_event(&content, "@mod:example.org", 0, 50));
        assert!(!can_grant_board_event(&content, "@mod:example.org", 0, 75));

        // A ceremony entry already sitting ABOVE the sender locks the room
        // exactly as a locked board entry does.
        let locked = obj(json!({
            "users_default": 0,
            "state_default": 50,
            "users": { "@mod:example.org": 50 },
            "events": { POWER_LEVELS_EVENT: 50, CEREMONY_STATE_EVENT_TYPE: 100 },
        }));
        assert!(!can_grant_board_event(&locked, "@mod:example.org", 0, 50));
    }

    #[test]
    fn provisioning_covers_both_board_event_types() {
        let content = obj(json!({ "users_default": 0, "state_default": 50, "events": {} }));
        assert!(!provisioned_for_boards(&content, 0, 50));

        let next = with_boards_enabled(&content, 0, 50);
        // A room provisioned for only the catalogue entry lets a member create
        // a board and then refuses their thumbnail with a 403.
        assert!(provisioned_for_boards(&next, 0, 50));
        let events = next.get("events").and_then(Value::as_object).unwrap();
        assert_eq!(events.get(BOARD_STATE_EVENT_TYPE), Some(&Value::from(0)));
        assert_eq!(
            events.get(BOARD_THUMBNAIL_EVENT_TYPE),
            Some(&Value::from(0))
        );
    }

    #[test]
    fn provisioning_uses_the_deployments_threshold_not_users_default() {
        // A read-mostly deployment: editing needs PL 50 even though ordinary
        // members sit at 0. Provisioning at users_default would let any member
        // write board state from another Matrix client.
        let content = obj(json!({ "users_default": 0, "state_default": 50 }));
        let next = with_boards_enabled(&content, 50, 50);
        let events = next.get("events").and_then(Value::as_object).unwrap();
        assert_eq!(events.get(BOARD_STATE_EVENT_TYPE), Some(&Value::from(50)));
        assert!(provisioned_for_boards(&next, 50, 50));
        assert!(!provisioned_for_boards(&next, 0, 50));
    }

    #[test]
    fn blank_and_whitespace_board_ids_are_invalid() {
        assert!(is_valid_board_id("board-1"));
        for blank in ["", "   ", "\t", "\n"] {
            assert!(
                !is_valid_board_id(blank),
                "expected {blank:?} to be rejected"
            );
        }
    }

    #[test]
    fn fractional_and_out_of_range_timestamps_are_rejected() {
        // The TS parser accepts only safe integers precisely so this domain
        // matches: a fractional timestamp must not appear on web and vanish here.
        let base = |created: Value| {
            json!({
                "kind": "jam", "title": "x", "lifecycle": "active",
                "createdBy": "@a:e.org", "createdAt": created, "updatedAt": 0
            })
        };
        assert!(serde_json::from_value::<BoardEventContentDto>(base(json!(0))).is_ok());
        assert!(serde_json::from_value::<BoardEventContentDto>(base(json!(1.5))).is_err());

        // 2^53 - 1: the largest integer JavaScript round-trips exactly.
        assert!(serde_json::from_value::<BoardEventContentDto>(base(json!(
            9_007_199_254_740_991i64
        )))
        .is_ok());
        // 2^53: the FIRST unsafe one. `i64` accepts it happily, which is the
        // whole point — without explicit bounds the domains diverge here and
        // nowhere earlier, so asserting only that the max is accepted proves
        // nothing about the boundary.
        assert!(serde_json::from_value::<BoardEventContentDto>(base(json!(
            9_007_199_254_740_992i64
        )))
        .is_err());
        assert!(serde_json::from_value::<BoardEventContentDto>(base(json!(
            -9_007_199_254_740_992i64
        )))
        .is_err());
        assert!(serde_json::from_value::<BoardEventContentDto>(base(json!(
            -9_007_199_254_740_991i64
        )))
        .is_ok());

        // The extremes themselves. `i64::MIN` is the dangerous one: an
        // `abs()`-based check panics on it under overflow checks, and without
        // them wraps back to `i64::MIN` — which is not greater than MAX, so the
        // guard would pass the exact value it exists to reject.
        assert!(serde_json::from_value::<BoardEventContentDto>(base(json!(i64::MIN))).is_err());
        assert!(serde_json::from_value::<BoardEventContentDto>(base(json!(i64::MAX))).is_err());
    }

    #[test]
    fn a_legacy_thumbnail_uri_on_an_entry_is_ignored_not_rejected() {
        // Written before thumbnails moved to their own state event. Rejecting
        // it would make those boards vanish; carrying it would give two sources
        // of truth. serde drops unknown fields, which is exactly right here.
        let legacy = json!({
            "kind": "jam", "title": "Old board", "lifecycle": "active",
            "createdBy": "@a:e.org", "createdAt": 0, "updatedAt": 0,
            "thumbnailUri": "mxc://stale"
        });
        let parsed = serde_json::from_value::<BoardEventContentDto>(legacy).unwrap();
        assert_eq!(parsed.title, "Old board");
        let round_tripped = serde_json::to_value(&parsed).unwrap();
        assert!(round_tripped.get("thumbnailUri").is_none());
    }

    #[test]
    fn kind_and_lifecycle_round_trip_as_camel_case_strings() {
        let dto = BoardEventContentDto {
            kind: BoardKindDto::Design,
            title: "T".into(),
            lifecycle: BoardLifecycleDto::Archived,
            created_by: "@a:e.org".into(),
            created_at: 1,
            updated_at: 2,
            purpose: None,
            session_id: None,
        };
        let value = serde_json::to_value(&dto).unwrap();
        // The TS side sends and expects these exact strings.
        assert_eq!(value.get("kind"), Some(&Value::from("design")));
        assert_eq!(value.get("lifecycle"), Some(&Value::from("archived")));
        // An ordinary board serializes with NO purpose keys at all — the TS
        // filter tests `purpose === undefined`, and a JSON null would dodge it.
        assert!(value.get("purpose").is_none());
        assert!(value.get("sessionId").is_none());
        assert_eq!(
            serde_json::from_value::<BoardEventContentDto>(value).unwrap(),
            dto
        );
    }

    #[test]
    fn a_whole_purpose_tag_round_trips_and_half_a_tag_reads_ordinary() {
        // Mirrors board-parse.test.ts case for case: both platforms must agree
        // on which records are session-owned, or a retro canvas leaks into the
        // desktop's board listings while web hides it — and a desktop rewrite
        // would strip the tag.
        let base = json!({
            "kind": "jam", "title": "Retro 2026-07-31", "lifecycle": "active",
            "createdBy": "@fac:example.org", "createdAt": 0, "updatedAt": 0
        });
        let with = |extra: Value| {
            let mut merged = base.clone();
            merged
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<BoardEventContentDto>(merged).unwrap()
        };

        let whole = with(json!({ "purpose": "retro", "sessionId": "!r:x|retro-s1:s1" }));
        assert_eq!(whole.purpose, Some(BoardPurposeDto::Retro));
        assert_eq!(whole.session_id.as_deref(), Some("!r:x|retro-s1:s1"));
        let round_tripped = serde_json::to_value(&whole).unwrap();
        assert_eq!(round_tripped.get("purpose"), Some(&Value::from("retro")));
        assert_eq!(
            round_tripped.get("sessionId"),
            Some(&Value::from("!r:x|retro-s1:s1"))
        );

        // An UNKNOWN purpose is an ordinary board, not a parse failure —
        // and so is a NON-STRING one: any member can write this event, and a
        // record web still lists must not vanish from desktop over its tag.
        for half in [
            json!({ "purpose": "standup", "sessionId": "s1" }),
            json!({ "purpose": "retro" }),
            json!({ "purpose": "retro", "sessionId": "" }),
            json!({ "sessionId": "s1" }),
            json!({ "purpose": 42, "sessionId": "s1" }),
            json!({ "purpose": "retro", "sessionId": {} }),
        ] {
            let parsed = with(half);
            assert_eq!(parsed.purpose, None);
            assert_eq!(parsed.session_id, None);
        }
    }

    fn wire() -> BoardCommentWireDto {
        BoardCommentWireDto {
            board_id: "b1".to_owned(),
            node_id: "n1".to_owned(),
            body: "does this need a back button?".to_owned(),
            point: None,
            parent_id: None,
            resolves: None,
        }
    }

    /// These mirror `comment-parse.test.ts` case for case. Both platforms must
    /// accept and refuse exactly the same content, or the same Matrix event
    /// appears on one and vanishes on the other.
    #[test]
    fn accepts_a_well_formed_comment() {
        assert!(valid_comment(&wire()));
    }

    /// Mirrors `isValidCommentTimestamp` in `parse.ts`. The order comments are
    /// listed in is built on this number, and it is total only over finite safe
    /// integers — so the two platforms must draw the boundary in the same place
    /// or the same event orders differently on each.
    /// Mirrors the web crawler's token rules case for case. Both platforms must
    /// decide the same way, or the same room reports a whole history on one and
    /// a partial one on the other.
    #[test]
    fn no_token_is_the_start_of_the_history() {
        assert_eq!(read_token(None, Some("t1")).unwrap(), TokenStep::Start);
        assert_eq!(read_token(None, None).unwrap(), TokenStep::Start);
    }

    #[test]
    fn a_new_token_continues_the_walk() {
        assert_eq!(
            read_token(Some("t2".to_owned()), Some("t1")).unwrap(),
            TokenStep::Continue("t2".to_owned())
        );
        assert_eq!(
            read_token(Some("t1".to_owned()), None).unwrap(),
            TokenStep::Continue("t1".to_owned())
        );
    }

    #[test]
    fn a_repeated_token_is_refused_rather_than_read_as_the_start() {
        // Following it fetches the same page forever; reading it as the start
        // declares a discussion whole while older comments sit behind it.
        assert!(read_token(Some("t1".to_owned()), Some("t1")).is_err());
    }

    fn comment_at(event_id: &str, ts: i64) -> BoardCommentEventDto {
        BoardCommentEventDto {
            event_id: event_id.to_owned(),
            sender: "@alice:example.org".to_owned(),
            ts,
            content: BoardCommentContentDto {
                board_id: "b1".to_owned(),
                node_id: "n1".to_owned(),
                body: event_id.to_owned(),
                point: None,
                parent_id: None,
                resolves: None,
            },
        }
    }

    fn window_of(
        comments: Vec<BoardCommentEventDto>,
        next: Option<&str>,
    ) -> crate::state::RoomCommentWindow {
        let mut window = crate::state::RoomCommentWindow {
            complete: next.is_none(),
            next: next.map(str::to_owned),
            ..Default::default()
        };
        for comment in comments {
            window.by_id.insert(comment.event_id.clone(), comment);
        }
        window
    }

    #[test]
    fn a_snapshot_is_ordered_by_timestamp_then_event_id() {
        // Two comments can share a millisecond — Matrix promises nothing about
        // uniqueness — and the board layer marks positions in this order.
        let snapshot = window_snapshot(&window_of(
            vec![
                comment_at("$b", 100),
                comment_at("$a", 100),
                comment_at("$c", 99),
            ],
            None,
        ));
        let ids: Vec<&str> = snapshot
            .comments
            .iter()
            .map(|c| c.event_id.as_str())
            .collect();
        assert_eq!(ids, vec!["$c", "$a", "$b"]);
    }

    #[test]
    fn a_snapshot_reports_reach_from_its_continuation() {
        let whole = window_snapshot(&window_of(vec![comment_at("$a", 1)], None));
        assert!(whole.complete);
        // Nothing to follow, because there is nothing older.
        assert!(!whole.can_extend);

        let partial = window_snapshot(&window_of(vec![comment_at("$a", 1)], Some("t1")));
        assert!(!partial.complete);
        // A continuation is exactly what can be followed — and saying otherwise
        // takes the load-older control away over a live discussion.
        assert!(partial.can_extend);
    }

    #[test]
    fn accepts_only_timestamps_the_comment_order_is_total_over() {
        assert!(valid_comment_timestamp(0));
        assert!(valid_comment_timestamp(1_760_000_000_000));
        assert!(valid_comment_timestamp(MAX_SAFE_TIMESTAMP));

        // Before the epoch: no homeserver stamped this, and it would sort ahead
        // of the room's entire history.
        assert!(!valid_comment_timestamp(-1));
        // Past 2^53-1: distinct here, indistinguishable once web has them.
        assert!(!valid_comment_timestamp(MAX_SAFE_TIMESTAMP + 1));
        assert!(!valid_comment_timestamp(i64::MAX));
    }

    #[test]
    fn requires_a_board_id() {
        let mut c = wire();
        c.board_id = String::new();
        assert!(!valid_comment(&c));
    }

    #[test]
    fn requires_a_body_on_anything_but_a_resolution() {
        let mut c = wire();
        c.body = "   ".to_owned();
        assert!(!valid_comment(&c));
        // A resolution has nothing to say of its own.
        c.resolves = Some("$root".to_owned());
        assert!(valid_comment(&c));
    }

    #[test]
    fn rejects_a_resolution_naming_nothing() {
        let mut c = wire();
        c.resolves = Some(String::new());
        assert!(!valid_comment(&c));
    }

    #[test]
    fn rejects_a_parent_naming_nothing() {
        let mut c = wire();
        c.parent_id = Some(String::new());
        assert!(!valid_comment(&c));
    }

    #[test]
    fn rejects_a_point_that_is_not_finite() {
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let mut c = wire();
            c.point = Some(BoardPointDto { x: bad, y: 0.0 });
            assert!(!valid_comment(&c), "x = {bad}");
            let mut c = wire();
            c.point = Some(BoardPointDto { x: 0.0, y: bad });
            assert!(!valid_comment(&c), "y = {bad}");
        }
    }

    #[test]
    fn keeps_a_well_formed_point() {
        let mut c = wire();
        c.point = Some(BoardPointDto { x: 12.0, y: 34.0 });
        assert!(valid_comment(&c));
    }

    fn raw_event(
        value: Value,
    ) -> matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncTimelineEvent> {
        matrix_sdk::ruma::serde::Raw::new(&value)
            .unwrap()
            .cast_unchecked()
    }

    /// A comment exactly as `/messages` returns it, plus whatever `unsigned`
    /// says about it.
    fn comment_event(unsigned: Value) -> Value {
        json!({
            "type": BOARD_COMMENT_EVENT_TYPE,
            "event_id": "$c",
            "sender": "@alice:example.org",
            "origin_server_ts": 1000,
            // snake_case: the ON-THE-WIRE shape, not the camelCase the webview sees.
            "content": { "board_id": "b1", "node_id": "n1", "body": "hi" },
            "unsigned": unsigned,
        })
    }

    #[test]
    fn a_well_formed_comment_off_the_wire_is_read() {
        let parsed = board_comment_from_raw(&raw_event(comment_event(json!({})))).unwrap();
        assert_eq!(parsed.event_id, "$c");
        assert_eq!(parsed.content.board_id, "b1");
    }

    #[test]
    fn an_already_redacted_comment_is_not_read_back_off_the_wire() {
        // `/messages` returns a redacted event in place rather than omitting
        // it, and no redaction will arrive over sync to take this one back out
        // — the one that removed it happened before this session began. Its
        // content is shown intact here deliberately: relying on the stripped
        // content to fail the parse tests the DTO's required fields, not this.
        let redacted = comment_event(json!({
            "redacted_because": {
                "type": "m.room.redaction",
                "sender": "@alice:example.org",
                "content": {},
            },
        }));
        assert!(board_comment_from_raw(&raw_event(redacted)).is_none());
    }

    #[test]
    fn an_unremarkable_unsigned_block_does_not_hide_a_comment() {
        // `unsigned` carries `age`, transaction ids and relations on perfectly
        // live events. Reading its mere presence as a redaction would empty
        // every board in the deployment.
        for unsigned in [
            json!({ "age": 12_345 }),
            json!({ "transaction_id": "m1" }),
            json!({ "redacted_because": null }),
        ] {
            assert!(
                board_comment_from_raw(&raw_event(comment_event(unsigned.clone()))).is_some(),
                "unsigned {unsigned} must not hide a live comment"
            );
        }
    }
}

/// Board comments in this room, oldest first, read from the loaded timeline.
///
/// Malformed events are DROPPED rather than surfaced: `events_default` is 0, so
/// anyone in the room may send one, and a comment this client cannot read is
/// not worth a placeholder.
/// `/messages` pages walked per "load older" step.
///
/// A page is a batch of timeline events, and in an encrypted room the server
/// cannot pick board comments out of them — so one page of a chatty room may
/// hold none at all. One page per step would offer the reader an empty step for
/// every quiet stretch. Mirrors `PAGES_PER_WINDOW` on the web side.
const PAGES_PER_WINDOW: usize = 5;

/// What a page's continuation token means for the walk.
#[derive(Debug, PartialEq, Eq)]
enum TokenStep {
    /// The server had nothing older to point at: the start of the history.
    Start,
    /// Somewhere older to continue from.
    Continue(String),
}

/// Reads the token a page came back with.
///
/// Split out because it is the whole of the walk's correctness and none of its
/// I/O — and because the web crawler decides the same three ways, so the two
/// have to be checkable side by side.
fn read_token(offered: Option<String>, current: Option<&str>) -> Result<TokenStep, AppError> {
    match offered {
        // NO TOKEN is the only thing that proves the start of the room's
        // history: the server was asked what comes before this page and had
        // nothing to point at.
        None => Ok(TokenStep::Start),
        // The SAME token back proves no progress, which is not the same thing.
        // Following it fetches the same page forever, and reading it as the
        // start would declare a history whole while older comments sit behind a
        // token the server keeps handing back.
        Some(token) if Some(token.as_str()) == current => Err(AppError::of(
            "ServerError",
            "The homeserver repeated a pagination token for this room's comments",
        )),
        Some(token) => Ok(TokenStep::Continue(token)),
    }
}

/// A held window as the board layer reads it.
fn window_snapshot(window: &crate::state::RoomCommentWindow) -> BoardCommentHistoryDto {
    let mut comments: Vec<BoardCommentEventDto> = window.by_id.values().cloned().collect();
    // The port's order: timestamp, then event id. Sorting on the timestamp
    // alone leaves ties for the sort to break, and a consumer marking a
    // position in this history needs it to mean one comment.
    comments.sort_by(|a, b| a.ts.cmp(&b.ts).then_with(|| a.event_id.cmp(&b.event_id)));
    BoardCommentHistoryDto {
        comments,
        complete: window.complete,
        // A continuation is exactly what can be followed.
        can_extend: window.next.is_some(),
    }
}

/// The room's held comments as the board layer reads them.
async fn snapshot(
    state: &State<'_, AppState>,
    room_id: &str,
) -> Result<BoardCommentHistoryDto, AppError> {
    let rid = RoomId::parse(room_id)?;
    Ok(state
        .comment_window(&rid, window_snapshot)
        .await
        // Nothing held for a room nobody has read: not at the start, and a read
        // would fetch a window — so there IS more to be had.
        .unwrap_or(BoardCommentHistoryDto {
            comments: Vec::new(),
            complete: false,
            can_extend: true,
        }))
}

/// Walks up to one window backwards from `from`, merging what it finds.
///
/// `from: None` is the newest end. The continuation and completeness move only
/// as a result of this walk — never as a result of a top-up, which looks at the
/// other end of the room.
async fn crawl_into(
    state: &State<'_, AppState>,
    room_id: &str,
    from: Option<String>,
    windows: usize,
) -> Result<BoardCommentHistoryDto, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, room_id)?;
    let rid = RoomId::parse(room_id)?;

    // Claimed BEFORE the network, so the room's lifetime is captured and a
    // signal arriving while this runs is counted against this load rather than
    // dropped for want of an entry to count it in.
    let claim = state.begin_comment_load(&rid).await;
    let depth = windows.max(1);
    let kind = if from.is_none() {
        // However many windows this covers — one for a first read, as many as
        // the reader had paged for a rebuild.
        CommentLoadKind::Window { windows: depth }
    } else {
        CommentLoadKind::Older
    };
    let budget = PAGES_PER_WINDOW * depth;

    let mut token = from;
    let mut found: Vec<BoardCommentEventDto> = Vec::new();
    let mut next: Option<String> = None;

    for _ in 0..budget {
        let mut options = matrix_sdk::room::MessagesOptions::backward();
        options.from = token.clone();
        let response = room
            .messages(options)
            .await
            .map_err(|e| opaque("ServerError", "list board comments", e))?;
        for event in &response.chunk {
            // `raw()` carries DECRYPTED content for anything the SDK could
            // decrypt, so reading the type here is reading the comment's own
            // type rather than `m.room.encrypted`.
            if let Some(comment) = board_comment_from_raw(event.raw()) {
                found.push(comment);
            }
        }
        match read_token(response.end, token.as_deref())? {
            TokenStep::Start => {
                // CLEARED, not merely left alone: a page earlier in this same
                // walk set it, and keeping that value reports a continuation
                // for a walk that has just reached the start.
                next = None;
                break;
            }
            TokenStep::Continue(offered) => {
                next = Some(offered.clone());
                token = Some(offered);
            }
        }
    }

    state
        .commit_comment_load(&rid, claim, kind, found, next)
        .await?;
    snapshot(state, room_id).await
}

/// Re-walks the newest window for a room already held, and merges.
///
/// Leaves the far end exactly where it is: this looked at the recent end, so it
/// has nothing to say about how far back the history reaches.
async fn crawl_recent(
    state: &State<'_, AppState>,
    room_id: &str,
) -> Result<BoardCommentHistoryDto, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, room_id)?;
    let rid = RoomId::parse(room_id)?;

    let claim = state.begin_comment_load(&rid).await;
    let response = room
        .messages(matrix_sdk::room::MessagesOptions::backward())
        .await
        .map_err(|e| opaque("ServerError", "list board comments", e))?;

    let found: Vec<BoardCommentEventDto> = response
        .chunk
        .iter()
        .filter_map(|event| board_comment_from_raw(event.raw()))
        .collect();
    // A top-up leaves the far end exactly where it is: it looked at the recent
    // end and has nothing to say about how far back the history reaches.
    state
        .commit_comment_load(&rid, claim, CommentLoadKind::Recent, found, None)
        .await?;
    snapshot(state, room_id).await
}

#[tauri::command]
pub async fn list_board_comments(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<BoardCommentHistoryDto, AppError> {
    match state.comment_read_plan(&RoomId::parse(&room_id)?).await {
        // Never read: fetch the newest window.
        CommentReadPlan::FirstWindow => crawl_into(&state, &room_id, None, 1).await,
        // Held and current: answer from what is held, without a request. The
        // board surface asks on every refresh, and a walk per ask would fetch
        // the room's history again for comments already held.
        CommentReadPlan::Held => snapshot(&state, &room_id).await,
        // A comment has arrived that no load covered. Re-walk the newest window
        // and merge — the far end stays where it was, because this looks at the
        // other one.
        CommentReadPlan::TopUp => crawl_recent(&state, &room_id).await,
        // Keys arrived, so an event skipped as unreadable could be anywhere in
        // what was already walked. Re-walks to the same depth from the newest
        // end, merging: nothing already held is lost, and what was skipped is
        // read this time.
        CommentReadPlan::Rebuild(windows) => crawl_into(&state, &room_id, None, windows).await,
    }
}

/// Walks one window further back, and returns everything held.
///
/// Idempotent at the room's start: a caller that keeps asking gets the same
/// answer rather than an error, because "there is nothing older" is the answer.
#[tauri::command]
pub async fn load_older_board_comments(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<BoardCommentHistoryDto, AppError> {
    let held = state
        .comment_window(&RoomId::parse(&room_id)?, |window| window.next.clone())
        .await;
    let Some(token) = held else {
        // Nothing held, so there is no continuation to follow: this is a first
        // read, and gets what reading first would have given.
        return crawl_into(&state, &room_id, None, 1).await;
    };
    match token {
        Some(from) => crawl_into(&state, &room_id, Some(from), 1).await,
        None => snapshot(&state, &room_id).await,
    }
}

/// Sends one board comment and returns the event id Matrix assigned it.
#[tauri::command]
pub async fn send_board_comment(
    state: State<'_, AppState>,
    room_id: String,
    content: BoardCommentContentDto,
) -> Result<String, AppError> {
    let wire = BoardCommentWireDto {
        board_id: content.board_id,
        node_id: content.node_id,
        body: content.body,
        point: content.point,
        parent_id: content.parent_id.clone(),
        resolves: content.resolves,
    };
    // Refused BEFORE sending, by the same rules the read applies — otherwise
    // this platform can put content on the wire that it, and web, then refuse
    // to read back.
    if !valid_comment(&wire) {
        return Err(AppError::of("InvalidInput", "Malformed comment content"));
    }
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let mut body =
        serde_json::to_value(wire).map_err(|e| opaque("ServerError", "encode board comment", e))?;
    // The `m.thread` relation is written for OTHER Matrix clients; this app
    // reads `parent_id`, so a spoofed relation cannot reparent a reply here.
    if let (Some(parent), Some(object)) = (content.parent_id, body.as_object_mut()) {
        object.insert(
            "m.relates_to".to_owned(),
            serde_json::json!({ "rel_type": "m.thread", "event_id": parent }),
        );
    }
    let response = room
        .send_raw(BOARD_COMMENT_EVENT_TYPE, body)
        .await
        .map_err(|e| opaque("ServerError", "send board comment", e))?;
    Ok(response.response.event_id.to_string())
}

/// The largest timestamp the web side can order.
///
/// `origin_server_ts` is an i64 here and a JSON number there, and board-kit's
/// comment order is total only over finite SAFE integers: past 2^53-1 two
/// distinct timestamps can compare equal once JavaScript has them, which turns
/// the paging boundary and every merge into a coin flip. Rejecting here keeps
/// the two platforms accepting the same events, which is the whole point of
/// mirroring these rules.
const MAX_SAFE_TIMESTAMP: i64 = 9_007_199_254_740_991;

/// Whether a wire timestamp can be used as a comment's `createdAt`.
///
/// Negative is refused as well: a timestamp before the epoch is not one any
/// homeserver stamped, and it would sort ahead of the room's whole history.
fn valid_comment_timestamp(ts: i64) -> bool {
    (0..=MAX_SAFE_TIMESTAMP).contains(&ts)
}

/// The rules `parseBoardCommentContent` applies in TypeScript, in Rust.
///
/// Both platforms must accept and refuse EXACTLY the same content, or the same
/// Matrix event appears on desktop and vanishes on web — or worse, desktop
/// sends something web will not read back. Kept beside the read and the write
/// so neither can drift from it.
fn valid_comment(wire: &BoardCommentWireDto) -> bool {
    if wire.board_id.is_empty() {
        return false;
    }
    // A resolution carries no body of its own; anything else must have one.
    match &wire.resolves {
        Some(resolves) if resolves.is_empty() => return false,
        None if wire.body.trim().is_empty() => return false,
        _ => {}
    }
    if wire.parent_id.as_ref().is_some_and(|id| id.is_empty()) {
        return false;
    }
    // Coordinates are FINITE. NaN and infinity are `f64` like any other, and a
    // comment anchored at one is anchored nowhere renderable.
    if let Some(point) = &wire.point {
        if !point.x.is_finite() || !point.y.is_finite() {
            return false;
        }
    }
    true
}

/// Whether the server has already told us this event is gone.
///
/// `unsigned.redacted_because` is the redaction itself, carried on the event it
/// removed. Present means redacted; the field is simply absent otherwise, and a
/// `null` there is not a redaction anyone performed.
fn is_redacted(
    raw: &matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncTimelineEvent>,
) -> bool {
    let Some(unsigned) = raw.get_field::<Value>("unsigned").ok().flatten() else {
        return false;
    };
    unsigned
        .get("redacted_because")
        .is_some_and(|because| !because.is_null())
}

/// Reads one timeline event as a board comment, or `None` if it is not one.
fn board_comment_from_raw(
    raw: &matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncTimelineEvent>,
) -> Option<BoardCommentEventDto> {
    if raw.get_field::<String>("type").ok().flatten()? != BOARD_COMMENT_EVENT_TYPE {
        return None;
    }
    // ALREADY GONE. `/messages` returns a redacted event in place rather than
    // omitting it, so a walk that read one would hold a comment the room no
    // longer has — and no redaction will ever arrive over sync to take it back
    // out, because the one that removed it predates this session.
    //
    // Checked explicitly rather than relied upon. A redaction strips the
    // content, so the parse below would refuse most of these anyway — but only
    // because every field the wire DTO needs happens to be required today, and
    // one gaining a default would quietly start resurrecting deleted comments.
    if is_redacted(raw) {
        return None;
    }
    let event_id = raw.get_field::<String>("event_id").ok().flatten()?;
    let sender = raw.get_field::<String>("sender").ok().flatten()?;
    let ts = raw.get_field::<i64>("origin_server_ts").ok().flatten()?;
    if !valid_comment_timestamp(ts) {
        return None;
    }
    let wire = raw
        .get_field::<BoardCommentWireDto>("content")
        .ok()
        .flatten()?;
    if !valid_comment(&wire) {
        return None;
    }
    Some(BoardCommentEventDto {
        event_id,
        sender,
        ts,
        content: BoardCommentContentDto {
            board_id: wire.board_id,
            node_id: wire.node_id,
            body: wire.body,
            point: wire.point,
            parent_id: wire.parent_id,
            resolves: wire.resolves,
        },
    })
}
