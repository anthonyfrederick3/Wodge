//! The reusable event bridge: run `matrix-sdk`'s sync loop in the background and
//! forward each server delta to the frontend as one Tauri event (`mx://event`)
//! whose payload is a `DataLayerEvent`. The TS `bridgeTauriEvents` subscribes and
//! re-emits on the data-layer bus, so the central router upstream is identical to
//! the web layer — only the emit SOURCE differs.
//!
//! Boilerplate note: this forwards a `room.updated` per joined room each sync as
//! the pattern; the full delta→event mapping (timeline events, receipts, presence,
//! …) is the per-event refinement, all funneling through this one `emit`.

use matrix_sdk::ruma::events::AnyGlobalAccountDataEvent;
use matrix_sdk::ruma::serde::Raw;
use matrix_sdk::ruma::{OwnedRoomId, RoomId};
use matrix_sdk::{config::SyncSettings, Client, LoopCtrl};
use std::future::Future;

use matrix_sdk_base::crypto::store::types::RoomKeyInfo;
use tauri::{AppHandle, Emitter, Manager};
use tokio::task::JoinHandle;

/// The single Tauri event channel every forwarded `DataLayerEvent` rides.
pub const MX_EVENT: &str = "mx://event";

/// The `account_data.updated` payload for one global account-data type change.
///
/// Pure and separate from the handler so the wire shape is unit-testable
/// without a running sync: the frontend router keys off `eventType` to decide
/// whether the change is one it cares about, so that field carrying the exact
/// account-data type string is the whole contract.
fn account_data_payload(event_type: &str) -> serde_json::Value {
    serde_json::json!({ "type": "account_data.updated", "eventType": event_type })
}

/// Sync settings with LAZY member loading enabled. Synapse only sends the room summary's
/// `m.joined_member_count` under lazy loading, and that summary is the ONLY source for
/// `Room::joined_members_count()` — without it every room reports 0 members in the list. Lazy
/// loading also shrinks the sync (member state fetched on demand via `room.members()`); the
/// full-member list is still available where needed (member panels call it). Used for BOTH the
/// initial login sync and the continuous loop so counts populate on the first (full) sync and stay
/// fresh on deltas.
pub(crate) fn lazy_sync_settings() -> SyncSettings {
    use matrix_sdk::ruma::api::client::filter::FilterDefinition;
    use matrix_sdk::ruma::api::client::sync::sync_events;
    let filter = sync_events::v3::Filter::FilterDefinition(FilterDefinition::with_lazy_loading());
    SyncSettings::default().filter(filter)
}

/// Returns the task handle so the caller can `.abort()` it on logout — otherwise
/// the authenticated `/sync` loop outlives the session and re-login stacks tasks.
///
/// The room-key watch runs INSIDE this task rather than beside it: aborting a
/// `JoinHandle` drops that task's future but not tasks it spawned, so a
/// separately spawned watcher would keep emitting for a session that has
/// already ended.
pub fn spawn_sync(client: Client, app: AppHandle) -> JoinHandle<()> {
    tokio::spawn(async move {
        run_until_sync_ends(
            run_sync(client.clone(), app.clone()),
            watch_room_keys(client, app),
        )
        .await;
    })
}

/// Runs the sync loop and the room-key watch together, ending when SYNC ends.
///
/// `join!` would be wrong in one direction only, and badly: the sync loop
/// returns on a fatal error, and joining would leave this task parked on the
/// key stream forever — a session whose room synchronisation is dead, still
/// emitting key-driven invalidations, and no longer completing so the caller
/// can observe that it finished.
///
/// The watcher ending is not symmetrical. It returns immediately when there is
/// no olm machine, which is an ordinary unencrypted session rather than a
/// reason to stop syncing — so that branch goes back to awaiting sync.
async fn run_until_sync_ends(sync: impl Future<Output = ()>, watcher: impl Future<Output = ()>) {
    tokio::pin!(sync);
    tokio::select! {
        () = &mut sync => {}
        () = watcher => sync.await,
    }
}

/// Rooms to invalidate for a batch of newly received keys.
///
/// Deduped and order-stable: one sync can deliver many keys for one room, and
/// emitting per key would fan a single key backfill out into a listing per
/// session.
fn rooms_from_keys(keys: &[RoomKeyInfo]) -> Vec<OwnedRoomId> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for key in keys {
        if seen.insert(key.room_id.clone()) {
            out.push(key.room_id.clone());
        }
    }
    out
}

/// Tells the app when a room key arrives, so events that could not be decrypted
/// get another chance.
///
/// A room key arrives as a TO-DEVICE event. It is not in `rooms.joined`, so the
/// sync loop below never sees it and emits nothing — which means an encrypted
/// comment that arrived before its key would stay invisible until some
/// unrelated change happened to touch the room. Classifying an undecryptable
/// event as a possible comment gives one immediate retry; it cannot help when
/// the key lands later, which is the common case.
///
/// `comments` rather than a structural change: the router still refreshes the
/// room, its timeline and the board surface on this, without re-deriving the
/// room's whole permission and membership surface for a key.
/// What room keys arriving mean for a room's held comments.
///
/// REBUILD, not merely stale. What is held was parsed from events this client
/// could read at the time; one it could not was SKIPPED, and it could be on any
/// page of any window already walked. Topping up re-reads the newest page only,
/// and the continuation moved past that comment long ago — it would stay
/// missing for the rest of the session.
///
/// Its own function so the choice between the two is testable: the difference
/// is invisible at the call site and total for the reader.
pub async fn invalidate_for_room_keys(state: &crate::state::AppState, room_id: &RoomId) {
    state.mark_comments_for_rebuild(room_id).await;
}

