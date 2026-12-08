//! Encrypted file storage and transfer.
//!
//! The browser cuts a file into chunks, compresses and encrypts each one, and
//! uploads them in parallel. The server stores what it receives. It never
//! holds the file key, so it cannot tell a photo from a spreadsheet; it knows
//! the owner, the number of chunks and their stored sizes.
//!
//! Access works like Wire's asset tokens. Whoever holds the file key can
//! derive a capability from it; the server stores only the capability's hash.
//! Sending a file to someone means sending them the key inside an end-to-end
//! encrypted message, and that is all they need to download it.
//!
//! The owner can also switch on link sharing for a file. Then the capability
//! alone is enough, without an account: the key travels in the fragment of a
//! link, which browsers never send to a server.

use axum::{
    Json,
    body::Body,
    extract::{Path, State},
    http::{
        HeaderMap,
        header::{CONTENT_LENGTH, CONTENT_TYPE},
    },
    response::Response,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;

use crate::auth::{ClientIp, MaybeSession, Session};
use crate::dto::{self, ServerMsg};
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::state::{AppState, Tx};
use crate::util::{check_hex_id, ct_eq, now_ms, random_id, sha256, unb64};

const MAX_CHUNKS: u32 = 65_536;
const MAX_META: usize = 16 * 1024;
const STALE_UPLOAD_MS: u64 = 24 * 3_600_000;

#[derive(Serialize, Deserialize, Clone)]
pub struct FileRec {
    pub id: String,
    pub owner: String,
    /// "uploading" until every chunk has arrived, then "ready".
    pub state: String,
    /// "drive" files are kept until deleted; "transfer" files exist only to be
    /// sent to someone and expire.
    pub scope: String,
    /// When true, the capability is enough even without signing in.
    #[serde(default)]
    pub link: bool,
    /// Milliseconds since the epoch, or 0 for never.
    #[serde(default)]
    pub expires: u64,
    pub chunks: u32,
    /// Bytes on disk: compressed and encrypted.
    pub stored: u64,
    pub created: u64,
    /// Name, size, type and layout, encrypted in the browser with the file key.
    pub meta: String,
    /// The file key, encrypted under the owner's key.
    pub wrapped_key: String,
    /// SHA-256 of the download capability, hex.
    pub cap_hash: String,
}

fn rec_path(uid: &str, id: &str) -> String {
    format!("file/{uid}/{id}")
}

fn load_any(tx: &Tx<'_>, id: &str) -> ApiResult<Option<FileRec>> {
    match tx.get(&format!("fileidx/{id}"))? {
        Some(owner) => tx.get_json(&rec_path(&String::from_utf8_lossy(&owner), id)),
        None => Ok(None),
    }
}

fn expired(rec: &FileRec) -> bool {
    rec.expires != 0 && rec.expires <= now_ms()
}

fn has_capability(rec: &FileRec, headers: &HeaderMap) -> bool {
    headers
        .get("x-astronote-cap")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| unb64(v).ok())
        .is_some_and(|cap| {
            ct_eq(
                hex::encode(sha256(&cap)).as_bytes(),
                rec.cap_hash.as_bytes(),
            )
        })
}

/// Load a file for reading and decide whether the caller may have it.
///
/// * The owner may always read.
/// * Another signed-in user must present the capability. A wrong one looks
///   exactly like a missing file.
/// * Without signing in, the capability works only while the owner has link
///   sharing switched on. Every other case answers 401, so this path says
///   nothing about which ids exist.
fn readable(
    st: &AppState,
    id: &str,
    session: Option<&Session>,
    ip: &ClientIp,
    headers: &HeaderMap,
) -> ApiResult<FileRec> {
    check_hex_id(id)?;
    let rec = st.tx(|tx| load_any(tx, id))?.filter(|r| !expired(r));
    match session {
        Some(s) => {
            let rec = rec.ok_or(ApiError::NotFound)?;
            if rec.owner == s.uid || has_capability(&rec, headers) {
                Ok(rec)
            } else {
                Err(ApiError::NotFound)
            }
        }
        None => match rec {
            Some(rec) if rec.link && has_capability(&rec, headers) => Ok(rec),
            _ => {
                // Slow down anyone guessing links.
                if st.limiter.hit(&format!("link-miss:{}", ip.key()), 30, 60_000) {
                    Err(ApiError::Unauthorized)
                } else {
                    Err(ApiError::RateLimited)
                }
            }
        },
    }
}

fn public(rec: &FileRec) -> dto::File {
    dto::File {
        id: rec.id.clone(),
        state: rec.state.clone(),
        scope: rec.scope.clone(),
        chunks: rec.chunks,
        stored: rec.stored,
        created: rec.created,
        expires: rec.expires,
        link: rec.link,
        meta: rec.meta.clone(),
        wrapped_key: rec.wrapped_key.clone(),
    }
}

#[derive(Serialize, Deserialize)]
pub struct CreateReq {
    meta: String,
    #[serde(default)]
    wrapped_key: String,
    cap_hash: String,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    link: bool,
}

