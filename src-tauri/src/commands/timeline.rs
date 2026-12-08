//! Timeline read + write: paginate, send, edit, redact, react, and mark-read. Plus the shared
//! own-message echo builder.

use super::{require_event, require_room};
use crate::dto::{timeline_item_to_dto, EditStateDto, EventDto, MessageContentDto, TimelineDto};
use crate::error::{opaque, AppError};
use crate::state::AppState;
use matrix_sdk::ruma::api::client::receipt::create_receipt;
use matrix_sdk::ruma::events::receipt::ReceiptThread;
use matrix_sdk::ruma::events::room::message::RoomMessageEventContent;
use matrix_sdk::ruma::EventId;
use matrix_sdk::ruma::MilliSecondsSinceUnixEpoch;
use matrix_sdk::{Client, Room};
use tauri::{AppHandle, Emitter, State};

/// Redact (delete) an event. Backs both redactMessage (own message) and redactEvent
/// (moderator) — the homeserver authorizes via the room's redact power level.
#[tauri::command]
pub async fn redact_event(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    reason: Option<String>,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let eid = EventId::parse(&event_id)?;
    room.redact(&eid, reason.as_deref(), None)
        .await
        .map_err(|e| opaque("ServerError", "redact", e))?;
    Ok(())
}
/// Add a reaction (an `m.annotation` to the target event). Duplicate guarding is deferred
/// (the server rejects an exact dup) — a later slice reads relations to no-op it.
#[tauri::command]
pub async fn add_reaction(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    emoji: String,
) -> Result<(), AppError> {
    use matrix_sdk::ruma::events::reaction::ReactionEventContent;
    use matrix_sdk::ruma::events::relation::Annotation;
    if emoji.trim().is_empty() {
        return Err(AppError::of("InvalidInput", "emoji is required"));
    }
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let eid = EventId::parse(&event_id)?;
    require_event(&room, &eid).await?; // NotFound if the target doesn't exist (contract preflight)
    room.send(ReactionEventContent::new(Annotation::new(eid, emoji)))
        .await?;
    Ok(())
}
/// Remove this user's reaction: read the target event's relations, then redact every reaction
/// that is OURS, annotates the target, with this key (older clients/races can leave dupes —
/// redact them all, like the web). A no-op if we never reacted with it.
#[tauri::command]
pub async fn remove_reaction(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    emoji: String,
) -> Result<(), AppError> {
    use matrix_sdk::room::RelationsOptions;
    use matrix_sdk::ruma::events::{
        AnySyncMessageLikeEvent, AnySyncTimelineEvent, SyncMessageLikeEvent,
    };
    if emoji.trim().is_empty() {
        return Err(AppError::of("InvalidInput", "emoji is required"));
    }
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let target = EventId::parse(&event_id)?;
    require_event(&room, &target).await?; // NotFound if the target doesn't exist (contract preflight)
    let me = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    let relations = room
        .relations(target.to_owned(), RelationsOptions::default())
        .await
        .map_err(|e| opaque("ServerError", "relations", e))?;
    for te in relations.chunk {
        let Ok(AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::Reaction(
            SyncMessageLikeEvent::Original(reaction),
        ))) = te.raw().deserialize()
        else {
            continue;
        };
        if reaction.sender == *me
            && reaction.content.relates_to.event_id == target
            && reaction.content.relates_to.key == emoji
        {
            room.redact(&reaction.event_id, None, None)
                .await
                .map_err(|e| opaque("ServerError", "redact reaction", e))?;
        }
    }
    Ok(())
}
/// Edit a message (an `m.replace` of the original). Preflights that the target EXISTS (NotFound)
/// and that WE authored it (Forbidden) — editing a missing/other-user event would otherwise
/// resolve as a replacement that aggregating clients ignore. Returns the DTO keyed by the ORIGINAL
/// event id (the UI replaces that row) with edit metadata (editedAt + the original content).
#[tauri::command]
pub async fn edit_message(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    body: String,
) -> Result<EventDto, AppError> {
    use matrix_sdk::ruma::events::room::message::{MessageType, ReplacementMetadata};
    use matrix_sdk::ruma::events::{
        AnySyncMessageLikeEvent, AnySyncTimelineEvent, SyncMessageLikeEvent,
    };
    use matrix_sdk::ruma::MilliSecondsSinceUnixEpoch;
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let eid = EventId::parse(&event_id)?;
    let target = require_event(&room, &eid).await?; // NotFound if the target doesn't exist
    let own = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    if target.sender().as_deref() != Some(own) {
        return Err(AppError::of(
            "Forbidden",
            "You can only edit your own messages",
        ));
    }
    // Capture the ORIGINAL content (for the "view original" affordance) before we overwrite it.
    let original = match target.raw().deserialize().ok() {
        Some(AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomMessage(
            SyncMessageLikeEvent::Original(e),
        ))) => Some(match e.content.msgtype {
            MessageType::Text(t) => MessageContentDto::Text { plain: t.body },
            other => MessageContentDto::Unknown {
                raw: other.msgtype().to_string(),
            },
        }),
        _ => None,
    };
    let content = RoomMessageEventContent::text_plain(&body)
        .make_replacement(ReplacementMetadata::new(eid, None));
    room.send(content).await?;
    // Echo keyed by the ORIGINAL event id, carrying edit metadata.
    let mut dto = own_text_echo(&client, &room, room_id, event_id, body).await;
    dto.edit = Some(EditStateDto {
        edited_at: MilliSecondsSinceUnixEpoch::now().0.into(),
        original,
    });
    Ok(dto)
}
#[tauri::command]
pub async fn mark_read(
    state: State<'_, AppState>,
    room_id: String,
    event_id: String,
    receipt_type: Option<String>,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let eid = EventId::parse(&event_id)?;
    // "read.private" posts m.read.private (same local effect, doesn't publish
    // the read position); anything else is the default public m.read.
    let kind = match receipt_type.as_deref() {
        Some("read.private") => create_receipt::v3::ReceiptType::ReadPrivate,
        _ => create_receipt::v3::ReceiptType::Read,
    };
    require_room(&client, &room_id)?
        .send_single_receipt(kind, ReceiptThread::Unthreaded, eid)
        .await?;
    Ok(())
}
#[tauri::command]
pub async fn get_timeline(
    state: State<'_, AppState>,
    app: AppHandle,
    room_id: String,
    before: Option<String>,
    limit: u32,
) -> Result<TimelineDto, AppError> {
    use matrix_sdk_ui::timeline::RoomExt;
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let own = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?
        .to_owned();
    // Start (once) a live subscription for this room, so reactions / edits / new messages from the
    // sync emit `timeline.event` and the open room refreshes without the UI polling. Idempotent.
    ensure_timeline_subscription(&state, &room, &room_id, &own, &app).await;
    // `before` is an EVENT ID (contract): page backward from it — return `limit` events strictly
    // BEFORE it; `null` pages from the tip. This fetch uses its OWN transient Timeline for
    // pagination (reactions + edits folded); the subscription above is what drives live updates.
    let before_id = match before.as_deref() {
        Some(s) => {
            Some(EventId::parse(s).map_err(|_| AppError::of("InvalidInput", "invalid cursor"))?)
        }
        None => None,
    };
    let limit = limit as usize;
    let timeline = room
        .timeline()
        .await
        .map_err(|e| opaque("ServerError", "build timeline", e))?;
    // The anchor index = position of `before` (or the tip when null). Keep paginating until we hold
    // `limit` events before the anchor, or history's start is reached.
    let anchor_of = |evs: &[&matrix_sdk_ui::timeline::EventTimelineItem]| -> Option<usize> {
        match &before_id {
            Some(id) => evs.iter().position(|e| e.event_id() == Some(id.as_ref())),
            None => Some(evs.len()),
        }
    };
    let mut reached_start = false;
    loop {
        let items = timeline.items().await;
        let evs: Vec<&matrix_sdk_ui::timeline::EventTimelineItem> =
            items.iter().filter_map(|i| i.as_event()).collect();
        let enough = matches!(anchor_of(&evs), Some(idx) if idx >= limit);
        if enough || reached_start {
            break;
        }
        let batch = (limit + 20).clamp(1, 100) as u16;
        reached_start = timeline
            .paginate_backwards(batch)
            .await
            .map_err(|e| opaque("ServerError", "paginate timeline", e))?;
    }
    let items = timeline.items().await;
    let events: Vec<&matrix_sdk_ui::timeline::EventTimelineItem> =
        items.iter().filter_map(|i| i.as_event()).collect();
    // Unknown/absent `before` after a full load → anchor 0 (empty page — never re-serve the tip).
    let anchor = anchor_of(&events).unwrap_or(0);
    let start = anchor.saturating_sub(limit);
    let page = &events[start..anchor];
    let dtos: Vec<EventDto> = page
        .iter()
        .filter_map(|ev| timeline_item_to_dto(ev, &room_id, &own))
        .collect();
    // prevCursor = the OLDEST event id of this page (the next "load older" pages before it), when
    // older history remains before it.
    let prev_cursor = if start > 0 || !reached_start {
        page.first()
            .and_then(|e| e.event_id())
            .map(|id| id.to_string())
    } else {
        None
    };
    Ok(TimelineDto {
        room_id,
        events: dtos,
        prev_cursor,
        next_cursor: None,
    })
}
#[tauri::command]
pub async fn send_message(
    state: State<'_, AppState>,
    room_id: String,
    body: String,
    txn_id: String,
) -> Result<EventDto, AppError> {
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let content = RoomMessageEventContent::text_plain(&body);
    // send() awaits the server, so the echo already carries the canonical event id;
    // the provided txn id gives idempotency (a retry won't double-post).
    let response = room
        .send(content)
        .with_transaction_id(txn_id.into())
        .await?;
    Ok(own_text_echo(
        &client,
        &room,
        room_id,
        response.response.event_id.to_string(),
        body,
    )
    .await)
}
/// Build the `EventDto` for a text message WE just sent (the optimistic echo): resolves our own
/// sender id + display name from the room and stamps it `sent` now. Shared by send_message +
/// edit_message so the echo shape stays identical.
async fn own_text_echo(
    client: &Client,
    room: &Room,
    room_id: String,
    id: String,
    plain: String,
) -> EventDto {
    let me = client.user_id();
    let sender = me.map(|u| u.to_string()).unwrap_or_default();
    // Resolve our own member once — both the display name AND the avatar for the echo (so a message
    // we just sent shows our avatar immediately, matching how it renders once it round-trips).
    let member = match me {
        Some(uid) => room.get_member_no_sync(uid).await.ok().flatten(),
        None => None,
    };
    let sender_display_name = member
        .as_ref()
        .and_then(|m| m.display_name().map(str::to_owned))
        .unwrap_or_else(|| sender.clone());
    let sender_avatar_mxc = member
        .as_ref()
        .and_then(|m| m.avatar_url().map(|u| u.to_string()));
    EventDto {
        id,
        room_id,
        sender_id: sender,
        sender_display_name,
        sender_avatar_mxc,
        ts: MilliSecondsSinceUnixEpoch::now().0.into(),
        content: MessageContentDto::Text { plain },
        reactions: Vec::new(),
        edit: None,
        status: "sent".to_string(),
    }
}