async fn watch_room_keys(client: Client, app: AppHandle) {
    use futures_util::StreamExt;
    let Some(mut stream) = client.encryption().room_keys_received_stream().await else {
        // No olm machine: this session is not encrypted-capable, so nothing
        // will ever fail to decrypt.
        return;
    };
    while let Some(update) = stream.next().await {
        let rooms = match update {
            Ok(keys) => rooms_from_keys(&keys),
            // Lagged: keys arrived faster than this loop consumed them and the
            // room ids are gone with them. Every joined room is retried rather
            // than leaving an unknown subset stale — rare, and the alternative
            // is a comment that never appears.
            Err(_) => client
                .joined_rooms()
                .iter()
                .map(|r| r.room_id().to_owned())
                .collect(),
        };
        for room_id in rooms {
            if let Some(state) = app.try_state::<crate::state::AppState>() {
                invalidate_for_room_keys(&state, &room_id).await;
            }
            let _ = app.emit(
                MX_EVENT,
                serde_json::json!({
                    "type": "room.updated",
                    "roomId": room_id.to_string(),
                    "changed": "comments",
                }),
            );
        }
    }
}

async fn run_sync(client: Client, app: AppHandle) {
    {
        // Typing notifications (m.typing ephemeral): keep the per-room cache
        // `get_typing` reads and forward each change as `typing.changed`.
        // REPLACE semantics come straight off the event — user_ids IS the
        // room's whole typing set. Registered client-wide (rooms come and go);
        // the guard lives until this task ends (logout aborts it), which drops
        // the handler with the session. High-frequency, so it deliberately
        // does NOT also emit room.updated: typing must not churn the room
        // list / unread queries.
        let typing_handle = client.add_event_handler({
            let app = app.clone();
            move |event: matrix_sdk::ruma::events::typing::SyncTypingEvent,
                  room: matrix_sdk::Room| {
                let app = app.clone();
                async move {
                    let user_ids: Vec<String> = event
                        .content
                        .user_ids
                        .iter()
                        .map(|user_id| user_id.to_string())
                        .collect();
                    let room_id = room.room_id().to_owned();
                    if let Some(state) = app.try_state::<crate::state::AppState>() {
                        state.set_typing(room_id.clone(), user_ids.clone()).await;
                    }
                    let _ = app.emit(
                        MX_EVENT,
                        serde_json::json!({
                            "type": "typing.changed",
                            "roomId": room_id.to_string(),
                            "userIds": user_ids,
                        }),
                    );
                }
            }
        });
        let _typing_guard = client.event_handler_drop_guard(typing_handle);
        // Global account data (tags, fully-read, the channel-section prefs blob,
        // …): forward each change as `account_data.updated` carrying the
        // account-data type, so the frontend router invalidates exactly the
        // query keyed on that type. Registered client-wide beside typing; its
        // guard lives until this task ends (logout aborts it), dropping the
        // handler with the session — the same lifetime as `_typing_guard`.
        let account_data_handle = client.add_event_handler({
            let app = app.clone();
            move |event: AnyGlobalAccountDataEvent| {
                let app = app.clone();
                async move {
                    let event_type = event.event_type().to_string();
                    let _ = app.emit(MX_EVENT, account_data_payload(&event_type));
                }
            }
        });
        let _account_data_guard = client.event_handler_drop_guard(account_data_handle);
        let result = client
            .sync_with_callback(lazy_sync_settings(), |response| {
                let app = app.clone();
                async move {
                    // Emit ONLY for rooms that actually changed this sync — a full/initial sync
                    // lists every joined room, so emitting per-key would fire a room.updated
                    // storm for untouched rooms (each invalidating rooms/detail/timeline). Filter
                    // to rooms with real deltas (timeline/state/ephemeral/account-data) (N8).
                    for (room_id, joined) in &response.rooms.joined {
                        // A room "changed" if it has ANY delta the UI renders:
                        //  - timeline.events: new messages / redactions,
                        //  - state (Before/After the timeline): rename / topic / avatar / encryption
                        //    / power / MEMBERSHIP (joins+leaves → the list's member count) — these
                        //    can arrive with NO timeline events, and the UI needs room.updated to
                        //    refresh room detail / members / power levels / spaces / the list count,
                        //  - ephemeral (receipts → unread) + account_data (tags / fully-read).
                        // Without `state` here, those views stayed stale until unrelated activity
                        // landed (audit-4 P2). Untouched rooms on a full sync still filter out, so
                        // no room.updated storm (N8).
                        use matrix_sdk::sync::State;
                        let state_events: &[_] = match &joined.state {
                            State::Before(events) | State::After(events) => events,
                        };
                        let changed = !joined.timeline.events.is_empty()
                            || !state_events.is_empty()
                            || !joined.ephemeral.is_empty()
                            || !joined.account_data.is_empty();
                        if !changed {
                            continue;
                        }

                        // Classified, not generic. A consumer gating on capabilities
                        // must fail closed on a permission change and must NOT re-read
                        // on every incoming message — neither is possible if all three
                        // arrive as the same event.
                        let mut payload = serde_json::json!({
                            "type": "room.updated",
                            "roomId": room_id.to_string(),
                        });
                        let change = classify_room_change(
                            state_events,
                            // `.raw()`, because a `TimelineEvent` is a decoded
                            // wrapper and state events ride the timeline too.
                            joined.timeline.events.iter().map(|event| event.raw()),
                        );
                        // Redactions, whatever this batch classified as. What
                        // one removes has to leave the cache regardless, or the
                        // next read serves a comment the room no longer has.
                        let redacted = redacted_event_ids(
                            joined.timeline.events.iter().map(|event| event.raw()),
                        );
                        let mut removed_a_comment = false;
                        if !redacted.is_empty() {
                            if let Some(state) = app.try_state::<crate::state::AppState>() {
                                removed_a_comment =
                                    state.drop_redacted_comments(room_id, &redacted).await;
                            }
                        }
                        // Independent of the class. A batch that demotes someone
                        // AND carries a comment moved both, and the class can
                        // only report the first.
                        let comments_moved = removed_a_comment
                            || timeline_touches_comments(
                                joined.timeline.events.iter().map(|event| event.raw()),
                            );
                        // Marked BEFORE either signal, so a listener that
                        // re-reads as a result gets a history that already knows
                        // it has moved on.
                        //
                        // ARRIVALS ONLY. A redaction has already been applied to
                        // the cache, atomically and with a tombstone — marking
                        // it stale on top would send the next read to the
                        // network solely to rediscover that a comment it has
                        // already removed is still absent.
                        if timeline_touches_comments(
                            joined.timeline.events.iter().map(|event| event.raw()),
                        ) {
                            if let Some(state) = app.try_state::<crate::state::AppState>() {
                                state.mark_comments_stale(room_id).await;
                            }
                        }
                        if let Some(kind) = change.wire_value() {
                            payload["changed"] = serde_json::Value::from(kind);
                        }
                        let _ = app.emit(MX_EVENT, payload);
                        // A SECOND event rather than a different one. The class
                        // above outranks comments — a consumer gating on
                        // capabilities must fail closed on a demotion — so the
                        // comment it also carried is only ever heard about if
                        // it is sent in its own right.
                        if needs_extra_comment_signal(&change, comments_moved) {
                            let _ = app.emit(
                                MX_EVENT,
                                serde_json::json!({
                                    "type": "room.updated",
                                    "roomId": room_id.to_string(),
                                    "changed": "comments",
                                }),
                            );
                        }
                    }
                    LoopCtrl::Continue
                }
            })
            .await;
        // The sync loop only returns on a fatal error; a full impl would surface a
        // session.state:error event here.
        let _ = result;
    }
}