pub async fn create(
    State(st): State<AppState>,
    session: Session,
    ApiJson(req): ApiJson<CreateReq>,
) -> ApiResult<Json<dto::FileCreated>> {
    if req.meta.len() > MAX_META || req.wrapped_key.len() > 512 {
        return Err(ApiError::TooLarge);
    }
    let cap_ok = req.cap_hash.len() == 64
        && req
            .cap_hash
            .bytes()
            .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
    if !cap_ok {
        return Err(ApiError::bad("capability hash must be 64 hex characters"));
    }
    let scope = match req.scope.as_deref() {
        None | Some("drive") => "drive",
        Some("transfer") => "transfer",
        _ => return Err(ApiError::bad("unknown scope")),
    };
    let created = now_ms();
    let rec = FileRec {
        id: random_id(),
        owner: session.uid.clone(),
        state: "uploading".into(),
        scope: scope.into(),
        link: req.link,
        expires: if scope == "transfer" {
            created + st.cfg.transfer_ttl_ms
        } else {
            0
        },
        chunks: 0,
        stored: 0,
        created,
        meta: req.meta,
        wrapped_key: req.wrapped_key,
        cap_hash: req.cap_hash,
    };
    st.blobs.create(&rec.id).await?;
    st.tx(|tx| {
        tx.put_json(&rec_path(&rec.owner, &rec.id), &rec)?;
        tx.put(&format!("fileidx/{}", rec.id), rec.owner.as_bytes())
    })?;
    Ok(Json(dto::FileCreated { id: rec.id }))
}

/// Stream one request body to disk. Memory use is one buffer, whatever the
/// chunk size.
async fn write_body(
    path: &std::path::Path,
    body: Body,
    max: usize,
    fsync: bool,
) -> ApiResult<u64> {
    let file = tokio::fs::File::create(path).await?;
    let mut writer = tokio::io::BufWriter::with_capacity(1 << 20, file);
    let mut stream = body.into_data_stream();
    let mut size = 0usize;
    while let Some(frame) = stream.next().await {
        let frame = frame.map_err(|_| ApiError::bad("the upload was interrupted"))?;
        size += frame.len();
        if size > max {
            return Err(ApiError::TooLarge);
        }
        writer.write_all(&frame).await?;
    }
    if size == 0 {
        return Err(ApiError::bad("empty chunk"));
    }
    writer.flush().await?;
    if fsync {
        writer.get_ref().sync_data().await?;
    }
    Ok(size as u64)
}

/// Upload one chunk. Chunks may arrive in any order and in parallel. The
/// chunk is written under a temporary name and renamed when complete, so a
/// retry simply replaces it and a half-written chunk is never served.
pub async fn put_chunk(
    State(st): State<AppState>,
    session: Session,
    Path((id, n)): Path<(String, u32)>,
    body: Body,
) -> ApiResult<Json<dto::ChunkStored>> {
    check_hex_id(&id)?;
    if n >= MAX_CHUNKS {
        return Err(ApiError::bad("too many chunks"));
    }
    let rec: FileRec = st
        .tx(|tx| tx.get_json(&rec_path(&session.uid, &id)))?
        .ok_or(ApiError::NotFound)?;
    if rec.state != "uploading" {
        return Err(ApiError::Conflict("file_complete", json!({})));
    }
    let part = st
        .blobs
        .dir(&id)
        .join(format!("{n:06}.{}.part", random_id()));
    match write_body(&part, body, st.cfg.max_chunk, st.cfg.fsync_chunks).await {
        Ok(size) => {
            tokio::fs::rename(&part, st.blobs.chunk_path(&id, n)).await?;
            Ok(Json(dto::ChunkStored { n, size }))
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&part).await;
            Err(e)
        }
    }
}

