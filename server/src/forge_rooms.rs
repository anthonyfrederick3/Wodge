//! Room membership is authoritative in Wodge. Forgejo mirrors it as repository
//! collaborators. A pending permission change blocks that user's forge access
//! until the mirror acknowledges it, including after application restarts.

use std::{collections::BTreeSet, time::Duration};

use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{Method, Request, StatusCode, header},
};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::net::TcpStream;

use crate::{
    auth::Session,
    config::ForgeConfig,
    error::{ApiError, ApiJson, ApiResult},
    identity::load_user,
    state::{AppState, Tx},
    util::{check_id, random_bytes, random_id},
};

const REPO_OWNER: &str = "wodge-bridge";
const WORK: &str = "forge/work/";

#[derive(Deserialize, Serialize)]
struct Room {
    id: String,
    name: String,
    owner: String,
    members: BTreeSet<String>,
    pending: BTreeSet<String>,
    revision: String,
    ready: bool,
}

impl Room {
    fn repository(&self) -> String {
        format!("{}-{}", self.name, self.id)
    }

    fn marker(&self) -> String {
        format!("Wodge room {}", self.id)
    }
}

pub fn account_name(uid: &str) -> String {
    format!("wroom-{uid}")
}

fn rooms(uid: &str) -> String {
    format!("forge/rooms-by-user/{uid}/")
}

fn dirty(uid: &str) -> String {
    format!("forge/dirty/{uid}/")
}

fn room_key(id: &str) -> String {
    format!("forge/rooms/{id}")
}

pub fn check_membership(tx: &Tx<'_>, uid: &str) -> ApiResult<()> {
    if tx.count(&dirty(uid))? != 0 {
        return Err(ApiError::ForgePending);
    }
    if tx.count(&rooms(uid))? == 0 {
        return Err(ApiError::Forbidden("Join a forge room to open Forgejo."));
    }
    Ok(())
}

fn enabled(st: &AppState, session: &Session) -> ApiResult<()> {
    st.cfg.forge.as_ref().ok_or(ApiError::NotFound)?;
    session.device()?;
    Ok(())
}

fn room_view(tx: &Tx<'_>, room: &Room, uid: &str) -> ApiResult<Value> {
    let mut members = Vec::with_capacity(room.members.len());
    for id in &room.members {
        if let Some(user) = load_user(tx, id)? {
            members
                .push(json!({ "id": id, "username": user.username, "owner": *id == room.owner }));
        }
    }
    Ok(json!({
        "id": room.id,
        "name": room.name,
        "path": format!("/{REPO_OWNER}/{}", room.repository()),
        "owner": room.owner == uid,
        "ready": room.ready && !room.pending.contains(uid),
        "members": members,
    }))
}

pub async fn list(State(st): State<AppState>, session: Session) -> ApiResult<Json<Value>> {
    enabled(&st, &session)?;
    st.tx(|tx| {
        let prefix = rooms(&session.uid);
        let mut found = Vec::new();
        for key in tx.keys(&prefix)? {
            let id = &key[prefix.len()..];
            let room: Room = tx.get_json(&room_key(id))?.ok_or(ApiError::NotFound)?;
            found.push(room_view(tx, &room, &session.uid)?);
        }
        Ok(Json(
            json!({ "rooms": found, "syncing": tx.count(&dirty(&session.uid))? != 0 }),
        ))
    })
}

fn queue(tx: &Tx<'_>, room: &mut Room, uid: &str) -> ApiResult<()> {
    room.pending.insert(uid.to_owned());
    room.revision = random_id();
    tx.put(&format!("{WORK}{}", room.id), b"")?;
    tx.put(&format!("{}{}", dirty(uid), room.id), b"")?;
    tx.put_json(&room_key(&room.id), room)
}

#[derive(Deserialize)]
pub struct CreateRoom {
    repository: String,
}