/// What moved in a room this sync, in the precedence a capability-gated
/// consumer needs.
#[derive(Debug, PartialEq, Eq)]
pub enum RoomChange {
    /// `m.room.power_levels` moved. Consumers must FAIL CLOSED on this.
    Permissions,
    /// Membership, settings, space children — invalidates broadly.
    Structural,
    /// A board comment arrived. Narrow, but not ignorable: the board surface
    /// re-reads on it and nothing else does.
    Comments,
    /// Messages, receipts, tags. Cheap and constant; safe to ignore.
    Activity,
}

impl RoomChange {
    /// The `changed` field, or `None` for structural (which omits it).
    pub fn wire_value(&self) -> Option<&'static str> {
        match self {
            RoomChange::Permissions => Some("permissions"),
            RoomChange::Structural => None,
            RoomChange::Comments => Some("comments"),
            RoomChange::Activity => Some("activity"),
        }
    }
}

const POWER_LEVELS: &str = "m.room.power_levels";
const BOARD_COMMENT: &str = "us.teambespin.chat.board_comment";
/// What an event still looks like when this client could not decrypt it.
const ENCRYPTED: &str = "m.room.encrypted";
/// How Matrix says an event is gone.
const REDACTION: &str = "m.room.redaction";

/// The events a sync batch's redactions took away.
///
/// Separate from `classify_room_change` because it answers a different
/// question. Classification asks what a consumer should re-read; this asks what
/// the cache is now holding that no longer exists — and a batch of nothing but
/// redactions classifies as ACTIVITY, the one kind every consumer is entitled
/// to skip. A comment the user deleted would sit in the cache, and on the
/// board, for the rest of the session.
///
/// Both places the spec has put the target are read. `redacts` sits at the top
/// level up to room version 10 and inside `content` from 11 onwards, and which
/// one arrives is a property of the ROOM rather than of the client — so reading
/// only one of them ignores every redaction from half the rooms in a
/// deployment, silently and forever.
pub fn redacted_event_ids<'t, T: 't>(
    timeline: impl IntoIterator<Item = &'t Raw<T>>,
) -> Vec<String> {
    let mut out = Vec::new();
    for event in timeline {
        if event_type(event).as_deref() != Some(REDACTION) {
            continue;
        }
        let target = event
            .get_field::<String>("redacts")
            .ok()
            .flatten()
            .or_else(|| redacts_in_content(event));
        // A redaction naming nothing has taken nothing away, and there is no
        // target to guess at. Dropping it beats removing something else.
        if let Some(target) = target {
            out.push(target);
        }
    }
    out
}

