use axum::{
    Json,
    extract::{Path, Query, State},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::audit;
use crate::auth::{ClientIp, Session, require_current};
use crate::dto::{self, DONE, DeviceMismatch, Done, ServerMsg};
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::identity::{device_ids, load_user};
use crate::messaging::Envelope;
use crate::state::{AppState, Tx};
use crate::util::{check_hex_id, check_id, now_ms};

pub const MEMBER: u8 = 0;
pub const MODERATOR: u8 = 50;
pub const OWNER: u8 = 100;

pub const MAX_DEVICES: usize = 256;
const MAX_ROOMS_PER_USER: u64 = 500;
const MAX_META: usize = 512 * 1024;
const MAX_BODY: usize = 96 * 1024;
const MAX_WRAPPED: usize = 4 * 1024;
const MAX_GRANT: usize = 1024;
const UNREAD_CAP: usize = 100;

const KINDS: [&str; 3] = ["room", "space", "dm"];
const VISIBILITY: [&str; 3] = ["private", "space", "public"];

#[derive(Serialize, Deserialize, Clone)]
pub struct Room {
    pub id: String,
    pub kind: String,
    pub visibility: String,
    pub invite: String,
    pub label: Option<String>,
    pub parent: Option<String>,
    pub rev: u64,
    pub epoch: u32,
    pub stale: bool,
    pub meta: String,
    pub meta_epoch: u32,
    pub boards: bool,
    pub edit_level: u8,
    pub recorded: bool,
    pub created: u64,
    pub creator: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Standing {
    Joined,
    Invited,
    Banned,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Member {
    pub uid: String,
    pub level: u8,
    pub state: Standing,
    pub since: u64,
    pub by: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Item {
    pub id: String,
    pub ts: u64,
    pub kind: String,
    pub from: String,
    pub from_device: Option<String>,
    pub body: Option<String>,
    pub mid: Option<String>,
    #[serde(default)]
    pub aux: bool,
    pub target: Option<String>,
    pub level: Option<u8>,
    pub removed_by: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Grant {
    pub from: String,
    pub sealed: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Marker {
    pub id: String,
    pub private: bool,
}

fn room_path(id: &str) -> String {
    format!("rm/r/{id}")
}

pub fn load(tx: &Tx<'_>, id: &str) -> ApiResult<Room> {
    check_hex_id(id)?;
    tx.get_json(&room_path(id))?.ok_or(ApiError::NotFound)
}

pub fn save(tx: &Tx<'_>, room: &Room) -> ApiResult<()> {
    tx.put_json(&room_path(&room.id), room)
}

pub fn standing(tx: &Tx<'_>, room: &str, uid: &str) -> ApiResult<Option<Member>> {
    tx.get_json(&format!("rm/m/{room}/{uid}"))
}

pub fn access(tx: &Tx<'_>, id: &str, uid: &str) -> ApiResult<(Room, Member)> {
    let room = load(tx, id)?;
    match standing(tx, id, uid)? {
        Some(m) if m.state == Standing::Joined => Ok((room, m)),
        _ => Err(ApiError::NotFound),
    }
}

pub fn edit_access(tx: &Tx<'_>, id: &str, uid: &str) -> ApiResult<(Room, Member)> {
    let (room, me) = access(tx, id, uid)?;
    if me.level < room.edit_level {
        return Err(ApiError::Forbidden(
            "Your role in this room does not allow changes.",
        ));
    }
    Ok((room, me))
}

fn moderate(me: &Member) -> ApiResult<()> {
    if me.level < MODERATOR {
        return Err(ApiError::Forbidden("This needs a moderator."));
    }
    Ok(())
}

pub fn members(tx: &Tx<'_>, room: &str) -> ApiResult<Vec<Member>> {
    Ok(tx
        .list_json(&format!("rm/m/{room}/"), None, usize::MAX >> 1)?
        .into_iter()
        .map(|(_, m)| m)
        .collect())
}

fn receives(room: &Room, m: &Member) -> bool {
    m.state == Standing::Joined || (room.kind == "dm" && m.state == Standing::Invited)
}

fn roster(tx: &Tx<'_>, room: &Room) -> ApiResult<BTreeMap<String, BTreeSet<String>>> {
    let mut out = BTreeMap::new();
    for m in members(tx, &room.id)? {
        if receives(room, &m) {
            out.insert(m.uid.clone(), device_ids(tx, &m.uid)?.into_iter().collect());
        }
    }
    Ok(out)
}

pub fn joined(tx: &Tx<'_>, room: &str) -> ApiResult<Vec<String>> {
    Ok(members(tx, room)?
        .into_iter()
        .filter(|m| m.state == Standing::Joined)
        .map(|m| m.uid)
        .collect())
}

fn check_capacity(tx: &Tx<'_>, room: &Room) -> ApiResult<()> {
    let devices: usize = roster(tx, room)?.values().map(BTreeSet::len).sum();
    if room.kind != "space" && devices > MAX_DEVICES {
        return Err(ApiError::Conflict(
            "room_full",
            json!({ "devices": devices, "max": MAX_DEVICES }),
        ));
    }
    Ok(())
}

pub fn check_rooms_of(tx: &Tx<'_>, uid: &str) -> ApiResult<()> {
    for id in room_ids(tx, uid)? {
        check_capacity(tx, &load(tx, &id)?)?;
    }
    Ok(())
}

pub fn room_ids(tx: &Tx<'_>, uid: &str) -> ApiResult<Vec<String>> {
    Ok(tx
        .keys(&format!("rm/u/{uid}/"))?
        .into_iter()
        .filter_map(|k| k.rsplit('/').next().map(str::to_owned))
        .collect())
}

fn put_member(tx: &Tx<'_>, room: &str, m: &Member) -> ApiResult<()> {
    tx.put_json(&format!("rm/m/{room}/{}", m.uid), m)?;
    let index = format!("rm/u/{}/{room}", m.uid);
    if m.state == Standing::Banned {
        tx.del(&index)?;
        Ok(())
    } else {
        tx.put(&index, b"")
    }
}

fn drop_access(tx: &Tx<'_>, room: &mut Room, uid: &str) -> ApiResult<()> {
    tx.del(&format!("rm/u/{uid}/{}", room.id))?;
    tx.del(&format!("rm/read/{}/{uid}", room.id))?;
    for key in tx.keys(&format!("rm/g/{}/", room.id))? {
        if key.ends_with(&format!("/{uid}")) {
            tx.del(&key)?;
        }
    }
    for did in device_ids(tx, uid)? {
        for (key, env) in tx.list_json::<Envelope>(&format!("mq/{did}/"), None, usize::MAX >> 1)? {
            if env.room == room.id {
                tx.del(&key)?;
            }
        }
    }
    room.stale = true;
    Ok(())
}

pub fn event(
    st: &AppState,
    tx: &Tx<'_>,
    room: &str,
    kind: &str,
    from: &str,
    target: Option<&str>,
    level: Option<u8>,
) -> ApiResult<()> {
    let (id, ts) = st.next_id();
    tx.put_json(
        &format!("rm/t/{room}/{id}"),
        &Item {
            id,
            ts,
            kind: kind.into(),
            from: from.into(),
            from_device: None,
            body: None,
            mid: None,
            aux: true,
            target: target.map(Into::into),
            level,
            removed_by: None,
        },
    )
}

fn announce(tx: &Tx<'_>, room: &str, also: &[&str]) -> ApiResult<Vec<String>> {
    let mut who: Vec<String> = members(tx, room)?
        .into_iter()
        .filter(|m| m.state != Standing::Banned)
        .map(|m| m.uid)
        .collect();
    who.extend(also.iter().map(|s| s.to_string()));
    Ok(who)
}

fn push_room(st: &AppState, who: &[String], room: &str) {
    st.push_users(who, None, &ServerMsg::Room { room: room.into() });
}

fn change<T>(
    st: &AppState,
    session: &Session,
    id: &str,
    also: &[&str],
    f: impl FnOnce(&Tx<'_>, &mut Room, &Member) -> ApiResult<T>,
) -> ApiResult<T> {
    let (out, who) = st.tx(|tx| {
        require_current(tx, session)?;
        let (mut room, me) = access(tx, id, &session.uid)?;
        let out = f(tx, &mut room, &me)?;
        save(tx, &room)?;
        let mut who = announce(tx, id, also)?;
        who.push(session.uid.clone());
        Ok((out, who))
    })?;
    push_room(st, &who, id);
    Ok(out)
}

fn clean_label(label: Option<String>, visibility: &str) -> ApiResult<Option<String>> {
    if visibility == "private" {
        return Ok(None);
    }
    let label = label.unwrap_or_default().trim().to_string();
    if label.is_empty() || label.chars().count() > 80 {
        return Err(ApiError::bad(
            "a room people can find needs a public name of 1 to 80 characters",
        ));
    }
    Ok(Some(label))
}

fn check_parent(tx: &Tx<'_>, parent: &str, child: &str, uid: &str) -> ApiResult<()> {
    let (space, me) = access(tx, parent, uid)?;
    if space.kind != "space" {
        return Err(ApiError::bad("only a space can hold rooms"));
    }
    moderate(&me)?;
    let mut above = Some(space);
    for _ in 0..16 {
        match above {
            None => return Ok(()),
            Some(s) if s.id == child => return Err(ApiError::bad("a space cannot contain itself")),
            Some(s) => {
                above = s
                    .parent
                    .map(|p| tx.get_json(&room_path(&p)))
                    .transpose()?
                    .flatten()
            }
        }
    }
    Err(ApiError::bad("spaces are nested too deeply"))
}

fn put_grant(tx: &Tx<'_>, room: &Room, uid: &str, from: &str, sealed: String) -> ApiResult<()> {
    if sealed.len() > MAX_GRANT {
        return Err(ApiError::TooLarge);
    }
    tx.put_json(
        &format!("rm/g/{}/{:08}/{uid}", room.id, room.epoch),
        &Grant {
            from: from.into(),
            sealed,
        },
    )
}

#[derive(Serialize, Deserialize)]
pub struct CreateReq {
    pub id: String,
    pub kind: String,
    pub visibility: String,
    pub invite: String,
    pub label: Option<String>,
    pub parent: Option<String>,
    pub meta: String,
    pub boards: bool,
    pub grants: HashMap<String, String>,
}

pub async fn create(
    State(st): State<AppState>,
    session: Session,
    ApiJson(req): ApiJson<CreateReq>,
) -> ApiResult<Json<dto::RoomCreated>> {
    session.device()?;
    check_hex_id(&req.id).map_err(|_| ApiError::bad("invalid room id"))?;
    if !KINDS.contains(&req.kind.as_str())
        || !VISIBILITY.contains(&req.visibility.as_str())
        || !matches!(req.invite.as_str(), "members" | "moderators")
    {
        return Err(ApiError::bad("unknown room setting"));
    }
    if req.meta.len() > MAX_META {
        return Err(ApiError::TooLarge);
    }
    if !req.grants.contains_key(&session.uid) {
        return Err(ApiError::bad("the creator needs the room key"));
    }
    let dm = req.kind == "dm";
    if dm && (req.grants.len() != 2 || req.visibility != "private" || req.parent.is_some()) {
        return Err(ApiError::bad("a direct message is between two people"));
    }
    if !st
        .limiter
        .hit(&format!("room-create:{}", session.uid), 60, 3_600_000)
    {
        return Err(ApiError::RateLimited);
    }
    let label = clean_label(req.label, &req.visibility)?;
    let now = now_ms();
    let (id, who) = st.tx(|tx| {
        require_current(tx, &session)?;
        if tx.get(&room_path(&req.id))?.is_some() {
            return Err(ApiError::Conflict("room_exists", json!({})));
        }
        if tx.count(&format!("rm/u/{}/", session.uid))? >= MAX_ROOMS_PER_USER {
            return Err(ApiError::bad("you are in too many rooms"));
        }
        for uid in req.grants.keys() {
            check_id(uid)?;
            if load_user(tx, uid)?.is_none_or(|u| u.disabled) {
                return Err(ApiError::NotFound);
            }
        }
        if dm {
            let mut pair: Vec<&str> = req.grants.keys().map(String::as_str).collect();
            pair.sort_unstable();
            let path = format!("rm/dm/{}", pair.join("-"));
            if let Some(existing) = tx.get_json::<String>(&path)? {
                return Ok((existing, Vec::new()));
            }
            tx.put_json(&path, &req.id)?;
        }
        if let Some(parent) = &req.parent {
            check_parent(tx, parent, &req.id, &session.uid)?;
        }
        let mut room = Room {
            id: req.id.clone(),
            kind: req.kind,
            visibility: req.visibility,
            invite: req.invite,
            label,
            parent: req.parent,
            rev: 1,
            epoch: 1,
            stale: false,
            meta: req.meta,
            meta_epoch: 1,
            boards: req.boards,
            edit_level: MEMBER,
            recorded: false,
            created: now,
            creator: session.uid.clone(),
        };
        event(&st, tx, &room.id, "created", &session.uid, None, None)?;
        for (uid, sealed) in req.grants {
            let own = uid == session.uid;
            put_member(
                tx,
                &room.id,
                &Member {
                    uid: uid.clone(),
                    level: if own || dm { OWNER } else { MEMBER },
                    state: if own {
                        Standing::Joined
                    } else {
                        Standing::Invited
                    },
                    since: now,
                    by: session.uid.clone(),
                },
            )?;
            if !own {
                event(&st, tx, &room.id, "invited", &session.uid, Some(&uid), None)?;
            }
            put_grant(tx, &room, &uid, &session.uid, sealed)?;
        }
        check_capacity(tx, &room)?;
        save(tx, &room)?;
        let policy = crate::admin::policy(&st, tx)?;
        if room.kind == "room"
            && policy.record == "all"
            && let Some(archive) = &policy.archive
        {
            record(&st, tx, &mut room, archive)?;
        }
        let who = announce(tx, &room.id, &[])?;
        Ok((room.id, who))
    })?;
    push_room(&st, &who, &id);
    Ok(Json(dto::RoomCreated { id }))
}

#[derive(Serialize, Deserialize)]
pub struct UpdateReq {
    pub meta: Option<String>,
    pub visibility: Option<String>,
    pub label: Option<String>,
    pub invite: Option<String>,
    pub parent: Option<String>,
    pub boards: Option<bool>,
    pub edit_level: Option<u8>,
}

pub async fn update(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<UpdateReq>,
) -> ApiResult<Json<Done>> {
    change(&st, &session, &id, &[], |tx, room, me| {
        moderate(me)?;
        let policy = req.visibility.is_some()
            || req.label.is_some()
            || req.invite.is_some()
            || req.edit_level.is_some();
        if policy && me.level < OWNER {
            return Err(ApiError::Forbidden("Only an owner can change who gets in."));
        }
        if room.kind == "dm" && (policy || req.parent.is_some()) {
            return Err(ApiError::bad("a direct message has no such setting"));
        }
        if let Some(meta) = req.meta {
            if meta.len() > MAX_META {
                return Err(ApiError::TooLarge);
            }
            fresh_key(room)?;
            room.meta = meta;
            room.meta_epoch = room.epoch;
        }
        if req.visibility.is_some() || req.label.is_some() {
            let visibility = req.visibility.unwrap_or_else(|| room.visibility.clone());
            if !VISIBILITY.contains(&visibility.as_str()) {
                return Err(ApiError::bad("unknown visibility"));
            }
            room.label = clean_label(req.label.or(room.label.take()), &visibility)?;
            room.visibility = visibility;
        }
        if let Some(invite) = req.invite {
            if !matches!(invite.as_str(), "members" | "moderators") {
                return Err(ApiError::bad("unknown invite policy"));
            }
            room.invite = invite;
        }
        if let Some(parent) = req.parent {
            room.parent = if parent.is_empty() {
                None
            } else {
                check_parent(tx, &parent, &room.id, &session.uid)?;
                Some(parent)
            };
        }
        if let Some(boards) = req.boards {
            room.boards = boards;
        }
        if let Some(level) = req.edit_level {
            if ![MEMBER, MODERATOR, OWNER].contains(&level) {
                return Err(ApiError::bad("unknown power level"));
            }
            room.edit_level = level;
        }
        event(&st, tx, &room.id, "settings", &session.uid, None, None)
    })?;
    Ok(Json(DONE))
}

pub fn fresh_key(room: &Room) -> ApiResult<()> {
    if room.stale {
        return Err(ApiError::Conflict(
            "rekey_needed",
            json!({ "epoch": room.epoch }),
        ));
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub struct InviteReq {
    pub uid: String,
    pub grant: String,
}

pub async fn invite(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<InviteReq>,
) -> ApiResult<Json<Done>> {
    check_id(&req.uid)?;
    change(&st, &session, &id, &[], |tx, room, me| {
        if room.invite == "moderators" {
            moderate(me)?;
        }
        if room.kind == "dm" {
            return Err(ApiError::bad("a direct message is between two people"));
        }
        fresh_key(room)?;
        if load_user(tx, &req.uid)?.is_none_or(|u| u.disabled) {
            return Err(ApiError::NotFound);
        }
        match standing(tx, &room.id, &req.uid)?.map(|m| m.state) {
            Some(Standing::Banned) => return Err(ApiError::Conflict("banned", json!({}))),
            Some(_) => return Ok(()),
            None => {}
        }
        put_member(
            tx,
            &room.id,
            &Member {
                uid: req.uid.clone(),
                level: MEMBER,
                state: Standing::Invited,
                since: now_ms(),
                by: session.uid.clone(),
            },
        )?;
        put_grant(tx, room, &req.uid, &session.uid, req.grant)?;
        event(
            &st,
            tx,
            &room.id,
            "invited",
            &session.uid,
            Some(&req.uid),
            None,
        )
    })?;
    Ok(Json(DONE))
}

fn may_join(tx: &Tx<'_>, room: &Room, uid: &str) -> ApiResult<bool> {
    Ok(match room.visibility.as_str() {
        "public" => true,
        "space" => match &room.parent {
            Some(p) => standing(tx, p, uid)?.is_some_and(|m| m.state == Standing::Joined),
            None => false,
        },
        _ => false,
    })
}

pub async fn join(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<Done>> {
    session.device()?;
    let who = st.tx(|tx| {
        require_current(tx, &session)?;
        let mut room = load(tx, &id)?;
        let mine = standing(tx, &id, &session.uid)?;
        let member = match mine {
            Some(m) if m.state == Standing::Joined => return Ok(Vec::new()),
            Some(m) if m.state == Standing::Banned => return Err(ApiError::NotFound),
            Some(mut m) => {
                m.state = Standing::Joined;
                if room.kind != "dm" {
                    m.since = now_ms();
                }
                m
            }
            None if may_join(tx, &room, &session.uid)? => Member {
                uid: session.uid.clone(),
                level: MEMBER,
                state: Standing::Joined,
                since: now_ms(),
                by: session.uid.clone(),
            },
            None => return Err(ApiError::NotFound),
        };
        put_member(tx, &id, &member)?;
        check_capacity(tx, &room)?;
        room.rev += 1;
        event(&st, tx, &id, "joined", &session.uid, None, None)?;
        save(tx, &room)?;
        announce(tx, &id, &[])
    })?;
    push_room(&st, &who, &id);
    Ok(Json(DONE))
}

pub async fn leave(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<Done>> {
    let who = st.tx(|tx| {
        require_current(tx, &session)?;
        let mut room = load(tx, &id)?;
        let me = standing(tx, &id, &session.uid)?
            .filter(|m| m.state != Standing::Banned)
            .ok_or(ApiError::NotFound)?;
        let others: Vec<Member> = members(tx, &id)?
            .into_iter()
            .filter(|m| m.uid != session.uid)
            .collect();
        let staying = others
            .iter()
            .filter(|m| m.state == Standing::Joined)
            .count();
        if room.kind != "dm"
            && me.level == OWNER
            && staying > 0
            && !others
                .iter()
                .any(|m| m.state == Standing::Joined && m.level == OWNER)
        {
            return Err(ApiError::Conflict("last_owner", json!({})));
        }
        tx.del(&format!("rm/m/{id}/{}", session.uid))?;
        drop_access(tx, &mut room, &session.uid)?;
        if room.recorded && load_user(tx, &session.uid)?.is_some_and(|u| u.service) {
            return Err(ApiError::Forbidden(
                "This room is recorded by server policy.",
            ));
        }
        if staying == 0 {
            erase(tx, &room)?;
            return Ok(others.into_iter().map(|m| m.uid).collect::<Vec<_>>());
        }
        room.rev += 1;
        event(&st, tx, &id, "left", &session.uid, None, None)?;
        save(tx, &room)?;
        announce(tx, &id, &[])
    })?;
    push_room(&st, &who, &id);
    st.push_user(&session.uid, None, &ServerMsg::Room { room: id });
    Ok(Json(DONE))
}

pub fn erase(tx: &Tx<'_>, room: &Room) -> ApiResult<()> {
    let id = &room.id;
    let people = members(tx, id)?;
    for m in &people {
        tx.del(&format!("rm/u/{}/{id}", m.uid))?;
    }
    if room.kind == "dm" {
        for key in tx.keys("rm/dm/")? {
            if tx.get_json::<String>(&key)?.as_deref() == Some(id) {
                tx.del(&key)?;
            }
        }
    }
    if room.kind == "space" {
        for (path, mut child) in tx.list_json::<Room>("rm/r/", None, usize::MAX >> 1)? {
            if child.parent.as_deref() == Some(id) {
                child.parent = None;
                tx.put_json(&path, &child)?;
            }
        }
    }
    for prefix in ["m", "g", "t", "k", "e", "read"] {
        tx.del_prefix(&format!("rm/{prefix}/{id}/"))?;
    }
    crate::docs::erase_room(tx, id)?;
    tx.del(&room_path(id))?;
    Ok(())
}

pub async fn destroy(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<Done>> {
    let hk = st.hmac_key()?;
    let who = st.tx(|tx| {
        require_current(tx, &session)?;
        let (room, me) = access(tx, &id, &session.uid)?;
        if me.level < OWNER || room.kind == "dm" {
            return Err(ApiError::Forbidden("Only an owner can delete a room."));
        }
        let who = announce(tx, &id, &[])?;
        erase(tx, &room)?;
        audit::system(
            tx,
            &hk,
            &session,
            "room_destroyed",
            ip.0,
            json!({ "room": id }),
        )?;
        Ok(who)
    })?;
    push_room(&st, &who, &id);
    Ok(Json(DONE))
}

#[derive(Serialize, Deserialize)]
pub struct MemberReq {
    pub uid: String,
    pub action: String,
    pub level: Option<u8>,
}

pub async fn set_member(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<MemberReq>,
) -> ApiResult<Json<Done>> {
    check_id(&req.uid)?;
    let hk = st.hmac_key()?;
    let target = req.uid.clone();
    change(&st, &session, &id, &[&target], |tx, room, me| {
        if room.kind == "dm" {
            return Err(ApiError::bad("a direct message has no roles"));
        }
        if req.uid == session.uid {
            return Err(ApiError::bad("use leave, or transfer ownership"));
        }
        let them = standing(tx, &room.id, &req.uid)?;
        let outranks = |m: &Member| me.level > m.level;
        let kind = match req.action.as_str() {
            "kick" => {
                moderate(me)?;
                let m = them
                    .filter(|m| m.state != Standing::Banned)
                    .ok_or(ApiError::NotFound)?;
                if !outranks(&m) {
                    return Err(ApiError::Forbidden(
                        "They have the same role as you or higher.",
                    ));
                }
                if room.recorded && load_user(tx, &m.uid)?.is_some_and(|u| u.service) {
                    return Err(ApiError::Forbidden(
                        "This room is recorded by server policy.",
                    ));
                }
                tx.del(&format!("rm/m/{}/{}", room.id, m.uid))?;
                drop_access(tx, room, &m.uid)?;
                "kicked"
            }
            "ban" => {
                moderate(me)?;
                if them.as_ref().is_some_and(|m| !outranks(m)) {
                    return Err(ApiError::Forbidden(
                        "They have the same role as you or higher.",
                    ));
                }
                if room.recorded && load_user(tx, &req.uid)?.is_some_and(|u| u.service) {
                    return Err(ApiError::Forbidden(
                        "This room is recorded by server policy.",
                    ));
                }
                if them.is_some_and(|m| m.state != Standing::Banned) {
                    drop_access(tx, room, &req.uid)?;
                }
                put_member(
                    tx,
                    &room.id,
                    &Member {
                        uid: req.uid.clone(),
                        level: MEMBER,
                        state: Standing::Banned,
                        since: now_ms(),
                        by: session.uid.clone(),
                    },
                )?;
                "banned"
            }
            "unban" => {
                moderate(me)?;
                them.filter(|m| m.state == Standing::Banned)
                    .ok_or(ApiError::NotFound)?;
                tx.del(&format!("rm/m/{}/{}", room.id, req.uid))?;
                "unbanned"
            }
            "level" | "transfer" => {
                let mut m = them
                    .filter(|m| m.state == Standing::Joined)
                    .ok_or(ApiError::NotFound)?;
                if me.level < OWNER {
                    return Err(ApiError::Forbidden("Only an owner can change roles."));
                }
                if req.action == "transfer" {
                    m.level = OWNER;
                    let mut own = me.clone();
                    own.level = MODERATOR;
                    put_member(tx, &room.id, &own)?;
                } else {
                    let level = req.level.unwrap_or(MEMBER);
                    if ![MEMBER, MODERATOR].contains(&level) || !outranks(&m) {
                        return Err(ApiError::Forbidden("That role cannot be given here."));
                    }
                    m.level = level;
                }
                put_member(tx, &room.id, &m)?;
                "level"
            }
            _ => return Err(ApiError::bad("unknown action")),
        };
        room.rev += 1;
        let level = standing(tx, &room.id, &req.uid)?.map(|m| m.level);
        event(&st, tx, &room.id, kind, &session.uid, Some(&req.uid), level)?;
        audit::system(
            tx,
            &hk,
            &session,
            &format!("room_{kind}"),
            ip.0,
            json!({ "room": room.id, "target": req.uid }),
        )
    })?;
    Ok(Json(DONE))
}

#[derive(Serialize, Deserialize)]
pub struct KeysReq {
    pub epoch: u32,
    pub grants: HashMap<String, String>,
    pub prev: Option<String>,
    pub meta: Option<String>,
}

pub async fn put_keys(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<KeysReq>,
) -> ApiResult<Json<Done>> {
    change(&st, &session, &id, &[], |tx, room, _| {
        let mut entitled = BTreeSet::new();
        for m in members(tx, &room.id)? {
            if m.state != Standing::Banned && load_user(tx, &m.uid)?.is_some_and(|u| !u.disabled) {
                entitled.insert(m.uid);
            }
        }
        if req.epoch == room.epoch + 1 {
            if entitled.iter().any(|uid| !req.grants.contains_key(uid)) {
                return Err(ApiError::Conflict(
                    "roster_changed",
                    json!({ "rev": room.rev }),
                ));
            }
            let prev = req
                .prev
                .filter(|p| p.len() <= MAX_GRANT)
                .ok_or_else(|| ApiError::bad("missing previous key"))?;
            tx.put_json(&format!("rm/e/{}/{:08}", room.id, req.epoch), &prev)?;
            tx.del_prefix(&format!("rm/g/{}/", room.id))?;
            room.epoch = req.epoch;
            room.stale = false;
            if let Some(meta) = req.meta {
                if meta.len() > MAX_META {
                    return Err(ApiError::TooLarge);
                }
                room.meta = meta;
                room.meta_epoch = req.epoch;
            }
        } else if req.epoch != room.epoch {
            return Err(ApiError::Conflict(
                "epoch_taken",
                json!({ "epoch": room.epoch }),
            ));
        }
        for (uid, sealed) in req.grants {
            let path = format!("rm/g/{}/{:08}/{uid}", room.id, room.epoch);
            if entitled.contains(&uid) && tx.get(&path)?.is_none() {
                put_grant(tx, room, &uid, &session.uid, sealed)?;
            }
        }
        Ok(())
    })?;
    Ok(Json(DONE))
}

fn view(tx: &Tx<'_>, room: Room, me: &Member) -> ApiResult<dto::RoomView> {
    let id = room.id.clone();
    let mut people = members(tx, &id)?;
    if me.level < MODERATOR {
        people.retain(|m| m.state != Standing::Banned);
    }
    let key = tx
        .get_json::<Grant>(&format!("rm/g/{id}/{:08}/{}", room.epoch, me.uid))?
        .map(|g| dto::RoomKey {
            epoch: room.epoch,
            from: g.from,
            sealed: g.sealed,
        });
    let chain = tx
        .list_json::<String>(&format!("rm/e/{id}/"), None, usize::MAX >> 1)?
        .into_iter()
        .map(|(_, sealed)| sealed)
        .collect();
    let mut keyless = Vec::new();
    for m in people.iter().filter(|m| m.state != Standing::Banned) {
        if tx
            .get(&format!("rm/g/{id}/{:08}/{}", room.epoch, m.uid))?
            .is_none()
            && load_user(tx, &m.uid)?.is_some_and(|u| !u.disabled)
        {
            keyless.push(m.uid.clone());
        }
    }
    let mut read = BTreeMap::new();
    let mut mine = None;
    for (path, marker) in tx.list_json::<Marker>(&format!("rm/read/{id}/"), None, 1000)? {
        let uid = path.rsplit('/').next().unwrap_or_default().to_string();
        if uid == me.uid {
            mine = Some(marker.id);
        } else if !marker.private {
            read.insert(uid, marker.id);
        }
    }
    let prefix = format!("rm/t/{id}/");
    let from = match &mine {
        Some(m) => format!("{prefix}{m}"),
        None => format!("{prefix}{:013}", me.since),
    };
    let unread = tx
        .list_json::<Item>(&prefix, Some(&from), UNREAD_CAP * 4)?
        .into_iter()
        .filter(|(_, i)| !i.aux && i.from != me.uid && i.removed_by.is_none())
        .take(UNREAD_CAP)
        .count() as u64;
    let last = tx
        .last_key(&prefix)?
        .map(|path| path[prefix.len()..].to_string());
    Ok(dto::RoomView {
        room,
        members: people,
        key,
        chain,
        keyless,
        read,
        marker: mine,
        unread,
        last,
    })
}

pub fn card(tx: &Tx<'_>, uid: &str) -> ApiResult<Option<dto::UserCard>> {
    Ok(load_user(tx, uid)?.map(|u| dto::UserCard {
        id: u.id,
        username: u.username,
        display_name: u.display_name,
        account_pub: u.account_pub,
        box_pub: u.box_pub,
        box_sig: u.box_sig,
        service: u.service,
        disabled: u.disabled,
    }))
}

fn visible(tx: &Tx<'_>, id: &str, uid: &str) -> ApiResult<dto::RoomView> {
    let room = load(tx, id)?;
    let me = standing(tx, id, uid)?
        .filter(|m| m.state != Standing::Banned)
        .ok_or(ApiError::NotFound)?;
    view(tx, room, &me)
}

fn with_users(tx: &Tx<'_>, rooms: Vec<dto::RoomView>) -> ApiResult<dto::RoomList> {
    let mut users = BTreeMap::new();
    let mut devices = BTreeMap::new();
    for m in rooms.iter().flat_map(|r| &r.members) {
        if !users.contains_key(&m.uid)
            && let Some(c) = card(tx, &m.uid)?
        {
            devices.insert(m.uid.clone(), device_ids(tx, &m.uid)?);
            users.insert(m.uid.clone(), c);
        }
    }
    Ok(dto::RoomList {
        rooms,
        users,
        devices,
    })
}

pub async fn list(State(st): State<AppState>, session: Session) -> ApiResult<Json<dto::RoomList>> {
    st.tx(|tx| {
        let rooms = room_ids(tx, &session.uid)?
            .iter()
            .map(|id| visible(tx, id, &session.uid))
            .collect::<ApiResult<Vec<_>>>()?;
        with_users(tx, rooms)
    })
    .map(Json)
}

pub async fn get(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
) -> ApiResult<Json<dto::RoomList>> {
    st.tx(|tx| {
        let room = visible(tx, &id, &session.uid)?;
        with_users(tx, vec![room])
    })
    .map(Json)
}

pub async fn directory(
    State(st): State<AppState>,
    session: Session,
) -> ApiResult<Json<dto::Directory>> {
    st.tx(|tx| {
        let mut rooms = Vec::new();
        for (_, room) in tx.list_json::<Room>("rm/r/", None, usize::MAX >> 1)? {
            if room.kind == "dm"
                || standing(tx, &room.id, &session.uid)?.is_some()
                || !may_join(tx, &room, &session.uid)?
            {
                continue;
            }
            let joined = members(tx, &room.id)?
                .iter()
                .filter(|m| m.state == Standing::Joined)
                .count() as u64;
            rooms.push(dto::DirectoryRoom {
                id: room.id,
                kind: room.kind,
                label: room.label.unwrap_or_default(),
                parent: room.parent,
                members: joined,
                recorded: room.recorded,
            });
        }
        Ok(Json(dto::Directory { rooms }))
    })
}

#[derive(Deserialize)]
pub struct PageQuery {
    before: Option<String>,
    after: Option<String>,
    limit: Option<usize>,
}

fn check_item_id(id: &str) -> ApiResult<()> {
    if id.len() == 19 && id.bytes().all(|c| c.is_ascii_digit()) {
        Ok(())
    } else {
        Err(ApiError::bad("invalid message id"))
    }
}

pub async fn history(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    Query(q): Query<PageQuery>,
) -> ApiResult<Json<dto::History>> {
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    for cursor in [&q.before, &q.after].into_iter().flatten() {
        check_item_id(cursor)?;
    }
    st.tx(|tx| {
        let room = load(tx, &id)?;
        let me = standing(tx, &id, &session.uid)?
            .filter(|m| receives(&room, m))
            .ok_or(ApiError::NotFound)?;
        let prefix = format!("rm/t/{id}/");
        let forward = q.after.is_some();
        let rows: Vec<(String, Item)> = match q.after {
            Some(after) => tx.list_json(&prefix, Some(&format!("{prefix}{after}")), limit + 1)?,
            None => {
                let before = q.before.map(|b| format!("{prefix}{b}"));
                tx.tail_json(&prefix, before.as_deref(), limit + 1)?
            }
        };
        let full = rows.len() > limit;
        let mut items: Vec<Item> = rows.into_iter().map(|(_, i)| i).collect();
        if full {
            items.remove(if forward { limit } else { 0 });
        }
        let seen = items.len();
        items.retain(|i| i.ts >= me.since);
        let more = full && items.len() == seen;
        let mut keys = BTreeMap::new();
        for i in &items {
            if let Some(k) = tx.get_json::<String>(&format!("rm/k/{id}/{}/{}", i.id, me.uid))? {
                keys.insert(i.id.clone(), k);
            }
        }
        Ok(Json(dto::History { items, keys, more }))
    })
}

#[derive(Serialize, Deserialize)]
pub struct SendReq {
    pub rev: u64,
    pub mid: String,
    pub body: String,
    pub aux: bool,
    pub recipients: HashMap<String, HashMap<String, String>>,
    pub key: String,
}

pub async fn send(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<SendReq>,
) -> ApiResult<Json<dto::Sent>> {
    let did = session.device()?.to_string();
    check_id(&req.mid)?;
    if req.body.len() > MAX_BODY || req.key.len() > MAX_WRAPPED {
        return Err(ApiError::TooLarge);
    }
    if req
        .recipients
        .values()
        .flat_map(HashMap::values)
        .any(|ct| ct.len() > MAX_WRAPPED)
    {
        return Err(ApiError::TooLarge);
    }
    if !st
        .limiter
        .hit(&format!("send:{}", session.uid), 600, 60_000)
    {
        return Err(ApiError::RateLimited);
    }
    let (sent, deliveries) = st.tx(|tx| {
        require_current(tx, &session)?;
        let (room, _) = access(tx, &id, &session.uid)?;
        if room.kind == "space" {
            return Err(ApiError::bad("a space has no messages"));
        }
        let dedupe = format!("rm/mid/{}/{}", session.uid, req.mid);
        if let Some(sent) = tx.get_json::<dto::Sent>(&dedupe)? {
            return Ok((sent, Vec::new()));
        }
        if req.rev != room.rev {
            return Err(ApiError::Conflict(
                "stale_roster",
                json!({ "rev": room.rev }),
            ));
        }
        let mut expected = roster(tx, &room)?;
        if let Some(own) = expected.get_mut(&session.uid) {
            own.remove(&did);
        }
        let diff = compare(&expected, &req.recipients);
        if !diff.missing.is_empty() || !diff.deleted.is_empty() {
            return Err(ApiError::Mismatch(serde_json::to_value(diff)?));
        }
        let (mid, ts) = st.next_id();
        let item = Item {
            id: mid.clone(),
            ts,
            kind: "message".into(),
            from: session.uid.clone(),
            from_device: Some(did.clone()),
            body: Some(req.body),
            mid: Some(req.mid),
            aux: req.aux,
            target: None,
            level: None,
            removed_by: None,
        };
        tx.put_json(&format!("rm/t/{id}/{mid}"), &item)?;
        tx.put_json(&format!("rm/k/{id}/{mid}/{}", session.uid), &req.key)?;
        let sent = dto::Sent {
            id: mid.clone(),
            ts,
        };
        tx.put_json(&dedupe, &sent)?;
        let mut out = Vec::new();
        for devices in req.recipients.into_values() {
            for (device, ct) in devices {
                let env = Envelope {
                    id: mid.clone(),
                    room: id.clone(),
                    from_user: session.uid.clone(),
                    from_device: did.clone(),
                    ct,
                    ts,
                };
                tx.put_json(&format!("mq/{device}/{mid}"), &env)?;
                out.push((device, env, item.clone()));
            }
        }
        Ok((sent, out))
    })?;
    for (device, env, item) in deliveries {
        st.push(
            &device,
            &ServerMsg::Msg {
                env,
                item: Some(item),
            },
        );
    }
    Ok(Json(sent))
}

fn compare(
    expected: &BTreeMap<String, BTreeSet<String>>,
    given: &HashMap<String, HashMap<String, String>>,
) -> DeviceMismatch {
    let mut diff = DeviceMismatch::default();
    for (uid, devices) in expected {
        let absent: Vec<String> = devices
            .iter()
            .filter(|d| !given.get(uid).is_some_and(|g| g.contains_key(*d)))
            .cloned()
            .collect();
        if !absent.is_empty() {
            diff.missing.insert(uid.clone(), absent);
        }
    }
    for (uid, devices) in given {
        let gone: Vec<String> = devices
            .keys()
            .filter(|d| !expected.get(uid).is_some_and(|k| k.contains(*d)))
            .cloned()
            .collect();
        if !gone.is_empty() {
            diff.deleted.insert(uid.clone(), gone);
        }
    }
    diff
}

#[derive(Serialize, Deserialize)]
pub struct SaveKeysReq {
    pub keys: HashMap<String, String>,
}

pub async fn save_keys(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<SaveKeysReq>,
) -> ApiResult<Json<Done>> {
    if req.keys.len() > 1000 || req.keys.values().any(|k| k.len() > MAX_WRAPPED) {
        return Err(ApiError::TooLarge);
    }
    st.tx(|tx| {
        let room = load(tx, &id)?;
        standing(tx, &id, &session.uid)?
            .filter(|m| receives(&room, m))
            .ok_or(ApiError::NotFound)?;
        for (mid, key) in &req.keys {
            check_item_id(mid)?;
            let path = format!("rm/k/{id}/{mid}/{}", session.uid);
            if tx.get(&format!("rm/t/{id}/{mid}"))?.is_some() && tx.get(&path)?.is_none() {
                tx.put_json(&path, key)?;
            }
        }
        Ok(Json(DONE))
    })
}

#[derive(Serialize, Deserialize)]
pub struct RedactReq {
    pub id: String,
}

pub async fn redact(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<RedactReq>,
) -> ApiResult<Json<Done>> {
    check_item_id(&req.id)?;
    let hk = st.hmac_key()?;
    let (who, item) = st.tx(|tx| {
        require_current(tx, &session)?;
        let (_, me) = access(tx, &id, &session.uid)?;
        let path = format!("rm/t/{id}/{}", req.id);
        let mut item: Item = tx.get_json(&path)?.ok_or(ApiError::NotFound)?;
        if item.kind != "message" {
            return Err(ApiError::bad("only messages can be deleted"));
        }
        if item.from != session.uid {
            moderate(&me)?;
            if standing(tx, &id, &item.from)?.is_some_and(|m| m.level >= me.level) {
                return Err(ApiError::Forbidden(
                    "They have the same role as you or higher.",
                ));
            }
            audit::system(
                tx,
                &hk,
                &session,
                "message_removed",
                ip.0,
                json!({ "room": id, "target": item.from }),
            )?;
        }
        item.body = None;
        item.removed_by = Some(session.uid.clone());
        tx.put_json(&path, &item)?;
        tx.del_prefix(&format!("rm/k/{id}/{}/", req.id))?;
        Ok((announce(tx, &id, &[])?, item))
    })?;
    st.push_users(&who, None, &ServerMsg::Item { room: id, item });
    Ok(Json(DONE))
}

#[derive(Serialize, Deserialize)]
pub struct ReadReq {
    pub id: String,
    pub private: bool,
}

pub async fn read(
    State(st): State<AppState>,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<ReadReq>,
) -> ApiResult<Json<Done>> {
    check_item_id(&req.id)?;
    let who = st.tx(|tx| {
        access(tx, &id, &session.uid)?;
        let path = format!("rm/read/{id}/{}", session.uid);
        if tx
            .get_json::<Marker>(&path)?
            .is_some_and(|m| m.id >= req.id)
        {
            return Ok(Vec::new());
        }
        tx.put_json(
            &path,
            &Marker {
                id: req.id.clone(),
                private: req.private,
            },
        )?;
        if req.private {
            return Ok(vec![session.uid.clone()]);
        }
        announce(tx, &id, &[])
    })?;
    st.push_users(
        &who,
        session.did.as_deref(),
        &ServerMsg::Read {
            room: id,
            uid: session.uid,
            id: req.id,
        },
    );
    Ok(Json(DONE))
}

pub fn signal(
    st: &AppState,
    session: &Session,
    room: &str,
    doc: Option<String>,
    ct: String,
) -> ApiResult<()> {
    if ct.len() > 16 * 1024 {
        return Err(ApiError::TooLarge);
    }
    let who = st.tx(|tx| {
        access(tx, room, &session.uid)?;
        joined(tx, room)
    })?;
    let msg = ServerMsg::Signal {
        room: room.into(),
        doc: doc.clone(),
        from: session.uid.clone(),
        device: session.did.clone().unwrap_or_default(),
        ct,
    };
    match doc {
        Some(doc) => st.push_watchers(&doc, &who, session.did.as_deref(), &msg),
        None => st.push_users(&who, session.did.as_deref(), &msg),
    }
    Ok(())
}

const MAX_PRIVATE: usize = 256 * 1024;
const MAX_PRIVATE_RECORDS: u64 = 5000;

fn check_name(name: &str) -> ApiResult<()> {
    if (1..=160).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
    {
        Ok(())
    } else {
        Err(ApiError::bad("invalid record name"))
    }
}

#[derive(Serialize, Deserialize)]
pub struct PrivateReq {
    pub data: Option<String>,
}

pub async fn private_list(
    State(st): State<AppState>,
    session: Session,
) -> ApiResult<Json<dto::PrivateRecords>> {
    let prefix = format!("pr/{}/", session.uid);
    st.tx(|tx| {
        let records = tx
            .list_json::<String>(&prefix, None, MAX_PRIVATE_RECORDS as usize)?
            .into_iter()
            .map(|(k, v)| (k[prefix.len()..].to_string(), v))
            .collect();
        Ok(Json(dto::PrivateRecords { records }))
    })
}

pub async fn private_put(
    State(st): State<AppState>,
    session: Session,
    Path(name): Path<String>,
    ApiJson(req): ApiJson<PrivateReq>,
) -> ApiResult<Json<Done>> {
    check_name(&name)?;
    if req.data.as_ref().is_some_and(|d| d.len() > MAX_PRIVATE) {
        return Err(ApiError::TooLarge);
    }
    st.tx(|tx| {
        require_current(tx, &session)?;
        let path = format!("pr/{}/{name}", session.uid);
        match &req.data {
            None => {
                tx.del(&path)?;
            }
            Some(data) => {
                if tx.count(&format!("pr/{}/", session.uid))? >= MAX_PRIVATE_RECORDS {
                    return Err(ApiError::TooLarge);
                }
                tx.put_json(&path, data)?;
            }
        }
        Ok(())
    })?;
    st.push_user(
        &session.uid,
        session.did.as_deref(),
        &ServerMsg::Private {
            name,
            data: req.data,
        },
    );
    Ok(Json(DONE))
}

pub fn suspend(tx: &Tx<'_>, uid: &str) -> ApiResult<()> {
    for id in room_ids(tx, uid)? {
        let mut room = load(tx, &id)?;
        tx.del(&format!("rm/g/{id}/{:08}/{uid}", room.epoch))?;
        room.stale = true;
        room.rev += 1;
        save(tx, &room)?;
    }
    Ok(())
}

pub fn forget_identity(tx: &Tx<'_>, uid: &str) -> ApiResult<()> {
    suspend(tx, uid)?;
    for id in room_ids(tx, uid)? {
        for key in tx.keys(&format!("rm/k/{id}/"))? {
            if key.ends_with(&format!("/{uid}")) {
                tx.del(&key)?;
            }
        }
    }
    tx.del_prefix(&format!("pr/{uid}/"))?;
    Ok(())
}

pub fn record(st: &AppState, tx: &Tx<'_>, room: &mut Room, archive: &str) -> ApiResult<()> {
    if room.kind != "room" {
        return Err(ApiError::bad("only rooms can be recorded"));
    }
    if room.recorded {
        return Ok(());
    }
    put_member(
        tx,
        &room.id,
        &Member {
            uid: archive.into(),
            level: MEMBER,
            state: Standing::Joined,
            since: now_ms(),
            by: archive.into(),
        },
    )?;
    check_capacity(tx, room)?;
    room.recorded = true;
    room.rev += 1;
    event(st, tx, &room.id, "recorded", archive, None, None)?;
    save(tx, room)
}

pub fn unrecord(st: &AppState, tx: &Tx<'_>, room: &mut Room) -> ApiResult<()> {
    if !room.recorded {
        return Ok(());
    }
    for uid in joined(tx, &room.id)? {
        if load_user(tx, &uid)?.is_some_and(|u| u.service) {
            tx.del(&format!("rm/m/{}/{uid}", room.id))?;
            drop_access(tx, room, &uid)?;
            event(st, tx, &room.id, "unrecorded", &uid, None, None)?;
        }
    }
    room.recorded = false;
    room.rev += 1;
    save(tx, room)
}