/// Which chunks have arrived, so an interrupted upload can resume.
pub async fn status(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<dto::UploadStatus>> {
    check_hex_id(&id)?;
    let rec: FileRec = st
        .tx(|tx| tx.get_json(&rec_path(&session.uid, &id)))?
        .ok_or(ApiError::NotFound)?;
    let present: Vec<u32> = st
        .blobs
        .present(&id)
        .await?
        .into_iter()
        .map(|(n, _)| n)
        .collect();
    Ok(Json(dto::UploadStatus {
        state: rec.state,
        present,
    }))
}

#[derive(Serialize, Deserialize)]
pub struct CompleteReq {
    chunks: u32,
    #[serde(default)]
    meta: Option<String>,
}

pub async fn complete(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<CompleteReq>,
) -> ApiResult<Json<dto::File>> {
    check_hex_id(&id)?;
    if req.meta.as_ref().is_some_and(|m| m.len() > MAX_META) {
        return Err(ApiError::TooLarge);
    }
    let present = st.blobs.present(&id).await?;
    let contiguous = present.len() as u32 == req.chunks
        && present.iter().enumerate().all(|(i, (n, _))| *n == i as u32);
    if req.chunks == 0 || !contiguous {
        let have: Vec<u32> = present.iter().map(|(n, _)| *n).collect();
        return Err(ApiError::Conflict(
            "chunks_missing",
            json!({ "present": have }),
        ));
    }
    let stored: u64 = present.iter().map(|(_, size)| size).sum();
    let rec = st.tx(|tx| {
        let path = rec_path(&session.uid, &id);
        let mut rec: FileRec = tx.get_json(&path)?.ok_or(ApiError::NotFound)?;
        rec.state = "ready".into();
        rec.chunks = req.chunks;
        rec.stored = stored;
        if let Some(meta) = &req.meta {
            rec.meta = meta.clone();
        }
        tx.put_json(&path, &rec)?;
        Ok(rec)
    })?;
    st.push_user(
        &session.uid,
        session.did.as_deref(),
        &ServerMsg::Files,
    );
    Ok(Json(public(&rec)))
}

#[derive(Serialize, Deserialize)]
pub struct LinkReq {
    enabled: bool,
}

/// Switch link sharing on or off. Off takes effect at once: the next chunk
/// request made with the link is refused.
pub async fn set_link(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<LinkReq>,
) -> ApiResult<Json<dto::File>> {
    check_hex_id(&id)?;
    let hk = st.hmac_key()?;
    let rec = st.tx(|tx| {
        let path = rec_path(&session.uid, &id);
        let mut rec: FileRec = tx.get_json(&path)?.ok_or(ApiError::NotFound)?;
        if rec.link != req.enabled {
            rec.link = req.enabled;
            tx.put_json(&path, &rec)?;
            crate::audit::record(
                tx,
                &hk,
                &session.uid,
                if req.enabled {
                    "file_link_on"
                } else {
                    "file_link_off"
                },
                session.did.as_deref(),
                ip.0,
                json!({ "file": id }),
            )?;
        }
        Ok(rec)
    })?;
    st.push_user(
        &session.uid,
        session.did.as_deref(),
        &ServerMsg::Files,
    );
    Ok(Json(public(&rec)))
}

pub async fn list(State(st): State<AppState>, session: Session) -> ApiResult<Json<dto::FileList>> {
    st.tx(|tx| {
        let files = tx
            .list_json::<FileRec>(&format!("file/{}/", session.uid), None, 100_000)?
            .into_iter()
            .filter(|(_, r)| r.state == "ready" && !expired(r))
            .map(|(_, r)| public(&r))
            .collect();
        Ok(Json(dto::FileList { files }))
    })
}

pub async fn get_meta(
    State(st): State<AppState>,
    MaybeSession(session): MaybeSession,
    ip: ClientIp,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<dto::File>> {
    let rec = readable(&st, &id, session.as_ref(), &ip, &headers)?;
    let mut out = public(&rec);
    if session.as_ref().map(|s| s.uid.as_str()) != Some(rec.owner.as_str()) {
        // The owner's wrapped key is useless to anyone else; do not hand it out.
        out.wrapped_key.clear();
    }
    Ok(Json(out))
}

pub async fn get_chunk(
    State(st): State<AppState>,
    MaybeSession(session): MaybeSession,
    ip: ClientIp,
    Path((id, n)): Path<(String, u32)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let rec = readable(&st, &id, session.as_ref(), &ip, &headers)?;
    if rec.state != "ready" || n >= rec.chunks {
        return Err(ApiError::NotFound);
    }
    let file = tokio::fs::File::open(st.blobs.chunk_path(&id, n))
        .await
        .map_err(|_| ApiError::NotFound)?;
    let len = file.metadata().await?.len();
    let body = Body::from_stream(ReaderStream::with_capacity(file, 256 * 1024));
    Response::builder()
        .header(CONTENT_TYPE, "application/octet-stream")
        .header(CONTENT_LENGTH, len)
        .body(body)
        .map_err(ApiError::internal)
}

pub async fn delete(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<dto::Done>> {
    check_hex_id(&id)?;
    let rec = st.tx(|tx| {
        let path = rec_path(&session.uid, &id);
        let rec: FileRec = tx.get_json(&path)?.ok_or(ApiError::NotFound)?;
        tx.del(&path)?;
        tx.del(&format!("fileidx/{id}"))?;
        Ok(rec)
    })?;
    st.blobs.remove(&id).await?;
    if rec.state == "ready" {
        st.push_user(
            &session.uid,
            session.did.as_deref(),
            &ServerMsg::Files,
        );
    }
    Ok(Json(dto::DONE))
}

/// Remove uploads that were started more than a day ago and never finished,
/// and transfers whose time is up.
pub async fn sweep_stale_uploads(st: &AppState) -> ApiResult<usize> {
    let cutoff = now_ms().saturating_sub(STALE_UPLOAD_MS);
    let stale: Vec<FileRec> = st.tx(|tx| {
        let mut out = Vec::new();
        for (path, rec) in tx.list_json::<FileRec>("file/", None, 1_000_000)? {
            if (rec.state == "uploading" && rec.created < cutoff) || expired(&rec) {
                tx.del(&path)?;
                tx.del(&format!("fileidx/{}", rec.id))?;
                out.push(rec);
            }
        }
        Ok(out)
    })?;
    for rec in &stale {
        let _ = st.blobs.remove(&rec.id).await;
    }
    Ok(stale.len())
}