/// The room-version-11 placement: `redacts` inside `content`.
fn redacts_in_content<T>(event: &Raw<T>) -> Option<String> {
    event
        .get_field::<serde_json::Value>("content")
        .ok()
        .flatten()?
        .get("redacts")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
}

/// Whether this batch moved a room's board comments.
///
/// A SEPARATE question from what the batch classifies as, and it has to be:
/// classification is a precedence — a power-level change outranks everything,
/// and rightly, because a consumer must fail closed on it. But precedence means
/// one signal cannot carry two facts, and a batch that demotes someone AND
/// carries a comment moved both. Answering them apart is what lets the wire
/// keep its precedence while the comment cache still hears about the comment.
pub fn timeline_touches_comments<'t, T: 't>(
    timeline: impl IntoIterator<Item = &'t Raw<T>>,
) -> bool {
    timeline.into_iter().any(|event| {
        matches!(
            event_type(event).as_deref(),
            // Still encrypted means this client could not read it, so it MIGHT
            // be a comment and there is no way to tell — the same reasoning the
            // classifier applies.
            Some(BOARD_COMMENT) | Some(ENCRYPTED)
        )
    })
}

/// Whether a batch needs a comment signal of its own, beside its own class.
///
/// A batch already classified as `Comments` says so on the wire. Any other
/// class outranks it, so the comment goes unannounced unless it is sent
/// separately — and a board surface that never hears about it shows a stale
/// thread until something unrelated touches the room.
pub fn needs_extra_comment_signal(primary: &RoomChange, comments_moved: bool) -> bool {
    comments_moved && *primary != RoomChange::Comments
}

/// Classifies a sync batch by scanning BOTH the state block and the timeline.
///
/// Matrix delivers state events in the timeline as well as the state block —
/// which block they land in depends on ordering, not on the kind of event. A
/// classifier reading only `state` calls a timeline-delivered power-level change
/// "activity", and a consumer that ignores activity then keeps a grant its user
/// has already lost, indefinitely.
///
/// Precedence is permissions > structural > comments > activity: a batch
/// carrying a power-level change alongside messages IS a permission change, and
/// one carrying a comment alongside chatter IS a comment change — the board
/// surface has to hear about it, and activity is the kind consumers skip.
///
/// Activity is the ONLY classification a consumer may ignore, so it must be
/// earned, never defaulted to. An event is activity only on positive evidence
/// that it is one: a readable type that is not `m.room.power_levels`, and no
/// `state_key`. Anything unreadable — and anything from the state block, whose
/// provenance alone makes it state — falls back to structural.
pub fn classify_room_change<'s, 't, S: 's, T: 't>(
    state: impl IntoIterator<Item = &'s Raw<S>>,
    timeline: impl IntoIterator<Item = &'t Raw<T>>,
) -> RoomChange {
    let mut structural = false;
    let mut comments = false;

    // The state block carries nothing BUT state events, so membership in it is
    // already the answer. Reading fields here could only downgrade that.
    for event in state {
        structural = true;
        if is_power_levels(event) {
            return RoomChange::Permissions;
        }
    }

    for event in timeline {
        match event_type(event) {
            Some(event_type) if event_type == POWER_LEVELS => return RoomChange::Permissions,
            // Board comments ride the timeline and carry no state key, so
            // without this they land in "activity" — the one kind the board
            // surface, like everything else, is entitled to ignore.
            //
            // A DECRYPTED comment arrives here already bearing this type:
            // `TimelineEvent::raw()` returns the decrypted event, so an
            // encrypted room whose keys are present classifies correctly.
            Some(event_type) if event_type == BOARD_COMMENT => comments = true,
            // Still encrypted means this client could not read it, so it MIGHT
            // be a comment and there is no way to tell. Treated as one: a
            // missed comment is invisible until something unrelated refreshes,
            // whereas a needless read costs one listing. The cost is bounded by
            // how often decryption fails, which is exceptional rather than
            // per-message — unlike classifying every encrypted event this way.
            Some(event_type) if event_type == ENCRYPTED => comments = true,
            // An unreadable type is not evidence of a message. It could be the
            // power-level change this whole function exists to catch, so it
            // must not resolve to the one class consumers skip.
            None => structural = true,
            // A `state_key` is what makes an event a state event; messages have
            // none. Reading the field beats listing known types, which would
            // misclassify anything unrecognised as activity.
            Some(_) => {
                if carries_state_key(event) {
                    structural = true;
                }
            }
        }
    }

    if structural {
        RoomChange::Structural
    } else if comments {
        RoomChange::Comments
    } else {
        RoomChange::Activity
    }
}

fn is_power_levels<T>(event: &Raw<T>) -> bool {
    event_type(event).as_deref() == Some(POWER_LEVELS)
}

