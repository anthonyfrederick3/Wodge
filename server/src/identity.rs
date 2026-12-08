//! Accounts, devices and prekeys.
//!
//! The server stores public keys and wrapped (encrypted) private material. It
//! cannot derive any user key: the account key arrives already encrypted under
//! a key that only the passphrase or the recovery key can rebuild.
//!
//! Each browser is a device with its own identity keys, as in Wire. A device
//! must present a certificate signed by the account key, so the server cannot
//! attach a device of its own to an account.

use axum::{
    Json,
    extract::{Path, State},
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::audit;
use crate::auth::{self, ClientIp, Session, check_challenge, make_challenge, verify_sig};
use crate::dto::{self, DONE, Done, ServerMsg};
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::state::{AppState, Tx};
use crate::util::{b64, check_id, hmac_sha256, now_ms, random_id, unb64, unb64_n};

pub const MAX_DEVICES: usize = 8;
const MAX_PREKEYS_PER_DEVICE: u64 = 400;

#[derive(Serialize, Deserialize, Clone)]
pub struct Kdf {
    pub alg: String,
    /// Memory in KiB.
    pub m: u32,
    pub t: u32,
    pub p: u32,
    pub salt: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct User {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub kdf: Kdf,
    /// Ed25519 public key derived from the passphrase. Sign-in proves possession.
    pub auth_pub: String,
    /// Same, derived from the recovery key.
    pub recovery_auth_pub: String,
    /// The account key, encrypted under the passphrase-derived key.
    pub wrapped_ak: String,
    /// The account key, encrypted under the recovery-derived key.
    pub recovery_wrapped_ak: String,
    /// Ed25519 public key that certifies this account's devices.
    pub account_pub: String,
    pub box_pub: String,
    pub box_sig: String,
    #[serde(default)]
    pub admin: bool,
    #[serde(default)]
    pub service: bool,
    #[serde(default)]
    pub disabled: bool,
    pub created: u64,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct SignedPrekey {
    pub id: u32,
    pub key: String,
    pub sig: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Device {
    pub id: String,
    pub label: String,
    pub ik_sign: String,
    pub ik_dh: String,
    pub cert: String,
    pub spk: SignedPrekey,
    pub created: u64,
    pub last_seen: u64,
}

#[derive(Serialize, Deserialize)]
pub struct OneTimeKey {
    pub id: u32,
    pub key: String,
}

#[derive(Serialize, Deserialize)]
pub struct DeviceReq {
    pub id: String,
    pub label: String,
    pub ik_sign: String,
    pub ik_dh: String,
    pub cert: String,
    pub spk: SignedPrekey,
    #[serde(default)]
    pub opks: Vec<OneTimeKey>,
}

pub fn normalize_username(raw: &str) -> ApiResult<String> {
    let name = raw.trim().to_ascii_lowercase();
    let ok = (3..=32).contains(&name.len())
        && name.bytes().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
        });
    if ok {
        Ok(name)
    } else {
        Err(ApiError::bad(
            "Usernames are 3 to 32 characters: letters, digits, dot, dash or underscore.",
        ))
    }
}

/// Usernames are indexed by keyed hash, so they do not appear in storage paths.
pub fn name_path(hk: &[u8; 32], name: &str) -> String {
    format!(
        "id/name/{}",
        hex::encode(hmac_sha256(hk, &[b"username", name.as_bytes()]))
    )
}

pub fn load_user(tx: &Tx<'_>, uid: &str) -> ApiResult<Option<User>> {
    tx.get_json(&format!("id/user/{uid}"))
}

pub fn user_by_name(tx: &Tx<'_>, hk: &[u8; 32], name: &str) -> ApiResult<Option<User>> {
    match tx.get(&name_path(hk, name))? {
        Some(uid) => load_user(tx, &String::from_utf8_lossy(&uid)),
        None => Ok(None),
    }
}

pub fn devices(tx: &Tx<'_>, uid: &str) -> ApiResult<Vec<Device>> {
    Ok(tx
        .list_json::<Device>(&format!("id/device/{uid}/"), None, 64)?
        .into_iter()
        .map(|(_, d)| d)
        .collect())
}

pub fn device_ids(tx: &Tx<'_>, uid: &str) -> ApiResult<Vec<String>> {
    let prefix = format!("id/device/{uid}/");
    Ok(tx
        .keys(&prefix)?
        .into_iter()
        .map(|k| k[prefix.len()..].to_string())
        .collect())
}

pub fn drop_devices(tx: &Tx<'_>, uid: &str) -> ApiResult<Vec<String>> {
    let ids = device_ids(tx, uid)?;
    for did in &ids {
        tx.del(&format!("id/device/{uid}/{did}"))?;
        tx.del_prefix(&format!("id/opk/{did}/"))?;
        tx.del_prefix(&format!("mq/{did}/"))?;
    }
    Ok(ids)
}

fn check_kdf(k: &Kdf) -> ApiResult<()> {
    let sane = k.alg == "argon2id"
        && (19_456..=1_048_576).contains(&k.m)
        && (1..=10).contains(&k.t)
        && (1..=4).contains(&k.p);
    if !sane {
        return Err(ApiError::bad("unsupported key derivation parameters"));
    }
    unb64_n::<16>(&k.salt).map(|_| ())
}

fn check_wrapped(value: &str) -> ApiResult<()> {
    // nonce (24) + 32-byte key + tag (16)
    if unb64(value)?.len() == 72 {
        Ok(())
    } else {
        Err(ApiError::bad("wrapped key has the wrong length"))
    }
}

fn public_user(u: &User) -> dto::PublicUser {
    dto::PublicUser {
        id: u.id.clone(),
        username: u.username.clone(),
        display_name: u.display_name.clone(),
        account_pub: u.account_pub.clone(),
        box_pub: u.box_pub.clone(),
        box_sig: u.box_sig.clone(),
    }
}

fn clean_label(raw: &str) -> String {
    let label: String = raw.chars().filter(|c| !c.is_control()).take(60).collect();
    if label.trim().is_empty() {
        "Browser".into()
    } else {
        label.trim().to_string()
    }
}

/// Check the device certificate (account key signs the device keys) and the
/// signed prekey (device key signs the prekey), then store the device.
fn store_device(tx: &Tx<'_>, user: &User, req: &DeviceReq) -> ApiResult<Device> {
    check_id(&req.id)?;
    let account_pub = unb64_n::<32>(&user.account_pub)?;
    let ik_sign = unb64_n::<32>(&req.ik_sign)?;
    let ik_dh = unb64_n::<32>(&req.ik_dh)?;
    let cert = unb64_n::<64>(&req.cert)?;
    let mut msg = b"airlock-device-v1".to_vec();
    msg.extend_from_slice(&account_pub);
    msg.extend_from_slice(req.id.as_bytes());
    msg.extend_from_slice(&ik_sign);
    msg.extend_from_slice(&ik_dh);
    if !verify_sig(&account_pub, &msg, &cert) {
        return Err(ApiError::bad(
            "device certificate is not signed by the account key",
        ));
    }
    check_spk(&ik_sign, &req.spk)?;

    let path = format!("id/device/{}/{}", user.id, req.id);
    let existing: Option<Device> = tx.get_json(&path)?;
    if existing.is_none() && device_ids(tx, &user.id)?.len() >= MAX_DEVICES {
        return Err(ApiError::Conflict(
            "too_many_devices",
            json!({ "max": MAX_DEVICES }),
        ));
    }
    let now = now_ms();
    let device = Device {
        id: req.id.clone(),
        label: clean_label(&req.label),
        ik_sign: req.ik_sign.clone(),
        ik_dh: req.ik_dh.clone(),
        cert: req.cert.clone(),
        spk: req.spk.clone(),
        created: existing.map(|d| d.created).unwrap_or(now),
        last_seen: now,
    };
    tx.put_json(&path, &device)?;
    store_prekeys(tx, &device.id, &req.opks)?;
    Ok(device)
}

fn check_spk(ik_sign: &[u8; 32], spk: &SignedPrekey) -> ApiResult<()> {
    let key = unb64_n::<32>(&spk.key)?;
    let sig = unb64_n::<64>(&spk.sig)?;
    let mut msg = b"airlock-spk-v1".to_vec();
    msg.extend_from_slice(&key);
    if verify_sig(ik_sign, &msg, &sig) {
        Ok(())
    } else {
        Err(ApiError::bad("signed prekey has a bad signature"))
    }
}

fn store_prekeys(tx: &Tx<'_>, did: &str, keys: &[OneTimeKey]) -> ApiResult<u64> {
    let prefix = format!("id/opk/{did}/");
    let mut count = tx.count(&prefix)?;
    for k in keys.iter().take(200) {
        if count >= MAX_PREKEYS_PER_DEVICE {
            break;
        }
        unb64_n::<32>(&k.key)?;
        tx.put(&format!("{prefix}{:010}", k.id), k.key.as_bytes())?;
        count += 1;
    }
    Ok(count)
}

// ---------------------------------------------------------------- handlers

#[derive(Serialize, Deserialize)]
pub struct RegisterReq {
    username: String,
    display_name: String,
    kdf: Option<Kdf>,
    auth_pub: Option<String>,
    wrapped_ak: Option<String>,
    oidc_grant: Option<String>,
    enrollment_code: Option<String>,
    recovery_auth_pub: String,
    recovery_wrapped_ak: String,
    account_pub: String,
    box_pub: String,
    box_sig: String,
    device: DeviceReq,
}

pub async fn register(
    State(st): State<AppState>,
    ip: ClientIp,
    ApiJson(req): ApiJson<RegisterReq>,
) -> ApiResult<Json<dto::Registered>> {
    if !st
        .limiter
        .hit(&format!("register:{}", ip.key()), 20, 3_600_000)
    {
        return Err(ApiError::RateLimited);
    }
    let username = normalize_username(&req.username)?;
    let oidc = req
        .oidc_grant
        .as_deref()
        .map(|secret| st.oidc.take(secret, None))
        .transpose()?;
    if oidc.is_none() && !st.cfg.passphrase {
        return Err(ApiError::Forbidden("Passphrase sign-in is disabled."));
    }
    let hk = st.hmac_key()?;
    let (kdf, auth_pub, wrapped_ak) = match (req.kdf, req.auth_pub, req.wrapped_ak) {
        (Some(kdf), Some(auth), Some(wrapped)) if st.cfg.passphrase => {
            check_kdf(&kdf)?;
            unb64_n::<32>(&auth)?;
            check_wrapped(&wrapped)?;
            (kdf, auth, wrapped)
        }
        (None, None, None) if oidc.is_some() => (
            decoy_kdf(&hk, &username),
            b64(crate::util::random_bytes::<32>()),
            String::new(),
        ),
        _ => {
            return Err(ApiError::bad(
                "Provide all enabled passphrase credentials together.",
            ));
        }
    };
    unb64_n::<32>(&req.recovery_auth_pub)?;
    let account_pub = unb64_n::<32>(&req.account_pub)?;
    let mut box_msg = b"airlock-box-v1".to_vec();
    box_msg.extend_from_slice(&account_pub);
    box_msg.extend_from_slice(&unb64_n::<32>(&req.box_pub)?);
    if !verify_sig(&account_pub, &box_msg, &unb64_n::<64>(&req.box_sig)?) {
        return Err(ApiError::bad(
            "the encryption key is not signed by the account key",
        ));
    }
    check_wrapped(&req.recovery_wrapped_ak)?;
    let display_name: String = req
        .display_name
        .chars()
        .filter(|c| !c.is_control())
        .take(60)
        .collect();
    let display_name = if display_name.trim().is_empty() {
        username.clone()
    } else {
        display_name.trim().to_string()
    };

    let ttl = st.cfg.token_ttl_ms;
    let method = if oidc.is_some() { "oidc" } else { "passphrase" };
    let (token, session, user) = st.tx(|tx| {
        let name_key = name_path(&hk, &username);
        let old = user_by_name(tx, &hk, &username)?;
        let mut invite = None;
        let uid = match (&old, &req.enrollment_code) {
            (None, None) => {
                if oidc.is_none() && crate::admin::policy(&st, tx)?.registration != "open" {
                    return Err(ApiError::Forbidden(
                        "An admin has to create your account first.",
                    ));
                }
                random_id()
            }
            (Some(old), Some(code)) => {
                let reset: Reset = tx
                    .get_json(&format!("id/reset/{}", old.id))?
                    .ok_or(ApiError::Unauthorized)?;
                if reset.expires <= now_ms()
                    || !crate::util::ct_eq(reset.hash.as_bytes(), auth::token_hash(code).as_bytes())
                    || old.account_pub == req.account_pub
                    || old.recovery_auth_pub == req.recovery_auth_pub
                    || old.auth_pub == auth_pub
                {
                    return Err(ApiError::Unauthorized);
                }
                if let Some(previous) =
                    tx.get_json::<String>(&format!("id/oidc-user/{}", old.id))?
                    && oidc.as_ref().is_some_and(|g| g.binding != previous)
                {
                    return Err(ApiError::Unauthorized);
                }
                tx.del(&format!("id/reset/{}", old.id))?;
                crate::rooms::forget_identity(tx, &old.id)?;
                old.id.clone()
            }
            (Some(_), None) => return Err(ApiError::Conflict("username_taken", json!({}))),
            (None, Some(code)) => {
                invite = Some(crate::admin::take_invite(tx, &hk, &username, code)?);
                random_id()
            }
        };
        if let Some(grant) = &oidc {
            bind_oidc(tx, &uid, &grant.binding)?;
        }
        let first = st.cfg.dev && old.is_none() && tx.count("id/user/")? == 0;
        let user = User {
            id: uid,
            username: username.clone(),
            display_name: old
                .as_ref()
                .map(|u| u.display_name.clone())
                .or_else(|| {
                    invite
                        .as_ref()
                        .map(|i| i.display_name.trim().to_string())
                        .filter(|n| !n.is_empty())
                })
                .unwrap_or_else(|| display_name.clone()),
            kdf: kdf.clone(),
            auth_pub: auth_pub.clone(),
            recovery_auth_pub: req.recovery_auth_pub.clone(),
            wrapped_ak: wrapped_ak.clone(),
            recovery_wrapped_ak: req.recovery_wrapped_ak.clone(),
            account_pub: req.account_pub.clone(),
            box_pub: req.box_pub.clone(),
            box_sig: req.box_sig.clone(),
            admin: first
                || old.as_ref().is_some_and(|u| u.admin)
                || invite.as_ref().is_some_and(|i| i.admin),
            service: old.as_ref().is_some_and(|u| u.service)
                || invite.as_ref().is_some_and(|i| i.service),
            disabled: old.as_ref().is_some_and(|u| u.disabled),
            created: old.as_ref().map(|u| u.created).unwrap_or_else(now_ms),
        };
        tx.put_json(&format!("id/user/{}", user.id), &user)?;
        tx.put(&name_key, user.id.as_bytes())?;
        let device = store_device(tx, &user, &req.device)?;
        let (token, session) = auth::issue(tx, &user.id, Some(&device.id), false, method, ttl)?;
        audit::record(
            tx,
            &hk,
            &user.id,
            if old.is_some() {
                "identity_reprovisioned"
            } else {
                "account_created"
            },
            Some(&device.id),
            ip.0,
            json!({ "label": device.label }),
        )?;
        Ok((token, session, user))
    })?;

    Ok(Json(dto::Registered {
        token,
        expires: session.expires,
        user: public_user(&user),
        device_id: session.did,
    }))
}

#[derive(Serialize, Deserialize)]
pub struct StartReq {
    username: String,
    #[serde(default)]
    method: Option<String>,
    oidc_grant: Option<String>,
}

fn method_of(raw: Option<&str>) -> ApiResult<&'static str> {
    match raw.unwrap_or("passphrase") {
        "passphrase" => Ok("passphrase"),
        "recovery" => Ok("recovery"),
        "oidc" => Ok("oidc"),
        _ => Err(ApiError::bad("unknown sign-in method")),
    }
}

fn enabled_method(st: &AppState, method: &str) -> ApiResult<()> {
    if if method == "oidc" {
        st.cfg.oidc.is_some()
    } else {
        st.cfg.passphrase
    } {
        Ok(())
    } else {
        Err(ApiError::Forbidden("This sign-in method is disabled."))
    }
}

fn challenge_method(method: &str, grant: Option<&str>) -> ApiResult<String> {
    if method == "oidc" {
        let secret = grant.ok_or(ApiError::Unauthorized)?;
        return Ok(format!("oidc:{}", auth::token_hash(secret)));
    }
    Ok(method.to_string())
}

fn decoy_kdf(hk: &[u8; 32], username: &str) -> Kdf {
    Kdf {
        alg: "argon2id".into(),
        m: 65_536,
        t: 3,
        p: 1,
        salt: b64(&hmac_sha256(hk, &[b"decoy-salt", username.as_bytes()])[..16]),
    }
}

/// Step one of sign-in: hand out the key-derivation parameters and a one-time
/// challenge. Unknown usernames get the same shape of answer, with a salt that
/// is stable per name, so this call does not reveal who has an account.
pub async fn auth_start(
    State(st): State<AppState>,
    ip: ClientIp,
    ApiJson(req): ApiJson<StartReq>,
) -> ApiResult<Json<dto::AuthStarted>> {
    if !st.limiter.hit(&format!("auth-ip:{}", ip.key()), 60, 60_000) {
        return Err(ApiError::RateLimited);
    }
    let username = normalize_username(&req.username)?;
    let method = method_of(req.method.as_deref())?;
    enabled_method(&st, method)?;
    let hk = st.hmac_key()?;
    let user = st.tx(|tx| user_by_name(tx, &hk, &username))?;
    let kdf = user
        .map(|u| u.kdf)
        .unwrap_or_else(|| decoy_kdf(&hk, &username));
    Ok(Json(dto::AuthStarted {
        kdf,
        challenge: make_challenge(
            &hk,
            &username,
            &challenge_method(method, req.oidc_grant.as_deref())?,
        ),
    }))
}

#[derive(Serialize, Deserialize)]
pub struct FinishReq {
    username: String,
    #[serde(default)]
    method: Option<String>,
    challenge: String,
    signature: String,
    oidc_grant: Option<String>,
    #[serde(default)]
    device_id: Option<String>,
}

/// Step two: verify the signature over the challenge and issue a token.
pub async fn auth_finish(
    State(st): State<AppState>,
    ip: ClientIp,
    ApiJson(req): ApiJson<FinishReq>,
) -> ApiResult<Json<dto::AuthFinished>> {
    let username = normalize_username(&req.username)?;
    let method = method_of(req.method.as_deref())?;
    enabled_method(&st, method)?;
    // Ten wrong guesses per account per minute, wherever they come from.
    let fail_key = format!("auth-fail:{username}");
    let hk = st.hmac_key()?;
    let challenge_binding = challenge_method(method, req.oidc_grant.as_deref())?;
    check_challenge(&st, &hk, &username, &challenge_binding, &req.challenge)?;
    let signature = unb64_n::<64>(&req.signature).map_err(|_| ApiError::Unauthorized)?;
    if let Some(d) = &req.device_id {
        check_id(d)?;
    }

    let grant = if method == "oidc" {
        Some(st.oidc.take(
            req.oidc_grant.as_deref().ok_or(ApiError::Unauthorized)?,
            None,
        )?)
    } else {
        None
    };
    let message = format!("airlock-auth-v1\n{method}\n{username}\n{}", req.challenge);
    let ttl = st.cfg.token_ttl_ms;
    let outcome = st.tx(|tx| {
        let Some(user) = user_by_name(tx, &hk, &username)? else {
            return Ok(None);
        };
        if user.disabled
            || tx.get(&format!("id/reset/{}", user.id))?.is_some()
            || (method == "passphrase" && user.wrapped_ak.is_empty())
        {
            return Ok(None);
        }
        if let Some(grant) = &grant
            && tx.get_json::<String>(&grant.binding)?.as_deref() != Some(&user.id)
        {
            return Ok(None);
        }
        let key = if method == "passphrase" {
            &user.auth_pub
        } else {
            &user.recovery_auth_pub
        };
        if !verify_sig(&unb64_n::<32>(key)?, message.as_bytes(), &signature) {
            audit::record(
                tx,
                &hk,
                &user.id,
                "sign_in_failed",
                None,
                ip.0,
                json!({ "method": method }),
            )?;
            return Ok(None);
        }
        // A known device keeps its identity; a new browser registers next.
        let device_path = req
            .device_id
            .as_ref()
            .map(|d| format!("id/device/{}/{d}", user.id));
        let mut device: Option<Device> = match &device_path {
            Some(p) => tx.get_json(p)?,
            None => None,
        };
        if let (Some(d), Some(p)) = (device.as_mut(), &device_path) {
            d.last_seen = now_ms();
            tx.put_json(p, d)?;
        }
        let did = device.as_ref().map(|d| d.id.as_str());
        let (token, session) = auth::issue(tx, &user.id, did, false, method, ttl)?;
        audit::record(
            tx,
            &hk,
            &user.id,
            "sign_in",
            did,
            ip.0,
            json!({ "method": method }),
        )?;
        Ok(Some((token, session, user)))
    })?;

    let Some((token, session, user)) = outcome else {
        if !st.limiter.hit(&fail_key, 10, 60_000) {
            return Err(ApiError::RateLimited);
        }
        return Err(ApiError::Unauthorized);
    };
    let wrapped = if method != "passphrase" {
        &user.recovery_wrapped_ak
    } else {
        &user.wrapped_ak
    };
    Ok(Json(dto::AuthFinished {
        token,
        expires: session.expires,
        user: public_user(&user),
        wrapped_ak: wrapped.clone(),
        device_id: session.did,
    }))
}

pub async fn logout(State(st): State<AppState>, session: Session) -> ApiResult<Json<Done>> {
    st.tx(|tx| auth::revoke(tx, &session))?;
    Ok(Json(DONE))
}

#[derive(Serialize, Deserialize)]
pub struct PassphraseReq {
    kdf: Kdf,
    auth_pub: String,
    wrapped_ak: String,
}

/// Change the passphrase. Only the wrapped account key and the sign-in key
/// change; no stored data is re-encrypted. Every other session is signed out.
pub async fn change_passphrase(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    ApiJson(req): ApiJson<PassphraseReq>,
) -> ApiResult<Json<dto::PassphraseChanged>> {
    enabled_method(&st, "passphrase")?;
    session.require_fresh()?;
    check_kdf(&req.kdf)?;
    unb64_n::<32>(&req.auth_pub)?;
    check_wrapped(&req.wrapped_ak)?;
    let hk = st.hmac_key()?;
    let gone = st.tx(|tx| {
        auth::require_current(tx, &session)?;
        let mut user = load_user(tx, &session.uid)?.ok_or(ApiError::Unauthorized)?;
        user.kdf = req.kdf.clone();
        user.auth_pub = req.auth_pub.clone();
        user.wrapped_ak = req.wrapped_ak.clone();
        tx.put_json(&format!("id/user/{}", user.id), &user)?;
        audit::record(
            tx,
            &hk,
            &user.id,
            "passphrase_changed",
            session.did.as_deref(),
            ip.0,
            json!({ "via": session.method }),
        )?;
        auth::revoke_matching(tx, &user.id, None, Some(&session.hash))
    })?;
    Ok(Json(dto::PassphraseChanged {
        ok: true,
        signed_out: gone.len(),
    }))
}

#[derive(Serialize, Deserialize)]
pub struct RecoveryReq {
    recovery_auth_pub: String,
    recovery_wrapped_ak: String,
}

/// Replace the recovery key. The old one stops working.
pub async fn change_recovery(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    ApiJson(req): ApiJson<RecoveryReq>,
) -> ApiResult<Json<Done>> {
    session.require_fresh()?;
    unb64_n::<32>(&req.recovery_auth_pub)?;
    check_wrapped(&req.recovery_wrapped_ak)?;
    let hk = st.hmac_key()?;
    st.tx(|tx| {
        auth::require_current(tx, &session)?;
        let mut user = load_user(tx, &session.uid)?.ok_or(ApiError::Unauthorized)?;
        user.recovery_auth_pub = req.recovery_auth_pub.clone();
        user.recovery_wrapped_ak = req.recovery_wrapped_ak.clone();
        tx.put_json(&format!("id/user/{}", user.id), &user)?;
        audit::record(
            tx,
            &hk,
            &user.id,
            "recovery_key_replaced",
            session.did.as_deref(),
            ip.0,
            json!({}),
        )
    })?;
    Ok(Json(DONE))
}

pub async fn me(State(st): State<AppState>, session: Session) -> ApiResult<Json<dto::Me>> {
    st.tx(|tx| {
        let user = load_user(tx, &session.uid)?.ok_or(ApiError::Unauthorized)?;
        let devices = devices(tx, &user.id)?
            .into_iter()
            .map(|d| dto::OwnDevice {
                current: Some(&d.id) == session.did.as_ref(),
                id: d.id,
                label: d.label,
                created: d.created,
                last_seen: d.last_seen,
                ik_sign: d.ik_sign,
            })
            .collect();
        let prekeys = match &session.did {
            Some(d) => tx.count(&format!("id/opk/{d}/"))?,
            None => 0,
        };
        Ok(Json(dto::Me {
            is_admin: is_admin(&st, &user),
            user: dto::OwnUser {
                id: user.id,
                username: user.username,
                display_name: user.display_name,
                account_pub: user.account_pub,
                kdf: user.kdf,
                created: user.created,
            },
            device_id: session.did.clone(),
            devices,
            prekeys,
            expires: session.expires,
        }))
    })
}

#[derive(Serialize, Deserialize)]
pub struct AddDeviceReq {
    device: DeviceReq,
}

/// Register this browser as a device. The token used so far is replaced by
/// one that is bound to the device.
pub async fn add_device(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    ApiJson(req): ApiJson<AddDeviceReq>,
) -> ApiResult<Json<dto::DeviceAdded>> {
    let hk = st.hmac_key()?;
    let ttl = st.cfg.token_ttl_ms;
    let (token, new_session) = st.tx(|tx| {
        auth::require_current(tx, &session)?;
        let user = load_user(tx, &session.uid)?.ok_or(ApiError::Unauthorized)?;
        let device = store_device(tx, &user, &req.device)?;
        crate::rooms::check_rooms_of(tx, &user.id)?;
        auth::revoke(tx, &session)?;
        let issued = auth::issue(tx, &user.id, Some(&device.id), false, &session.method, ttl)?;
        audit::record(
            tx,
            &hk,
            &user.id,
            "device_added",
            Some(&device.id),
            ip.0,
            json!({ "label": device.label }),
        )?;
        Ok(issued)
    })?;
    st.push_user(
        &session.uid,
        new_session.did.as_deref(),
        &ServerMsg::Devices,
    );
    Ok(Json(dto::DeviceAdded {
        token,
        expires: new_session.expires,
        device_id: new_session.did,
    }))
}

pub async fn revoke_device(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    Path(did): Path<String>,
) -> ApiResult<Json<Done>> {
    check_id(&did)?;
    let hk = st.hmac_key()?;
    st.tx(|tx| {
        auth::require_current(tx, &session)?;
        let path = format!("id/device/{}/{did}", session.uid);
        let device: Device = tx.get_json(&path)?.ok_or(ApiError::NotFound)?;
        tx.del(&path)?;
        tx.del_prefix(&format!("id/opk/{did}/"))?;
        tx.del_prefix(&format!("mq/{did}/"))?;
        audit::record(
            tx,
            &hk,
            &session.uid,
            "device_revoked",
            session.did.as_deref(),
            ip.0,
            json!({ "device": did, "label": device.label }),
        )?;
        auth::revoke_matching(tx, &session.uid, Some(&did), None)
    })?;
    st.kick(&did);
    st.push_user(&session.uid, None, &ServerMsg::Devices);
    Ok(Json(DONE))
}

#[derive(Serialize, Deserialize)]
pub struct PrekeyReq {
    #[serde(default)]
    spk: Option<SignedPrekey>,
    #[serde(default)]
    opks: Vec<OneTimeKey>,
}

pub async fn upload_prekeys(
    State(st): State<AppState>,
    session: Session,
    ApiJson(req): ApiJson<PrekeyReq>,
) -> ApiResult<Json<dto::PrekeyCount>> {
    let did = session.device()?.to_string();
    let count = st.tx(|tx| {
        let path = format!("id/device/{}/{did}", session.uid);
        let mut device: Device = tx.get_json(&path)?.ok_or(ApiError::Unauthorized)?;
        if let Some(spk) = &req.spk {
            check_spk(&unb64_n::<32>(&device.ik_sign)?, spk)?;
            device.spk = spk.clone();
            tx.put_json(&path, &device)?;
        }
        store_prekeys(tx, &did, &req.opks)
    })?;
    Ok(Json(dto::PrekeyCount { prekeys: count }))
}

#[derive(Serialize, Deserialize)]
pub struct LookupReq {
    username: String,
}

/// Find a user by exact username. The name travels in the body, not the URL.
pub async fn lookup(
    State(st): State<AppState>,
    session: Session,
    ApiJson(req): ApiJson<LookupReq>,
) -> ApiResult<Json<dto::PublicUser>> {
    if !st
        .limiter
        .hit(&format!("lookup:{}", session.uid), 60, 60_000)
    {
        return Err(ApiError::RateLimited);
    }
    let username = normalize_username(&req.username).map_err(|_| ApiError::NotFound)?;
    let hk = st.hmac_key()?;
    let user = st
        .tx(|tx| user_by_name(tx, &hk, &username))?
        .ok_or(ApiError::NotFound)?;
    Ok(Json(public_user(&user)))
}

pub async fn get_user(
    State(st): State<AppState>,
    _session: Session,
    Path(uid): Path<String>,
) -> ApiResult<Json<dto::UserWithDevices>> {
    check_id(&uid)?;
    st.tx(|tx| {
        let user = load_user(tx, &uid)?.ok_or(ApiError::NotFound)?;
        Ok(Json(dto::UserWithDevices {
            user: public_user(&user),
            devices: device_ids(tx, &uid)?,
        }))
    })
}

#[derive(Serialize, Deserialize, Default)]
pub struct BundleReq {
    #[serde(default)]
    devices: Option<Vec<String>>,
}

/// Prekey bundles for starting sessions with a user's devices. Each call
/// hands out, and deletes, one one-time prekey per device.
pub async fn bundles(
    State(st): State<AppState>,
    session: Session,
    Path(uid): Path<String>,
    ApiJson(req): ApiJson<BundleReq>,
) -> ApiResult<Json<dto::Bundles>> {
    check_id(&uid)?;
    if !st
        .limiter
        .hit(&format!("bundles:{}", session.uid), 120, 60_000)
    {
        return Err(ApiError::RateLimited);
    }
    st.tx(|tx| {
        let user = load_user(tx, &uid)?.ok_or(ApiError::NotFound)?;
        let mut out = Vec::new();
        for d in devices(tx, &uid)? {
            if Some(&d.id) == session.did.as_ref() {
                continue;
            }
            if let Some(wanted) = &req.devices
                && !wanted.contains(&d.id)
            {
                continue;
            }
            let opk = match tx
                .list(&format!("id/opk/{}/", d.id), None, 1)?
                .into_iter()
                .next()
            {
                Some((path, key)) => {
                    tx.del(&path)?;
                    let id: u32 = path
                        .rsplit('/')
                        .next()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    Some(OneTimeKey {
                        id,
                        key: String::from_utf8_lossy(&key).into_owned(),
                    })
                }
                None => None,
            };
            out.push(dto::Bundle {
                device_id: d.id,
                ik_sign: d.ik_sign,
                ik_dh: d.ik_dh,
                cert: d.cert,
                spk: d.spk,
                opk,
            });
        }
        Ok(Json(dto::Bundles {
            user: public_user(&user),
            bundles: out,
        }))
    })
}

fn bind_oidc(tx: &Tx<'_>, uid: &str, binding: &str) -> ApiResult<()> {
    let reverse = format!("id/oidc-user/{uid}");
    if tx.get_json::<String>(binding)?.is_some_and(|id| id != uid)
        || tx
            .get_json::<String>(&reverse)?
            .is_some_and(|b| b != binding)
    {
        return Err(ApiError::Conflict("oidc_already_linked", json!({})));
    }
    tx.put_json(binding, &uid)?;
    tx.put_json(&reverse, &binding)?;
    Ok(())
}

pub async fn link_oidc(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    ApiJson(req): ApiJson<crate::oidc::Poll>,
) -> ApiResult<Json<Done>> {
    session.device()?;
    session.require_fresh()?;
    let grant = st.oidc.take(&req.grant, Some(&session))?;
    let hk = st.hmac_key()?;
    st.tx(|tx| {
        auth::require_current(tx, &session)?;
        bind_oidc(tx, &session.uid, &grant.binding)?;
        audit::record(
            tx,
            &hk,
            &session.uid,
            "oidc_linked",
            session.did.as_deref(),
            ip.0,
            json!({}),
        )
    })?;
    Ok(Json(DONE))
}

#[derive(Serialize, Deserialize)]
struct Reset {
    hash: String,
    expires: u64,
}

#[derive(Serialize, Deserialize)]
pub struct ResetReq {
    username: String,
}

pub fn is_admin(st: &AppState, user: &User) -> bool {
    user.admin
        || st
            .cfg
            .admin_keys
            .contains(&format!("{}:{}", user.id, user.account_pub))
}

pub async fn reprovision(
    State(st): State<AppState>,
    ip: ClientIp,
    session: Session,
    ApiJson(req): ApiJson<ResetReq>,
) -> ApiResult<Json<dto::Reprovisioned>> {
    session.device()?;
    session.require_fresh()?;
    let target = normalize_username(&req.username)?;
    let hk = st.hmac_key()?;
    let code = hex::encode(crate::util::random_bytes::<32>());
    let expires = now_ms() + 15 * 60_000;
    let devices = st.tx(|tx| {
        auth::require_current(tx, &session)?;
        let admin = load_user(tx, &session.uid)?.ok_or(ApiError::Unauthorized)?;
        if !is_admin(&st, &admin) {
            return Err(ApiError::Forbidden(
                "This operation requires a named server admin.",
            ));
        }
        let user = user_by_name(tx, &hk, &target)?.ok_or(ApiError::NotFound)?;
        if is_admin(&st, &user) {
            return Err(ApiError::Forbidden(
                "Recover a server admin through the deployment operator.",
            ));
        }
        let ids = drop_devices(tx, &user.id)?;
        auth::revoke_matching(tx, &user.id, None, None)?;
        tx.put_json(
            &format!("id/reset/{}", user.id),
            &Reset {
                hash: auth::token_hash(&code),
                expires,
            },
        )?;
        let detail = json!({ "actor": admin.id, "target": user.id, "devices_revoked": ids.len() });
        audit::system(
            tx,
            &hk,
            &session,
            "account_reprovision_requested",
            ip.0,
            detail.clone(),
        )?;
        audit::record(
            tx,
            &hk,
            &user.id,
            "account_reprovision_requested",
            None,
            ip.0,
            detail,
        )?;
        Ok(ids)
    })?;
    for did in devices {
        st.kick(&did);
    }
    Ok(Json(dto::Reprovisioned {
        enrollment_code: code,
        expires,
    }))
}