/// Idempotently start the room's live-timeline subscription task. It holds a subscribed
/// matrix-sdk-ui Timeline and emits a `timeline.event` as items aggregate (reactions folded, edits
/// applied, new messages appended), which invalidates the open timeline query. Aborted on logout.
async fn ensure_timeline_subscription(
    state: &AppState,
    room: &Room,
    room_id: &str,
    own: &matrix_sdk::ruma::UserId,
    app: &AppHandle,
) {
    use matrix_sdk_ui::timeline::RoomExt;
    let owned = room.room_id().to_owned();
    if state.has_timeline_task(&owned).await {
        return;
    }
    let timeline = match room.timeline().await {
        Ok(t) => t,
        Err(e) => {
            eprintln!("[chat] live timeline: build failed for {room_id}: {e}");
            return;
        }
    };
    let handle = tokio::spawn(forward_timeline(
        timeline,
        room_id.to_string(),
        own.to_owned(),
        app.clone(),
    ));
    state.set_timeline_task(owned, handle).await;
}

/// Subscribe to a room's aggregating Timeline and forward each new/updated event as a
/// `timeline.event` DataLayerEvent. The Timeline is MOVED in so it stays alive — dropping it ends
/// the subscription; the task exits when the stream closes (client dropped). Removals + full resets
/// fall to the sync bridge's `room.updated` backstop, which also invalidates the timeline.
async fn forward_timeline(
    timeline: matrix_sdk_ui::timeline::Timeline,
    room_id: String,
    own: matrix_sdk::ruma::OwnedUserId,
    app: AppHandle,
) {
    use futures_util::StreamExt;
    use matrix_sdk_ui::eyeball_im::VectorDiff;
    let (_initial, mut stream) = timeline.subscribe().await;
    while let Some(diffs) = stream.next().await {
        for diff in diffs {
            // Value-carrying diffs only (new item / updated item = reaction/edit/redaction folded).
            let items = match diff {
                VectorDiff::Append { values } => values.into_iter().collect::<Vec<_>>(),
                VectorDiff::PushFront { value }
                | VectorDiff::PushBack { value }
                | VectorDiff::Insert { value, .. }
                | VectorDiff::Set { value, .. } => vec![value],
                _ => continue,
            };
            for item in items {
                let Some(ev) = item.as_event() else { continue };
                let Some(dto) = timeline_item_to_dto(ev, &room_id, &own) else {
                    continue;
                };
                let _ = app.emit(
                    crate::bridge::MX_EVENT,
                    serde_json::json!({
                        "type": "timeline.event",
                        "roomId": room_id,
                        "event": serde_json::to_value(&dto).unwrap_or(serde_json::Value::Null),
                    }),
                );
            }
        }
    }
}

/// The event id THIS user has read up to in a room (getReadMarker) — their unthreaded read
/// receipt, mirroring the web `readUpTo`/`getEventReadUpTo`. `null` when no receipt is stored yet.
#[tauri::command]
pub async fn get_read_marker(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<Option<String>, AppError> {
    use matrix_sdk::ruma::events::receipt::{ReceiptThread, ReceiptType};
    let client = state.require_client().await?;
    let room = require_room(&client, &room_id)?;
    let own = client
        .user_id()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    let marker = room
        .load_user_receipt(ReceiptType::Read, &ReceiptThread::Unthreaded, own)
        .await
        .map_err(|e| opaque("ServerError", "read marker", e))?
        .map(|(event_id, _)| event_id.to_string());
    Ok(marker)
}