/// The `type` field, or `None` when it is absent, non-string, or the event's
/// JSON does not parse.
///
/// Raw rather than deserialized: an event ruma does not recognise must still be
/// classifiable, and `m.room.power_levels` is readable as text whether or not
/// its content is well formed.
fn event_type<T>(event: &Raw<T>) -> Option<String> {
    event.get_field::<String>("type").ok().flatten()
}

/// Whether the event carries a `state_key` — the field that makes an event a
/// state event rather than a message.
///
/// Read as `String`, the type the spec gives it, so that a `state_key` of the
/// wrong JSON type surfaces as an error rather than as a value. Reading it as
/// an untyped `Value` would accept any shape and leave the error arm below
/// unreachable — and untestable.
fn carries_state_key<T>(event: &Raw<T>) -> bool {
    match event.get_field::<String>("state_key") {
        Ok(Some(_)) => true,
        Ok(None) => false,
        // Unreadable is not absent. Concluding "no state_key" from a parse
        // failure is exactly the inference that turns a demotion into activity.
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use crate::state::{AppState, CommentLoadKind, CommentReadPlan};

    #[tokio::test]
    async fn room_keys_arriving_rebuild_rather_than_top_up() {
        let state = AppState::default();
        let room = matrix_sdk::ruma::RoomId::parse("!r:example.org").unwrap();
        // A reader who has paged back: the windows behind them were walked when
        // some events could not be read.
        let claim = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![],
                Some("t1".to_owned()),
            )
            .await
            .unwrap();

        super::invalidate_for_room_keys(&state, &room).await;

        // Marked merely stale, the next read re-reads the newest page — and
        // the comment that just became readable is not there.
        match state.comment_read_plan(&room).await {
            CommentReadPlan::Rebuild(_) => {}
            _ => panic!("keys arriving must rebuild the walked history"),
        }
    }

    use super::{
        account_data_payload, classify_room_change, needs_extra_comment_signal, redacted_event_ids,
        rooms_from_keys, run_until_sync_ends, timeline_touches_comments, RoomChange, RoomKeyInfo,
    };
    use matrix_sdk::ruma::events::{AnySyncStateEvent, AnySyncTimelineEvent};
    use matrix_sdk::ruma::serde::Raw;
    use matrix_sdk::ruma::RoomId;
    use serde_json::{json, Value};

    /// A state event as the server sends it: `state_key` present, even if "".
    fn state_event(event_type: &str) -> Value {
        json!({ "type": event_type, "state_key": "", "content": {} })
    }

    /// A board comment: a timeline event with no state key.
    fn comment() -> Value {
        json!({
            "type": "us.teambespin.chat.board_comment",
            "content": { "board_id": "b1", "node_id": "n1", "body": "hi" },
        })
    }

    /// A message. The absence of `state_key` is the whole distinction.
    fn message() -> Value {
        json!({ "type": "m.room.message", "content": { "body": "hi" } })
    }

    fn state_block(events: &[Value]) -> Vec<Raw<AnySyncStateEvent>> {
        events
            .iter()
            .map(|event| Raw::new(event).unwrap().cast_unchecked())
            .collect()
    }

    fn timeline(events: &[Value]) -> Vec<Raw<AnySyncTimelineEvent>> {
        events
            .iter()
            .map(|event| Raw::new(event).unwrap().cast_unchecked())
            .collect()
    }

    fn classify(state: &[Value], timeline_events: &[Value]) -> RoomChange {
        classify_room_change(&state_block(state), &timeline(timeline_events))
    }

    #[test]
    fn power_levels_in_the_state_block_are_permissions() {
        assert_eq!(
            classify(&[state_event("m.room.power_levels")], &[]),
            RoomChange::Permissions
        );
    }

    /// The regression this classifier exists for. Which block a state event
    /// lands in is an ordering detail of the sync, not a property of the event:
    /// a demotion arriving on the timeline is the SAME demotion.
    #[test]
    fn power_levels_on_the_timeline_are_permissions() {
        assert_eq!(
            classify(&[], &[state_event("m.room.power_levels")]),
            RoomChange::Permissions
        );
    }

    /// The realistic delivery: a demotion lands in the same batch as chatter.
    /// Classified as activity, a capability-gated consumer ignores it entirely.
    #[test]
    fn power_levels_beat_messages_in_the_same_timeline() {
        assert_eq!(
            classify(
                &[],
                &[message(), state_event("m.room.power_levels"), message()]
            ),
            RoomChange::Permissions
        );
    }

    #[test]
    fn power_levels_beat_structural_changes() {
        assert_eq!(
            classify(
                &[state_event("m.room.topic")],
                &[state_event("m.room.power_levels")]
            ),
            RoomChange::Permissions
        );
    }

    #[test]
    fn timeline_delivered_topic_and_membership_are_structural() {
        assert_eq!(
            classify(&[], &[state_event("m.room.topic")]),
            RoomChange::Structural
        );
        assert_eq!(
            classify(&[], &[state_event("m.room.member")]),
            RoomChange::Structural
        );
    }

    #[test]
    fn structural_beats_messages() {
        assert_eq!(
            classify(&[], &[message(), state_event("m.room.member")]),
            RoomChange::Structural
        );
    }

    /// A board comment carries no state key, so without its own branch it
    /// lands in "activity" — which every consumer, including the board
    /// surface, is entitled to skip.
    #[test]
    fn a_board_comment_is_its_own_kind() {
        assert_eq!(
            classify(&[], &[message(), comment(), message()]),
            RoomChange::Comments
        );
    }

    #[test]
    fn structural_changes_outrank_a_comment() {
        // The broad answer wins: a membership change invalidates everything a
        // comment would have, and more.
        assert_eq!(
            classify(&[], &[comment(), state_event("m.room.member")]),
            RoomChange::Structural
        );
    }

    #[test]
    fn power_levels_outrank_a_comment() {
        assert_eq!(
            classify(&[], &[comment(), state_event("m.room.power_levels")]),
            RoomChange::Permissions
        );
    }

    /// The sync loop passes `TimelineEvent::raw()`, which returns the DECRYPTED
    /// event when the SDK could decrypt it — so a comment in an encrypted room
    /// reaches the classifier bearing its real type, exactly as an unencrypted
    /// one does. This is the case that covers it.
    #[test]
    fn a_decrypted_comment_looks_like_any_other() {
        assert_eq!(classify(&[], &[comment()]), RoomChange::Comments);
    }

    #[test]
    fn an_undecryptable_event_might_be_a_comment() {
        // Keys have not arrived, so this client cannot tell what it is. A
        // missed comment stays invisible until something unrelated refreshes;
        // a needless read costs one listing, and only for events that failed to
        // decrypt at all.
        assert_eq!(
            classify(&[], &[json!({ "type": "m.room.encrypted", "content": {} })]),
            RoomChange::Comments
        );
    }

    #[test]
    fn an_undecryptable_event_does_not_outrank_real_information() {
        // It is a guess, so anything the classifier actually knows wins.
        assert_eq!(
            classify(
                &[],
                &[
                    json!({ "type": "m.room.encrypted", "content": {} }),
                    state_event("m.room.power_levels"),
                ]
            ),
            RoomChange::Permissions
        );
        assert_eq!(
            classify(
                &[],
                &[
                    json!({ "type": "m.room.encrypted", "content": {} }),
                    state_event("m.room.member"),
                ]
            ),
            RoomChange::Structural
        );
    }

    #[test]
    fn messages_alone_are_activity() {
        assert_eq!(classify(&[], &[message(), message()]), RoomChange::Activity);
    }

    /// Receipts and tags arrive in neither block, so an otherwise empty batch
    /// must stay activity — the cheap classification a busy room repeats.
    #[test]
    fn an_empty_batch_is_activity() {
        assert_eq!(classify(&[], &[]), RoomChange::Activity);
    }

    /// An event whose `type` is missing or non-string must not read as a
    /// message. It still has a `state_key`, so it invalidates structurally.
    #[test]
    fn a_malformed_state_event_is_still_structural() {
        assert_eq!(
            classify(&[], &[json!({ "state_key": "", "content": {} })]),
            RoomChange::Structural
        );
        assert_eq!(
            classify(&[], &[json!({ "type": 7, "state_key": "", "content": {} })]),
            RoomChange::Structural
        );
    }

    /// A `state_key` of "" is falsy in the JS layer this bridges to. Reading
    /// presence rather than truthiness is what keeps room-wide state events —
    /// including power levels — from being mistaken for messages.
    #[test]
    fn an_empty_state_key_still_marks_a_state_event() {
        assert_eq!(
            classify(&[], &[json!({ "type": "m.room.name", "state_key": "" })]),
            RoomChange::Structural
        );
    }

    /// Provenance is enough. The state block carries only state events, so
    /// reading fields off one could only ever downgrade what its position
    /// already proves — and a shape that surprises the parser is the case where
    /// that downgrade would be wrong.
    #[test]
    fn every_state_block_event_is_structural_whatever_its_fields() {
        assert_eq!(classify(&[json!({})], &[]), RoomChange::Structural);
        assert_eq!(
            classify(&[json!({ "content": { "body": "x" } })], &[]),
            RoomChange::Structural
        );
        // No `state_key`, and a type that reads as a message. Still structural:
        // the block it arrived in outranks what its fields claim.
        assert_eq!(classify(&[message()], &[]), RoomChange::Structural);
    }

    /// Activity is the one class `OpenBoard` ignores outright, so it needs
    /// positive evidence. An event with no readable `type` might BE the
    /// power-level change — silence on it is the failure this guards.
    #[test]
    fn an_unreadable_timeline_event_is_structural_not_activity() {
        // Nothing readable at all.
        assert_eq!(classify(&[], &[json!({})]), RoomChange::Structural);
        // No `type` and no `state_key` — the case that previously read as a
        // plain message and was dropped.
        assert_eq!(
            classify(&[], &[json!({ "content": { "body": "x" } })]),
            RoomChange::Structural
        );
        // A `type` of the wrong JSON type is unreadable, not absent.
        assert_eq!(
            classify(&[], &[json!({ "type": 7, "content": {} })]),
            RoomChange::Structural
        );
        assert_eq!(
            classify(&[], &[json!({ "type": null, "content": {} })]),
            RoomChange::Structural
        );
    }

    /// A `state_key` of the wrong JSON type is unreadable, not absent — and an
    /// event that is genuinely state must not be demoted to activity because
    /// its key failed to parse.
    #[test]
    fn an_unreadable_state_key_is_structural() {
        assert_eq!(
            classify(&[], &[json!({ "type": "m.room.name", "state_key": 7 })]),
            RoomChange::Structural
        );
        assert_eq!(
            classify(
                &[],
                &[json!({ "type": "m.room.name", "state_key": { "nested": true } })]
            ),
            RoomChange::Structural
        );
    }

    /// The conservative fallback must not outrank a real demotion: falling back
    /// to structural on a malformed sibling cannot mask permissions.
    #[test]
    fn permissions_still_win_over_a_malformed_sibling() {
        assert_eq!(
            classify(&[json!({})], &[state_event("m.room.power_levels")]),
            RoomChange::Permissions
        );
        assert_eq!(
            classify(
                &[],
                &[json!({}), state_event("m.room.power_levels"), json!({})]
            ),
            RoomChange::Permissions
        );
    }

    fn redacted(events: &[Value]) -> Vec<String> {
        redacted_event_ids(&timeline(events))
    }

    /// Room versions up to 10 put the target at the top level.
    #[test]
    fn a_batch_can_move_permissions_and_comments_at_once() {
        let events = timeline(&[
            json!({ "type": "m.room.power_levels", "state_key": "", "content": {} }),
            json!({ "type": "us.teambespin.chat.board_comment", "content": {} }),
        ]);

        // The CLASS is permissions, and must be: a consumer gating on
        // capabilities has to fail closed on a demotion, so nothing may outrank
        // it. An open board keeping revoked capabilities is the worst outcome
        // here by some distance.
        assert_eq!(
            classify_room_change(std::iter::empty::<&Raw<Value>>(), events.iter()),
            RoomChange::Permissions
        );
        // And the comment moved all the same. One signal cannot carry both, so
        // the second fact has to be asked for separately or it is simply lost.
        assert!(timeline_touches_comments(events.iter()));
        assert!(needs_extra_comment_signal(&RoomChange::Permissions, true));
    }

    #[test]
    fn a_batch_that_is_already_about_comments_needs_no_second_signal() {
        // It says so on the wire itself. A duplicate would make every comment
        // re-read the room twice.
        assert!(!needs_extra_comment_signal(&RoomChange::Comments, true));
    }

    #[test]
    fn an_ordinary_batch_needs_no_comment_signal() {
        assert!(!timeline_touches_comments(
            timeline(&[json!({ "type": "m.room.message", "content": {} })]).iter()
        ));
        assert!(!needs_extra_comment_signal(&RoomChange::Activity, false));
    }

    #[test]
    fn an_unreadable_event_is_treated_as_a_possible_comment() {
        // This client could not decrypt it, so it MIGHT be one and there is no
        // way to tell. A missed comment is invisible until something unrelated
        // refreshes; a needless read costs one listing.
        assert!(timeline_touches_comments(
            timeline(&[json!({ "type": "m.room.encrypted", "content": {} })]).iter()
        ));
    }

    #[test]
    fn a_redaction_names_its_target_at_the_top_level() {
        assert_eq!(
            redacted(&[json!({ "type": "m.room.redaction", "redacts": "$c", "content": {} })]),
            vec!["$c".to_owned()]
        );
    }

    /// Room version 11 moved it inside `content`. Which shape arrives is a
    /// property of the ROOM, so a client reading only the other one drops every
    /// redaction from half a deployment's rooms — and the comment stays on the
    /// board for the rest of the session.
    #[test]
    fn a_redaction_names_its_target_inside_content() {
        assert_eq!(
            redacted(&[json!({ "type": "m.room.redaction", "content": { "redacts": "$c" } })]),
            vec!["$c".to_owned()]
        );
    }

    #[test]
    fn every_redaction_in_a_batch_is_collected() {
        assert_eq!(
            redacted(&[
                message(),
                json!({ "type": "m.room.redaction", "redacts": "$a", "content": {} }),
                comment(),
                json!({ "type": "m.room.redaction", "content": { "redacts": "$b" } }),
            ]),
            vec!["$a".to_owned(), "$b".to_owned()]
        );
    }

    #[test]
    fn ordinary_traffic_redacts_nothing() {
        assert!(redacted(&[message(), comment(), state_event("m.room.member")]).is_empty());
        assert!(redacted(&[]).is_empty());
    }

    /// Only an actual redaction may remove anything. `events_default` is 0, so
    /// any member of the room can send an event of any type they like — and
    /// honouring a `redacts` field wherever it appears would let one of them
    /// take a comment off everyone else's board by naming it in content the
    /// homeserver never authorized as a redaction.
    #[test]
    fn a_redacts_field_on_something_that_is_not_a_redaction_is_ignored() {
        assert!(redacted(&[json!({ "type": "m.room.message", "redacts": "$c" })]).is_empty());
        assert!(redacted(&[
            json!({ "type": "us.teambespin.chat.board_comment", "content": { "redacts": "$c" } })
        ])
        .is_empty());
    }

    /// A redaction naming nothing has taken nothing away. Falling back to some
    /// other field would remove an event nobody redacted, which the cache has
    /// no way to get back short of a leave.
    #[test]
    fn a_redaction_naming_nothing_removes_nothing() {
        assert!(redacted(&[json!({ "type": "m.room.redaction", "content": {} })]).is_empty());
        assert!(
            redacted(&[json!({ "type": "m.room.redaction", "redacts": 7, "content": {} })])
                .is_empty()
        );
        assert!(redacted(&[
            json!({ "type": "m.room.redaction", "content": { "redacts": { "id": "$c" } } })
        ])
        .is_empty());
    }

    /// Whether the task finishes within a bounded number of scheduler turns.
    ///
    /// Bounded rather than awaited: the failure this guards against is a task
    /// that never ends, and awaiting it would hang the suite rather than fail
    /// it.
    async fn settles(task: &tokio::task::JoinHandle<()>) -> bool {
        for _ in 0..64 {
            if task.is_finished() {
                return true;
            }
            tokio::task::yield_now().await;
        }
        false
    }

    fn signal() -> (
        tokio::sync::oneshot::Sender<()>,
        tokio::sync::oneshot::Receiver<()>,
    ) {
        tokio::sync::oneshot::channel()
    }

    #[tokio::test]
    async fn the_task_ends_when_sync_ends() {
        let (end_sync, sync_ends) = signal();
        let (_hold_watcher, watcher_never_ends) = signal();
        let finished = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = finished.clone();

        let task = tokio::spawn(async move {
            run_until_sync_ends(
                async {
                    let _ = sync_ends.await;
                },
                async {
                    let _ = watcher_never_ends.await;
                },
            )
            .await;
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        let _ = end_sync.send(());
        assert!(settles(&task).await, "the task must end when sync ends");

        // The sync loop only returns on a FATAL error. Waiting for the key
        // watcher as well would park this task forever on a session whose room
        // synchronisation is dead — and keep it emitting invalidations.
        assert!(finished.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn the_watcher_ending_does_not_end_the_task() {
        let (end_sync, sync_ends) = signal();
        let finished = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = finished.clone();

        let task = tokio::spawn(async move {
            run_until_sync_ends(
                async {
                    let _ = sync_ends.await;
                },
                // Returns at once, exactly as it does for an unencrypted
                // session with no olm machine.
                async {},
            )
            .await;
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        tokio::task::yield_now().await;
        assert!(
            !finished.load(std::sync::atomic::Ordering::SeqCst),
            "no keys to watch is not a reason to stop syncing"
        );

        let _ = end_sync.send(());
        assert!(settles(&task).await, "the task must end when sync ends");
        assert!(finished.load(std::sync::atomic::Ordering::SeqCst));
    }

    fn key_for(room: &str, session: &str) -> RoomKeyInfo {
        use matrix_sdk_base::crypto::types::EventEncryptionAlgorithm;
        use matrix_sdk_base::crypto::vodozemac::Curve25519PublicKey;
        RoomKeyInfo {
            algorithm: EventEncryptionAlgorithm::MegolmV1AesSha2,
            room_id: RoomId::parse(room).expect("valid room id"),
            sender_key: Curve25519PublicKey::from_bytes([0u8; 32]),
            session_id: session.to_owned(),
        }
    }

    /// A room key arrives as a TO-DEVICE event, which the sync loop never sees
    /// — so without this path an encrypted comment that landed before its key
    /// stays invisible until something unrelated touches the room.
    #[test]
    fn a_received_key_names_its_room() {
        let rooms = rooms_from_keys(&[key_for("!a:example.org", "s1")]);
        assert_eq!(rooms.len(), 1);
        assert_eq!(rooms[0].as_str(), "!a:example.org");
    }

    #[test]
    fn many_keys_for_one_room_signal_it_once() {
        // A key backfill delivers a session per encrypted batch. Emitting per
        // key would turn one recovery into a listing per session.
        let rooms = rooms_from_keys(&[
            key_for("!a:example.org", "s1"),
            key_for("!a:example.org", "s2"),
            key_for("!a:example.org", "s3"),
        ]);
        assert_eq!(rooms.len(), 1);
    }

    #[test]
    fn keys_for_several_rooms_signal_each_once_in_order() {
        let rooms = rooms_from_keys(&[
            key_for("!a:example.org", "s1"),
            key_for("!b:example.org", "s2"),
            key_for("!a:example.org", "s3"),
        ]);
        let ids: Vec<&str> = rooms.iter().map(|r| r.as_str()).collect();
        assert_eq!(ids, vec!["!a:example.org", "!b:example.org"]);
    }

    #[test]
    fn no_keys_signal_nothing() {
        assert!(rooms_from_keys(&[]).is_empty());
    }

    #[test]
    fn wire_values_match_the_data_layer_contract() {
        assert_eq!(RoomChange::Permissions.wire_value(), Some("permissions"));
        assert_eq!(RoomChange::Activity.wire_value(), Some("activity"));
        // Structural omits the field: consumers treat "no classification" as
        // "refresh", which is the safe default for an unrecognised delta.
        assert_eq!(RoomChange::Structural.wire_value(), None);
    }

    #[test]
    fn account_data_payload_carries_event_type() {
        let payload = account_data_payload("us.teambespin.chat.channel_sections");
        assert_eq!(payload["type"], "account_data.updated");
        assert_eq!(payload["eventType"], "us.teambespin.chat.channel_sections");
    }
}
