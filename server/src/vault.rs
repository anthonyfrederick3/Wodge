//! The vault: a versioned key/value store of client-encrypted items, modelled
//! on OpenBao's KV version 2 engine.
//!
//! * every write creates a new version and keeps the last ten;
//! * a write names the version it expects to replace (check-and-set), so two
//!   devices cannot silently overwrite each other;
//! * delete is soft and can be undone; destroy removes the data for good.
//!
//! The server never sees item contents. `data` is ciphertext produced in the
//! browser, wrapped once more by the barrier on its way to disk.

use axum::{
    Json,
    extract::{Path, Query, State},
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::auth::Session;
use crate::dto::{self, ServerMsg};
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::state::{AppState, Tx};
use crate::util::{b64, check_id, now_ms, unb64};

const MAX_VERSIONS: usize = 10;
const MAX_ITEM_BYTES: usize = 256 * 1024;
const MAX_ITEMS: u64 = 20_000;

#[derive(Serialize, Deserialize, Clone)]
pub struct Version {
    pub v: u32,
    pub created: u64,
}

#[derive(Serialize, Deserialize)]
struct ItemMeta {
    id: String,
    current: u32,
    created: u64,
    updated: u64,
    deleted: bool,
    destroyed: bool,
    /// Value of the account's change counter when this item last changed.
    rev: u64,
    versions: Vec<Version>,
}

fn meta_path(uid: &str, id: &str) -> String {
    format!("kv/{uid}/m/{id}")
}

fn data_path(uid: &str, id: &str, v: u32) -> String {
    format!("kv/{uid}/d/{id}/{v:08}")
}

/// Each account has one change counter. Clients remember the last value they
/// saw and ask only for what changed since.
fn bump_rev(tx: &Tx<'_>, uid: &str) -> ApiResult<u64> {
    let path = format!("kv/{uid}/rev");
    let next = tx.get_json::<u64>(&path)?.unwrap_or(0) + 1;
    tx.put_json(&path, &next)?;
    Ok(next)
}

fn item_dto(tx: &Tx<'_>, uid: &str, m: &ItemMeta) -> ApiResult<dto::VaultItem> {
    let data = if m.destroyed {
        None
    } else {
        tx.get(&data_path(uid, &m.id, m.current))?.map(b64)
    };
    Ok(dto::VaultItem {
        id: m.id.clone(),
        version: m.current,
        created: m.created,
        updated: m.updated,
        deleted: m.deleted,
        destroyed: m.destroyed,
        data,
    })
}

fn notify(st: &AppState, session: &Session, rev: u64) {
    st.push_user(
        &session.uid,
        session.did.as_deref(),
        &ServerMsg::Vault { rev },
    );
}

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    since: u64,
}

