use axum::{
    Json,
    extract::{Path, State},
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::audit;
use crate::auth::{ClientIp, Session, require_current};
use crate::dto::{self, DONE, Done, ServerMsg};
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::rooms::{self, MODERATOR, Room};
use crate::state::{AppState, Tx};
use crate::util::{check_hex_id, now_ms};

const KINDS: [&str; 4] = ["board", "design", "retro", "doc"];
const MAX_DOCS: u64 = 1000;
const MAX_META: usize = 16 * 1024;
const MAX_UPDATE: usize = 1536 * 1024;
pub const MAX_SNAPSHOT: usize = 24 * 1024 * 1024;
pub const RESTORE_MS: u64 = 30 * 24 * 3_600_000;

#[derive(Serialize, Deserialize, Clone)]
pub struct Doc {
    pub id: String,
    pub room: String,
    pub kind: String,
    pub meta: String,
    pub meta_epoch: u32,
    pub creator: String,
    pub created: u64,
    pub updated: u64,
    pub seq: u64,
    pub base: u64,
    pub live: bool,
    pub frozen: bool,
    pub deleted: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Update {
    pub seq: u64,
    pub epoch: u32,
    pub from: String,
    pub ts: u64,
    pub ct: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Snapshot {
    pub seq: u64,
    pub epoch: u32,
    pub ct: String,
}

fn doc_path(room: &str, id: &str) -> String {
    format!("dc/d/{room}/{id}")
}

fn load(tx: &Tx<'_>, room: &str, id: &str) -> ApiResult<Doc> {
    check_hex_id(id)?;
    tx.get_json(&doc_path(room, id))?.ok_or(ApiError::NotFound)
}

fn save(tx: &Tx<'_>, doc: &Doc) -> ApiResult<()> {
    tx.put_json(&doc_path(&doc.room, &doc.id), doc)
}

fn all(tx: &Tx<'_>, room: &str) -> ApiResult<Vec<Doc>> {
    Ok(tx
        .list_json(&format!("dc/d/{room}/"), None, usize::MAX >> 1)?
        .into_iter()
        .map(|(_, d)| d)
        .collect())
}

fn erase(tx: &Tx<'_>, doc: &Doc) -> ApiResult<()> {
    tx.del_prefix(&format!("dc/u/{}/", doc.id))?;
    tx.del(&format!("dc/s/{}", doc.id))?;
    tx.del(&doc_path(&doc.room, &doc.id))?;
    Ok(())
}

pub fn erase_room(tx: &Tx<'_>, room: &str) -> ApiResult<()> {
    for doc in all(tx, room)? {
        erase(tx, &doc)?;
    }
    Ok(())
}

fn check_epoch(room: &Room, epoch: u32) -> ApiResult<()> {
    rooms::fresh_key(room)?;
    if epoch != room.epoch {
        return Err(ApiError::Conflict(
            "epoch_taken",
            json!({ "epoch": room.epoch }),
        ));
    }
    Ok(())
}

pub async fn list(
    State(st): State<AppState>,
    session: Session,
    Path(room): Path<String>,
) -> ApiResult<Json<dto::DocList>> {
    st.tx(|tx| {
        rooms::access(tx, &room, &session.uid)?;
        Ok(Json(dto::DocList {
            docs: all(tx, &room)?,
        }))
    })
}

#[derive(Serialize, Deserialize)]
pub struct CreateReq {
    pub id: String,
    pub kind: String,
    pub epoch: u32,
    pub meta: String,
    pub ct: Option<String>,
}

pub async fn create(
    State(st): State<AppState>,
    session: Session,
    Path(room): Path<String>,
    ApiJson(req): ApiJson<CreateReq>,
) -> ApiResult<Json<Doc>> {
    check_hex_id(&req.id).map_err(|_| ApiError::bad("invalid document id"))?;
    if !KINDS.contains(&req.kind.as_str()) {
        return Err(ApiError::bad("unknown document kind"));
    }
    if req.meta.len() > MAX_META || req.ct.as_ref().is_some_and(|ct| ct.len() > MAX_SNAPSHOT) {
        return Err(ApiError::TooLarge);
    }
    let (doc, who) = st.tx(|tx| {
        require_current(tx, &session)?;
        let (room, _) = rooms::edit_access(tx, &room, &session.uid)?;
        if room.kind == "space" {
            return Err(ApiError::bad("a space has no documents"));
        }
        if !room.boards {
            return Err(ApiError::Forbidden(
                "Boards and documents are switched off in this room.",
            ));
        }
        check_epoch(&room, req.epoch)?;
        let existing = all(tx, &room.id)?;
        if existing.len() as u64 >= MAX_DOCS {
            return Err(ApiError::TooLarge);
        }
        if existing.iter().any(|d| d.id == req.id) {
            return Err(ApiError::Conflict("doc_exists", json!({})));
        }
        let live = req.kind == "retro";
        if live && let Some(d) = existing.iter().find(|d| d.live && d.deleted.is_none()) {
            return Err(ApiError::Conflict("retro_live", json!({ "doc": d.id })));
        }
        let now = now_ms();
        let doc = Doc {
            id: req.id,
            room: room.id.clone(),
            kind: req.kind,
            meta: req.meta,
            meta_epoch: req.epoch,
            creator: session.uid.clone(),
            created: now,
            updated: now,
            seq: 0,
            base: 0,
            live,
            frozen: false,
            deleted: None,
        };
        if let Some(ct) = req.ct {
            tx.put_json(
                &format!("dc/s/{}", doc.id),
                &Snapshot {
                    seq: 0,
                    epoch: req.epoch,
                    ct,
                },
            )?;
        }
        save(tx, &doc)?;
        let who = rooms::joined(tx, &room.id)?;
        Ok((doc, who))
    })?;
    st.push_users(&who, None, &ServerMsg::Doc { doc: doc.clone() });
    Ok(Json(doc))
}

pub async fn open(
    State(st): State<AppState>,
    session: Session,
    Path((room, id)): Path<(String, String)>,
) -> ApiResult<Json<dto::DocState>> {
    st.tx(|tx| {
        rooms::access(tx, &room, &session.uid)?;
        let doc = load(tx, &room, &id)?;
        let updates = tx
            .list_json::<Update>(&format!("dc/u/{id}/"), None, usize::MAX >> 1)?
            .into_iter()
            .map(|(_, u)| u)
            .collect();
        Ok(Json(dto::DocState {
            doc,
            snapshot: tx.get_json(&format!("dc/s/{id}"))?,
            updates,
        }))
    })
}

#[derive(Serialize, Deserialize)]
pub struct AppendReq {
    pub epoch: u32,
    pub ct: String,
}

pub async fn append(
    State(st): State<AppState>,
    session: Session,
    Path((room, id)): Path<(String, String)>,
    ApiJson(req): ApiJson<AppendReq>,
) -> ApiResult<Json<dto::Appended>> {
    if req.ct.len() > MAX_UPDATE {
        return Err(ApiError::TooLarge);
    }
    if !st
        .limiter
        .hit(&format!("doc:{}", session.uid), 1800, 60_000)
    {
        return Err(ApiError::RateLimited);
    }
    let (update, who) = st.tx(|tx| {
        require_current(tx, &session)?;
        let (room, _) = rooms::edit_access(tx, &room, &session.uid)?;
        check_epoch(&room, req.epoch)?;
        let mut doc = load(tx, &room.id, &id)?;
        if doc.frozen || doc.deleted.is_some() {
            return Err(ApiError::Conflict("frozen", json!({})));
        }
        doc.seq += 1;
        doc.updated = now_ms();
        let update = Update {
            seq: doc.seq,
            epoch: req.epoch,
            from: session.uid.clone(),
            ts: doc.updated,
            ct: req.ct,
        };
        tx.put_json(&format!("dc/u/{id}/{:012}", update.seq), &update)?;
        save(tx, &doc)?;
        Ok((update, rooms::joined(tx, &room.id)?))
    })?;
    let seq = update.seq;
    st.push_watchers(
        &id,
        &who,
        session.did.as_deref(),
        &ServerMsg::Update {
            doc: id.clone(),
            update,
        },
    );
    Ok(Json(dto::Appended { seq }))
}

pub async fn snapshot(
    State(st): State<AppState>,
    session: Session,
    Path((room, id)): Path<(String, String)>,
    ApiJson(req): ApiJson<Snapshot>,
) -> ApiResult<Json<Done>> {
    if req.ct.len() > MAX_SNAPSHOT {
        return Err(ApiError::TooLarge);
    }
    st.tx(|tx| {
        require_current(tx, &session)?;
        let (room, _) = rooms::edit_access(tx, &room, &session.uid)?;
        check_epoch(&room, req.epoch)?;
        let mut doc = load(tx, &room.id, &id)?;
        if doc.deleted.is_some() || req.seq <= doc.base || req.seq > doc.seq {
            return Err(ApiError::Conflict(
                "stale_snapshot",
                json!({ "base": doc.base }),
            ));
        }
        for key in tx.keys(&format!("dc/u/{id}/"))? {
            let seq = key.rsplit('/').next().and_then(|s| s.parse::<u64>().ok());
            if seq.is_some_and(|s| s <= req.seq) {
                tx.del(&key)?;
            }
        }
        doc.base = req.seq;
        tx.put_json(&format!("dc/s/{id}"), &req)?;
        save(tx, &doc)
    })?;
    Ok(Json(DONE))
}

#[derive(Serialize, Deserialize)]
pub struct UpdateReq {
    pub action: String,
    pub epoch: Option<u32>,
    pub meta: Option<String>,
}

pub async fn update(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    Path((room, id)): Path<(String, String)>,
    ApiJson(req): ApiJson<UpdateReq>,
) -> ApiResult<Json<Doc>> {
    if req.meta.as_ref().is_some_and(|m| m.len() > MAX_META) {
        return Err(ApiError::TooLarge);
    }
    let hk = st.hmac_key()?;
    let (doc, who) = st.tx(|tx| {
        require_current(tx, &session)?;
        let (room, me) = rooms::edit_access(tx, &room, &session.uid)?;
        let mut doc = load(tx, &room.id, &id)?;
        let manage = || {
            if doc.creator == session.uid || me.level >= MODERATOR {
                Ok(())
            } else {
                Err(ApiError::Forbidden(
                    "Only its creator or a moderator can do this.",
                ))
            }
        };
        match req.action.as_str() {
            "rename" => {
                if doc.frozen || doc.deleted.is_some() {
                    return Err(ApiError::Conflict("frozen", json!({})));
                }
                check_epoch(&room, req.epoch.unwrap_or(0))?;
                doc.meta = req.meta.ok_or_else(|| ApiError::bad("missing name"))?;
                doc.meta_epoch = room.epoch;
            }
            "close" => {
                manage()?;
                doc.live = false;
                doc.frozen = true;
            }
            "delete" => {
                manage()?;
                doc.deleted = Some(now_ms());
            }
            "restore" => {
                manage()?;
                if doc.live
                    && all(tx, &room.id)?
                        .iter()
                        .any(|d| d.id != id && d.live && d.deleted.is_none())
                {
                    doc.live = false;
                    doc.frozen = true;
                }
                doc.deleted = None;
            }
            _ => return Err(ApiError::bad("unknown action")),
        }
        doc.updated = now_ms();
        save(tx, &doc)?;
        if req.action == "delete" || req.action == "restore" {
            audit::system(
                tx,
                &hk,
                &session,
                &format!("doc_{}d", req.action),
                ip.0,
                json!({ "room": room.id, "doc": id, "kind": doc.kind }),
            )?;
        }
        Ok((doc, rooms::joined(tx, &room.id)?))
    })?;
    st.push_users(&who, None, &ServerMsg::Doc { doc: doc.clone() });
    Ok(Json(doc))
}

pub fn sweep(st: &AppState) -> ApiResult<usize> {
    let hk = st.hmac_key()?;
    let cutoff = now_ms().saturating_sub(RESTORE_MS);
    st.tx(|tx| {
        let mut gone = 0;
        for (_, doc) in tx.list_json::<Doc>("dc/d/", None, usize::MAX >> 1)? {
            if doc.deleted.is_some_and(|at| at < cutoff) {
                erase(tx, &doc)?;
                audit::record(
                    tx,
                    &hk,
                    audit::SYSTEM,
                    "doc_purged",
                    None,
                    None,
                    json!({ "room": doc.room, "doc": doc.id, "kind": doc.kind, "deleted": doc.deleted }),
                )?;
                gone += 1;
            }
        }
        Ok(gone)
    })
}

pub fn watchable(tx: &Tx<'_>, room: &str, id: &str, uid: &str) -> ApiResult<()> {
    rooms::access(tx, room, uid)?;
    load(tx, room, id).map(|_| ())
}
