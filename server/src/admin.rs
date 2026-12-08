use axum::{
    Json,
    extract::{Path, State},
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::audit;
use crate::auth::{self, ClientIp, Operator, Session, require_current};
use crate::dto::{self, DONE, Done, ServerMsg};
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::identity::{self, User, devices, is_admin, load_user, name_path, normalize_username};
use crate::rooms::{self, Room};
use crate::state::{AppState, Tx};
use crate::util::{check_id, now_ms};

const INVITE_MS: u64 = 7 * 24 * 3_600_000;

#[derive(Serialize, Deserialize, Clone)]
pub struct Policy {
    pub registration: String,
    pub record: String,
    pub archive: Option<String>,
}

pub fn policy(st: &AppState, tx: &Tx<'_>) -> ApiResult<Policy> {
    Ok(tx.get_json("sys/policy")?.unwrap_or_else(|| Policy {
        registration: if st.cfg.open_registration {
            "open".into()
        } else {
            "invite".into()
        },
        record: "none".into(),
        archive: None,
    }))
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Invite {
    pub username: String,
    pub display_name: String,
    pub service: bool,
    pub admin: bool,
    pub expires: u64,
    pub hash: String,
}

fn require_admin(st: &AppState, tx: &Tx<'_>, session: &Session) -> ApiResult<User> {
    require_current(tx, session)?;
    let user = load_user(tx, &session.uid)?.ok_or(ApiError::Unauthorized)?;
    if user.disabled || !is_admin(st, &user) {
        return Err(ApiError::Forbidden(
            "This operation requires a named server admin.",
        ));
    }
    Ok(user)
}

fn users(tx: &Tx<'_>) -> ApiResult<Vec<User>> {
    Ok(tx
        .list_json("id/user/", None, usize::MAX >> 1)?
        .into_iter()
        .map(|(_, u)| u)
        .collect())
}

pub async fn overview(
    State(st): State<AppState>,
    session: Session,
) -> ApiResult<Json<dto::AdminOverview>> {
    st.tx(|tx| {
        require_admin(&st, tx, &session)?;
        let mut people = Vec::new();
        for u in users(tx)? {
            let devices = devices(tx, &u.id)?;
            people.push(dto::AdminUser {
                admin: is_admin(&st, &u),
                pending: tx.get(&format!("id/reset/{}", u.id))?.is_some(),
                last_seen: devices.iter().map(|d| d.last_seen).max().unwrap_or(0),
                devices: devices.len() as u64,
                id: u.id,
                username: u.username,
                display_name: u.display_name,
                service: u.service,
                disabled: u.disabled,
                created: u.created,
            });
        }
        let mut list = Vec::new();
        for (_, r) in tx.list_json::<Room>("rm/r/", None, usize::MAX >> 1)? {
            if r.kind != "dm" {
                list.push(dto::AdminRoom {
                    members: rooms::joined(tx, &r.id)?.len() as u64,
                    id: r.id,
                    kind: r.kind,
                    visibility: r.visibility,
                    label: r.label,
                    recorded: r.recorded,
                    created: r.created,
                });
            }
        }
        let now = now_ms();
        let invites = tx
            .list_json::<Invite>("id/invite/", None, usize::MAX >> 1)?
            .into_iter()
            .filter(|(_, i)| i.expires > now)
            .map(|(_, i)| dto::PendingInvite {
                username: i.username,
                display_name: i.display_name,
                service: i.service,
                admin: i.admin,
                expires: i.expires,
            })
            .collect();
        Ok(Json(dto::AdminOverview {
            users: people,
            rooms: list,
            invites,
            policy: policy(&st, tx)?,
        }))
    })
}

fn issue_invite(tx: &Tx<'_>, hk: &[u8; 32], req: CreateUserReq) -> ApiResult<dto::Reprovisioned> {
    let username = normalize_username(&req.username)?;
    let path = name_path(hk, &username);
    if tx.get(&path)?.is_some() {
        return Err(ApiError::Conflict("username_taken", json!({})));
    }
    let code = hex::encode(crate::util::random_bytes::<32>());
    let expires = now_ms() + INVITE_MS;
    tx.put_json(
        &path.replace("id/name/", "id/invite/"),
        &Invite {
            display_name: req
                .display_name
                .chars()
                .filter(|c| !c.is_control())
                .take(60)
                .collect(),
            username,
            service: req.service,
            admin: req.admin,
            expires,
            hash: auth::token_hash(&code),
        },
    )?;
    Ok(dto::Reprovisioned {
        enrollment_code: code,
        expires,
    })
}

pub fn take_invite(tx: &Tx<'_>, hk: &[u8; 32], username: &str, code: &str) -> ApiResult<Invite> {
    let path = name_path(hk, username).replace("id/name/", "id/invite/");
    let invite: Invite = tx.get_json(&path)?.ok_or(ApiError::Unauthorized)?;
    if invite.expires <= now_ms()
        || !crate::util::ct_eq(invite.hash.as_bytes(), auth::token_hash(code).as_bytes())
    {
        return Err(ApiError::Unauthorized);
    }
    tx.del(&path)?;
    Ok(invite)
}

#[derive(Serialize, Deserialize)]
pub struct CreateUserReq {
    pub username: String,
    pub display_name: String,
    pub service: bool,
    pub admin: bool,
}

pub async fn create_user(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    ApiJson(req): ApiJson<CreateUserReq>,
) -> ApiResult<Json<dto::Reprovisioned>> {
    session.device()?;
    session.require_fresh()?;
    if req.service && req.admin {
        return Err(ApiError::bad("a service account cannot be an admin"));
    }
    let hk = st.hmac_key()?;
    st.tx(|tx| {
        require_admin(&st, tx, &session)?;
        let detail = json!({ "target": req.username, "service": req.service, "admin": req.admin });
        let out = issue_invite(tx, &hk, req)?;
        audit::system(tx, &hk, &session, "user_invited", ip.0, detail)?;
        Ok(Json(out))
    })
}

#[derive(Serialize, Deserialize)]
pub struct ActionReq {
    pub action: String,
}

pub async fn update_user(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    Path(uid): Path<String>,
    ApiJson(req): ApiJson<ActionReq>,
) -> ApiResult<Json<Done>> {
    check_id(&uid)?;
    session.device()?;
    session.require_fresh()?;
    let hk = st.hmac_key()?;
    let (gone, who) = st.tx(|tx| {
        require_admin(&st, tx, &session)?;
        if uid == session.uid {
            return Err(ApiError::bad("another admin has to change your account"));
        }
        let mut user = load_user(tx, &uid)?.ok_or(ApiError::NotFound)?;
        let mut gone = Vec::new();
        let kind = match req.action.as_str() {
            "disable" => {
                user.disabled = true;
                gone = identity::drop_devices(tx, &uid)?;
                auth::revoke_matching(tx, &uid, None, None)?;
                rooms::suspend(tx, &uid)?;
                "user_disabled"
            }
            "enable" => {
                user.disabled = false;
                "user_enabled"
            }
            "promote" => {
                if user.service {
                    return Err(ApiError::bad("a service account cannot be an admin"));
                }
                user.admin = true;
                "admin_granted"
            }
            "demote" => {
                user.admin = false;
                "admin_removed"
            }
            _ => return Err(ApiError::bad("unknown action")),
        };
        tx.put_json(&format!("id/user/{uid}"), &user)?;
        audit::system(tx, &hk, &session, kind, ip.0, json!({ "target": uid }))?;
        let mut who = Vec::new();
        for id in rooms::room_ids(tx, &uid)? {
            who.push((rooms::joined(tx, &id)?, id));
        }
        Ok((gone, who))
    })?;
    for did in gone {
        st.kick(&did);
    }
    for (people, room) in who {
        st.push_users(&people, None, &ServerMsg::Room { room });
    }
    Ok(Json(DONE))
}

pub async fn update_room(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    Path(id): Path<String>,
    ApiJson(req): ApiJson<ActionReq>,
) -> ApiResult<Json<Done>> {
    session.device()?;
    session.require_fresh()?;
    let hk = st.hmac_key()?;
    let who = st.tx(|tx| {
        require_admin(&st, tx, &session)?;
        let mut room = rooms::load(tx, &id)?;
        if room.kind == "dm" {
            return Err(ApiError::NotFound);
        }
        let mut who = rooms::joined(tx, &id)?;
        let kind = match req.action.as_str() {
            "destroy" => {
                rooms::erase(tx, &room)?;
                "room_destroyed"
            }
            "record" => {
                let policy = policy(&st, tx)?;
                let archive = policy
                    .archive
                    .ok_or_else(|| ApiError::bad("choose an archive account first"))?;
                rooms::record(&st, tx, &mut room, &archive)?;
                who.push(archive);
                "room_recorded"
            }
            "unrecord" => {
                rooms::unrecord(&st, tx, &mut room)?;
                "room_unrecorded"
            }
            _ => return Err(ApiError::bad("unknown action")),
        };
        audit::system(tx, &hk, &session, kind, ip.0, json!({ "room": id }))?;
        Ok(who)
    })?;
    st.push_users(&who, None, &ServerMsg::Room { room: id });
    Ok(Json(DONE))
}

pub async fn set_policy(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    ApiJson(req): ApiJson<Policy>,
) -> ApiResult<Json<Done>> {
    session.device()?;
    session.require_fresh()?;
    if !["open", "invite"].contains(&req.registration.as_str())
        || !["none", "chosen", "all"].contains(&req.record.as_str())
    {
        return Err(ApiError::bad("unknown policy"));
    }
    let hk = st.hmac_key()?;
    let touched = st.tx(|tx| {
        require_admin(&st, tx, &session)?;
        if let Some(uid) = &req.archive {
            check_id(uid)?;
            if !load_user(tx, uid)?.is_some_and(|u| u.service && !u.disabled) {
                return Err(ApiError::bad("the archive must be an active service account"));
            }
        } else if req.record != "none" {
            return Err(ApiError::bad("choose an archive account first"));
        }
        let mut touched = Vec::new();
        for (_, mut room) in tx.list_json::<Room>("rm/r/", None, usize::MAX >> 1)? {
            if room.kind != "room" {
                continue;
            }
            let people = rooms::joined(tx, &room.id)?;
            match (req.record.as_str(), room.recorded, &req.archive) {
                ("none", true, _) => rooms::unrecord(&st, tx, &mut room)?,
                ("all", false, Some(uid)) => rooms::record(&st, tx, &mut room, uid)?,
                (_, true, Some(uid)) if !people.contains(uid) => {
                    rooms::unrecord(&st, tx, &mut room)?;
                    rooms::record(&st, tx, &mut room, uid)?;
                }
                _ => continue,
            }
            touched.push((people, room.id));
        }
        tx.put_json("sys/policy", &req)?;
        audit::system(
            tx,
            &hk,
            &session,
            "policy_changed",
            ip.0,
            json!({ "registration": req.registration, "record": req.record, "archive": req.archive }),
        )?;
        Ok(touched)
    })?;
    for (people, room) in touched {
        st.push_users(&people, None, &ServerMsg::Room { room });
    }
    Ok(Json(DONE))
}

pub async fn log(State(st): State<AppState>, session: Session) -> ApiResult<Json<dto::AuditLog>> {
    st.tx(|tx| {
        require_admin(&st, tx, &session)?;
        audit::tail(tx, audit::SYSTEM, 500)
    })
    .map(Json)
}

#[derive(Serialize, Deserialize)]
pub struct BootstrapReq {
    pub username: String,
}

pub async fn bootstrap(
    State(st): State<AppState>,
    ip: ClientIp,
    _op: Operator,
    ApiJson(req): ApiJson<BootstrapReq>,
) -> ApiResult<Json<dto::Bootstrapped>> {
    let hk = st.hmac_key()?;
    st.tx(|tx| {
        if users(tx)?.iter().any(|u| !u.disabled && is_admin(&st, u)) {
            return Err(ApiError::Conflict("admin_exists", json!({})));
        }
        let username = normalize_username(&req.username)?;
        let code = match identity::user_by_name(tx, &hk, &username)? {
            Some(mut user) if !user.service => {
                user.admin = true;
                user.disabled = false;
                tx.put_json(&format!("id/user/{}", user.id), &user)?;
                None
            }
            Some(_) => return Err(ApiError::bad("a service account cannot be an admin")),
            None => Some(
                issue_invite(
                    tx,
                    &hk,
                    CreateUserReq {
                        username: username.clone(),
                        display_name: username.clone(),
                        service: false,
                        admin: true,
                    },
                )?
                .enrollment_code,
            ),
        };
        audit::record(
            tx,
            &hk,
            audit::SYSTEM,
            "admin_bootstrapped",
            None,
            ip.0,
            json!({ "target": username }),
        )?;
        Ok(Json(dto::Bootstrapped {
            enrollment_code: code,
        }))
    })
}