pub async fn create(
    State(st): State<AppState>,
    session: Session,
    ApiJson(body): ApiJson<CreateRoom>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    enabled(&st, &session)?;
    let name = body.repository.trim().to_ascii_lowercase();
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    if !(1..=40).contains(&name.len())
        || !name.bytes().all(|c| alnum(c) || c == b'-')
        || !name.bytes().next().is_some_and(alnum)
        || !name.bytes().last().is_some_and(alnum)
    {
        return Err(ApiError::bad(
            "Use up to 40 letters, numbers or hyphens for the repository name.",
        ));
    }
    if !st
        .limiter
        .hit(&format!("forge-room:{}", session.uid), 12, 60_000)
    {
        return Err(ApiError::RateLimited);
    }
    st.tx(|tx| {
        let mut room = Room {
            id: random_id(),
            name,
            owner: session.uid.clone(),
            members: BTreeSet::from([session.uid.clone()]),
            pending: BTreeSet::new(),
            revision: String::new(),
            ready: false,
        };
        tx.put(&format!("{}{}", rooms(&session.uid), room.id), b"")?;
        queue(tx, &mut room, &session.uid)?;
        Ok((
            StatusCode::ACCEPTED,
            Json(room_view(tx, &room, &session.uid)?),
        ))
    })
}

fn change_member(
    st: &AppState,
    session: &Session,
    id: &str,
    uid: &str,
    add: bool,
) -> ApiResult<()> {
    enabled(st, session)?;
    check_id(id)?;
    check_id(uid)?;
    st.tx(|tx| {
        let mut room: Room = tx.get_json(&room_key(id))?.ok_or(ApiError::NotFound)?;
        if !room.members.contains(&session.uid) {
            return Err(ApiError::NotFound);
        }
        let leaving = !add && session.uid == uid;
        if room.owner != session.uid && !leaving {
            return Err(ApiError::Forbidden(
                "Only the room owner can change other members.",
            ));
        }
        if add {
            if load_user(tx, uid)?.is_none() {
                return Err(ApiError::NotFound);
            }
            if !room.members.insert(uid.to_owned()) {
                return Ok(());
            }
            tx.put(&format!("{}{id}", rooms(uid)), b"")?;
        } else {
            if room.owner == uid {
                return Err(ApiError::Forbidden("The room owner must remain a member."));
            }
            if !room.members.remove(uid) {
                return Ok(());
            }
            tx.del(&format!("{}{id}", rooms(uid)))?;
        }
        queue(tx, &mut room, uid)
    })
}

