//! Message search via the homeserver's `/search` endpoint. The query LANGUAGE (parsing operators,
//! the free-text needle, the event-level `from:`/`before:`/`type:`/`has:` filters, sort) is owned
//! by the TS layer, which reuses the SHARED parser/matcher so web + native behave identically. This
//! command receives the already-parsed pieces and does the two things only the native client can:
//! resolve `in:`/`in-space:` + the explicit scope against the LIVE room list, then run the server
//! search. (A client-side encrypted-room index + typo-tolerant fuzzy fallback remain the web's
//! extras — deferred; filter-only queries with no free-text term return empty here.)

use crate::dto::{search_result_to_hit, SearchHitDto, SearchPageDto};
use crate::error::AppError;
use crate::state::AppState;
use matrix_sdk::ruma::{OwnedRoomId, RoomId};
use matrix_sdk::{Client, Room};
use serde::Deserialize;
use std::collections::HashSet;
use tauri::State;

/// The search scope, mirroring the TS `SearchScope` tagged union.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SearchScope {
    Global,
    Space { id: String },
    Room { id: String },
}

/// The active (non-tombstoned) direct child room ids of a space.
async fn space_child_room_ids(space: &Room) -> Vec<OwnedRoomId> {
    use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
    let events = space
        .get_state_events_static::<SpaceChildEventContent>()
        .await
        .unwrap_or_default();
    events
        .iter()
        .filter_map(|raw| {
            let ev = raw.deserialize().ok()?;
            let orig = ev.as_sync()?.as_original()?;
            (!orig.content.via.is_empty()).then(|| orig.state_key.clone())
        })
        .collect()
}

/// Whether a room matches any of the `in:`/`in-space:` refs by id / name / canonical alias
/// (case-insensitive) — the Rust mirror of the shared `roomMatchesRef`.
fn room_matches_any(room: &Room, refs: &[String]) -> bool {
    let id = room.room_id().as_str().to_lowercase();
    let name = room.name().map(|n| n.to_lowercase());
    let alias = room.canonical_alias().map(|a| a.as_str().to_lowercase());
    refs.iter().any(|r| {
        let v = r.trim().to_lowercase();
        id == v || name.as_deref() == Some(v.as_str()) || alias.as_deref() == Some(v.as_str())
    })
}

/// Resolve the room allow-set (mirrors the shared `resolveSearchScope` + `applySpaceScope`):
/// - `None` → search everywhere (no `in:`/`in-space:` operators and a global scope).
/// - `Some(set)` → restrict to `set`; an EMPTY set means the operators/scope matched nothing, so
///   the caller short-circuits to no results (never a silent widen-to-global).
async fn resolve_allowed_rooms(
    client: &Client,
    room_refs: &[String],
    space_refs: &[String],
    scope: &SearchScope,
) -> Option<HashSet<OwnedRoomId>> {
    // Operator-derived set from in:/in-space: (OR within each operator).
    let operator_set: Option<HashSet<OwnedRoomId>> = if room_refs.is_empty()
        && space_refs.is_empty()
    {
        None
    } else {
        let mut set = HashSet::new();
        for room in client.joined_rooms() {
            if !room_refs.is_empty() && !room.is_space() && room_matches_any(&room, room_refs) {
                set.insert(room.room_id().to_owned());
            }
            if !space_refs.is_empty() && room.is_space() && room_matches_any(&room, space_refs) {
                set.extend(space_child_room_ids(&room).await);
            }
        }
        Some(set)
    };
    // Explicit scope set from the UI scope selector.
    let scope_set: Option<HashSet<OwnedRoomId>> = match scope {
        SearchScope::Global => None,
        SearchScope::Room { id } => Some(RoomId::parse(id).ok().into_iter().collect()),
        SearchScope::Space { id } => match RoomId::parse(id).ok().and_then(|r| client.get_room(&r))
        {
            Some(space) => Some(space_child_room_ids(&space).await.into_iter().collect()),
            None => Some(HashSet::new()), // unknown space → empty (no results), never global
        },
    };
    // Intersect the two constraints (each present one narrows further).
    match (operator_set, scope_set) {
        (None, s) => s,
        (Some(o), None) => Some(o),
        (Some(o), Some(s)) => Some(o.intersection(&s).cloned().collect()),
    }
}

/// Search messages (search) via the homeserver `/search`. `term` is the already-stripped free-text
/// needle; `room_refs`/`space_refs` are the parsed `in:`/`in-space:` operators; `scope` is the UI
/// scope. Event-level filters + final sort are applied by the caller (shared matcher).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn search(
    state: State<'_, AppState>,
    term: String,
    room_refs: Vec<String>,
    space_refs: Vec<String>,
    scope: SearchScope,
    sort: String,
    cursor: Option<String>,
    limit: usize,
) -> Result<SearchPageDto, AppError> {
    use matrix_sdk::ruma::api::client::filter::RoomEventFilter;
    use matrix_sdk::ruma::api::client::search::search_events::v3::{
        Categories, Criteria, OrderBy, Request,
    };
    use matrix_sdk::ruma::UInt;
    // Shared pagination invariant: a non-positive page size is InvalidInput (web + in-memory too).
    if limit == 0 {
        return Err(AppError::of("InvalidInput", "limit must be positive"));
    }
    let empty = || SearchPageDto {
        items: Vec::new(),
        next_cursor: None,
    };
    // The homeserver `/search` needs a text term; a filter-only query is the web's local scan (an
    // encrypted-index feature not built natively), so it yields nothing rather than an error.
    if term.trim().is_empty() {
        return Ok(empty());
    }
    let client = state.require_client().await?;
    let allowed = resolve_allowed_rooms(&client, &room_refs, &space_refs, &scope).await;
    // Refs/scope present but matched no room → no results (short-circuit, never widen to global).
    if matches!(&allowed, Some(set) if set.is_empty()) {
        return Ok(empty());
    }
    let mut filter = RoomEventFilter::default();
    filter.limit = UInt::new(limit as u64);
    filter.rooms = allowed.map(|set| set.into_iter().collect());
    let mut criteria = Criteria::new(term);
    criteria.filter = filter;
    // Server order: Recent for recent/oldest (the caller flips oldest), Rank for relevance.
    criteria.order_by = Some(match sort.as_str() {
        "recent" | "oldest" => OrderBy::Recent,
        _ => OrderBy::Rank,
    });
    let mut categories = Categories::new();
    categories.room_events = Some(criteria);
    let mut request = Request::new(categories);
    request.next_batch = cursor;
    // `?` routes through From<HttpError> so a 403/5xx / server-doesn't-support-search classifies.
    let resp = client.send(request).await?;
    let room_events = resp.search_categories.room_events;
    let mut items: Vec<SearchHitDto> = Vec::new();
    for result in &room_events.results {
        if let Some(hit) = search_result_to_hit(result, &client).await {
            items.push(hit);
        }
    }
    Ok(SearchPageDto {
        items,
        next_cursor: room_events.next_batch,
    })
}