/// Everything that changed after `since`, newest version of each item, in one
/// response. With `since = 0` this is the whole vault.
pub async fn list(
    State(st): State<AppState>,
    session: Session,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<dto::VaultChanges>> {
    st.tx(|tx| {
        let uid = &session.uid;
        let rev = tx.get_json::<u64>(&format!("kv/{uid}/rev"))?.unwrap_or(0);
        let mut items = Vec::new();
        if rev > q.since {
            for (_, meta) in
                tx.list_json::<ItemMeta>(&format!("kv/{uid}/m/"), None, MAX_ITEMS as usize)?
            {
                if meta.rev > q.since {
                    items.push(item_dto(tx, uid, &meta)?);
                }
            }
        }
        Ok(Json(dto::VaultChanges { rev, items }))
    })
}

#[derive(Serialize, Deserialize)]
pub struct PutReq {
    /// The version this write replaces. 0 means "the item must not exist yet".
    cas: u32,
    data: String,
}

pub async fn put(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<PutReq>,
) -> ApiResult<Json<dto::VaultSaved>> {
    check_id(&id)?;
    let data = unb64(&req.data)?;
    if data.is_empty() || data.len() > MAX_ITEM_BYTES {
        return Err(ApiError::TooLarge);
    }
    let uid = &session.uid;
    let out = st.tx(|tx| {
        let path = meta_path(uid, &id);
        let existing: Option<ItemMeta> = tx.get_json(&path)?;
        let current = existing.as_ref().map(|m| m.current).unwrap_or(0);
        if existing.as_ref().is_some_and(|m| m.destroyed) {
            return Err(ApiError::Conflict("destroyed", json!({})));
        }
        if req.cas != current {
            return Err(ApiError::Conflict(
                "version_conflict",
                json!({ "current": current }),
            ));
        }
        if existing.is_none() && tx.count(&format!("kv/{uid}/m/"))? >= MAX_ITEMS {
            return Err(ApiError::Conflict(
                "vault_full",
                json!({ "max": MAX_ITEMS }),
            ));
        }
        let now = now_ms();
        let v = current + 1;
        tx.put(&data_path(uid, &id, v), &data)?;
        let mut meta = existing.unwrap_or(ItemMeta {
            id: id.clone(),
            current: 0,
            created: now,
            updated: now,
            deleted: false,
            destroyed: false,
            rev: 0,
            versions: Vec::new(),
        });
        meta.current = v;
        meta.updated = now;
        meta.deleted = false;
        meta.versions.push(Version { v, created: now });
        while meta.versions.len() > MAX_VERSIONS {
            let old = meta.versions.remove(0);
            tx.del(&data_path(uid, &id, old.v))?;
        }
        meta.rev = bump_rev(tx, uid)?;
        tx.put_json(&path, &meta)?;
        Ok(dto::VaultSaved {
            version: v,
            rev: meta.rev,
            created: meta.created,
            updated: now,
        })
    })?;
    notify(&st, &session, out.rev);
    Ok(Json(out))
}

/// Shared shape of delete / undelete / destroy: load, change, bump, store.
fn mutate(
    st: &AppState,
    session: &Session,
    id: &str,
    change: impl FnOnce(&Tx<'_>, &mut ItemMeta) -> ApiResult<()>,
) -> ApiResult<Json<dto::VaultRev>> {
    check_id(id)?;
    let uid = &session.uid;
    let rev = st.tx(|tx| {
        let path = meta_path(uid, id);
        let mut meta: ItemMeta = tx.get_json(&path)?.ok_or(ApiError::NotFound)?;
        if meta.destroyed {
            return Err(ApiError::NotFound);
        }
        change(tx, &mut meta)?;
        meta.updated = now_ms();
        meta.rev = bump_rev(tx, uid)?;
        tx.put_json(&path, &meta)?;
        Ok(meta.rev)
    })?;
    notify(st, session, rev);
    Ok(Json(dto::VaultRev { rev }))
}

/// Soft delete: the item moves to the trash and keeps its versions.
pub async fn delete(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<dto::VaultRev>> {
    mutate(&st, &session, &id, |_, m| {
        m.deleted = true;
        Ok(())
    })
}

pub async fn undelete(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<dto::VaultRev>> {
    mutate(&st, &session, &id, |_, m| {
        m.deleted = false;
        Ok(())
    })
}

/// Remove every version for good. A tombstone stays so other devices learn
/// about the removal on their next sync.
pub async fn destroy(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<dto::VaultRev>> {
    let uid = session.uid.clone();
    mutate(&st, &session, &id, |tx, m| {
        tx.del_prefix(&format!("kv/{uid}/d/{}/", m.id))?;
        m.versions.clear();
        m.deleted = true;
        m.destroyed = true;
        Ok(())
    })
}

pub async fn versions(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<dto::VaultHistory>> {
    check_id(&id)?;
    st.tx(|tx| {
        let meta: ItemMeta = tx
            .get_json(&meta_path(&session.uid, &id))?
            .ok_or(ApiError::NotFound)?;
        Ok(Json(dto::VaultHistory {
            current: meta.current,
            versions: meta.versions,
        }))
    })
}

pub async fn get_version(
    State(st): State<AppState>,
    session: Session,
    Path((id, v)): Path<(String, u32)>,
) -> ApiResult<Json<dto::VaultVersion>> {
    check_id(&id)?;
    st.tx(|tx| {
        let data = tx
            .get(&data_path(&session.uid, &id, v))?
            .ok_or(ApiError::NotFound)?;
        Ok(Json(dto::VaultVersion {
            version: v,
            data: b64(data),
        }))
    })
}