pub async fn add_member(
    State(st): State<AppState>,
    session: Session,
    Path((id, uid)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    change_member(&st, &session, &id, &uid, true)?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn remove_member(
    State(st): State<AppState>,
    session: Session,
    Path((id, uid)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    change_member(&st, &session, &id, &uid, false)?;
    Ok(Json(json!({ "ok": true })))
}

fn mark_synced(st: &AppState, snapshot: &Room) -> ApiResult<()> {
    st.tx(|tx| {
        let key = room_key(&snapshot.id);
        let mut room: Room = tx.get_json(&key)?.ok_or(ApiError::NotFound)?;
        if room.revision != snapshot.revision {
            return Ok(());
        }
        for uid in &room.pending {
            tx.del(&format!("{}{}", dirty(uid), room.id))?;
        }
        room.pending.clear();
        room.ready = true;
        tx.del(&format!("{WORK}{}", room.id))?;
        tx.put_json(&key, &room)
    })
}

#[cfg(test)]
pub fn acknowledge_for_test(st: &AppState, id: &str) {
    let room = st
        .tx(|tx| tx.get_json::<Room>(&room_key(id)))
        .unwrap()
        .unwrap();
    mark_synced(st, &room).unwrap();
}

const TIMEOUT: Duration = Duration::from_secs(8);

struct ForgeApi<'a> {
    config: &'a ForgeConfig,
    token: zeroize::Zeroizing<String>,
}

impl ForgeApi<'_> {
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Value,
    ) -> anyhow::Result<(StatusCode, Value)> {
        let result = tokio::time::timeout(TIMEOUT, async {
            let address = (
                self.config.upstream.host(),
                self.config.upstream.port_u16().unwrap(),
            );
            let stream = TcpStream::connect(address).await?;
            let (mut sender, conn) =
                hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
            tokio::spawn(async move {
                let _ = conn.await;
            });
            let request = Request::builder()
                .method(method)
                .uri(format!("/api/v1{path}"))
                .header(header::HOST, self.config.upstream.as_str())
                .header(
                    header::AUTHORIZATION,
                    format!("token {}", self.token.trim()),
                )
                .header(header::CONTENT_TYPE, "application/json")
                .body(if body.is_null() {
                    Body::empty()
                } else {
                    Body::from(body.to_string())
                })?;
            let result = sender.send_request(request).await?;
            let status = result.status();
            let data = to_bytes(Body::new(result.into_body()), 1024 * 1024).await?;
            let json = if !status.is_success() || data.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&data)?
            };
            Ok((status, json))
        })
        .await?;
        result
    }

    async fn ensure_user(&self, username: &str) -> anyhow::Result<()> {
        let (status, user) = self
            .send(Method::GET, &format!("/users/{username}"), Value::Null)
            .await?;
        if status == StatusCode::OK {
            anyhow::ensure!(
                user["is_admin"] != true,
                "reserved room account has administrator access"
            );
            return Ok(());
        }
        anyhow::ensure!(
            status == StatusCode::NOT_FOUND,
            "Forgejo user lookup returned {status}"
        );
        let (status, _) = self
            .send(
                Method::POST,
                "/admin/users",
                json!({
                    "username": username,
                    "email": format!("{username}@wodge.invalid"),
                    "password": hex::encode(random_bytes::<32>()),
                    "must_change_password": false,
                    "restricted": true,
                    "visibility": "private",
                }),
            )
            .await?;
        anyhow::ensure!(
            status == StatusCode::CREATED,
            "Forgejo user provisioning returned {status}"
        );
        Ok(())
    }

    async fn sync(&self, room: &Room) -> anyhow::Result<()> {
        let repository = room.repository();
        let path = format!("/repos/{REPO_OWNER}/{repository}");
        let (status, mut repo) = self.send(Method::GET, &path, Value::Null).await?;
        if status == StatusCode::NOT_FOUND && !room.ready {
            let (created, result) = self
                .send(
                    Method::POST,
                    "/user/repos",
                    json!({
                        "name": repository,
                        "description": room.marker(),
                        "private": true,
                        "auto_init": true,
                    }),
                )
                .await?;
            anyhow::ensure!(
                created == StatusCode::CREATED,
                "Forgejo repository provisioning returned {created}"
            );
            repo = result;
        } else {
            anyhow::ensure!(
                status == StatusCode::OK,
                "Forgejo repository lookup returned {status}"
            );
        }
        anyhow::ensure!(
            repo["private"] == true
                && repo["owner"]["login"] == REPO_OWNER
                && repo["description"] == room.marker(),
            "Forgejo repository is not managed by this room"
        );

        for uid in &room.pending {
            let account = account_name(uid);
            let collaborator = format!("{path}/collaborators/{account}");
            let (status, _) = if room.members.contains(uid) {
                self.ensure_user(&account).await?;
                self.send(Method::PUT, &collaborator, json!({ "permission": "write" }))
                    .await?
            } else {
                let (status, _) = self
                    .send(Method::DELETE, &collaborator, Value::Null)
                    .await?;
                if status == StatusCode::NOT_FOUND {
                    continue;
                }
                (status, Value::Null)
            };
            anyhow::ensure!(
                status == StatusCode::NO_CONTENT,
                "Forgejo collaborator update returned {status}"
            );
        }
        Ok(())
    }
}

pub async fn reconcile(st: AppState) {
    let config = st
        .cfg
        .forge
        .as_ref()
        .expect("room reconciliation requires Forgejo");
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        if st.barrier.is_sealed() {
            continue;
        }
        let work = match st.tx(|tx| tx.keys(WORK)) {
            Ok(work) if !work.is_empty() => work,
            _ => continue,
        };
        let token = match tokio::fs::read_to_string(&config.token_file).await {
            Ok(token) if !token.trim().is_empty() => zeroize::Zeroizing::new(token),
            _ => continue,
        };
        let forge = ForgeApi { config, token };
        for key in work {
            let id = &key[WORK.len()..];
            let Ok(Some(room)) = st.tx(|tx| tx.get_json::<Room>(&room_key(id))) else {
                continue;
            };
            if let Err(error) = forge.sync(&room).await {
                tracing::warn!(room = id, %error, "forge permission sync failed");
            } else if let Err(error) = mark_synced(&st, &room) {
                tracing::warn!(room = id, ?error, "could not record forge permission sync");
            }
        }
    }
}
