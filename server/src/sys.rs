//! Operator endpoints: health, initialise, unseal, seal, rotate.
//!
//! Health, init and unseal work while sealed and need no token, as in OpenBao.
//! Everything else needs the operator token handed out at initialisation.

use axum::{Json, extract::State};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;

use crate::audit;
use crate::auth::{self, ClientIp, OPERATOR_UID, Operator};
use crate::barrier::Barrier;
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::state::AppState;
use crate::util::now_ms;

/// Operator tokens do not expire on their own (ten years); seal and
/// re-initialise to replace one.
pub const OPERATOR_TTL_MS: u64 = 10 * 365 * 24 * 3_600_000;

pub async fn health(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let config = Barrier::seal_config(&st.store)?;
    let sealed = st.barrier.is_sealed();
    let term = st.barrier.keyring().ok().map(|k| k.active_term());
    Ok(Json(json!({
        "initialized": config.is_some(),
        "sealed": sealed,
        "version": env!("CARGO_PKG_VERSION"),
        "time": now_ms(),
        "dev": st.cfg.dev,
        "seal": config.map(|c| json!({
            "type": c.kind,
            "shares": c.shares,
            "threshold": c.threshold,
            "progress": st.barrier.progress(),
        })),
        "term": term,
    })))
}

#[derive(Deserialize)]
pub struct InitReq {
    #[serde(default)]
    shares: Option<u8>,
    #[serde(default)]
    threshold: Option<u8>,
}

/// Create the key hierarchy. Returns the key shares and the operator token
/// once; neither is stored in a readable form. The first caller wins, so run
/// this before exposing the server.
pub fn initialize(st: &AppState, shares: u8, threshold: u8, dev: bool) -> ApiResult<Value> {
    let parts = st.barrier.init(&st.store, shares, threshold)?;
    st.after_unseal()?;
    let hk = st.hmac_key()?;
    let token = st.tx(|tx| {
        let (token, _) = auth::issue(tx, OPERATOR_UID, None, true, "init", OPERATOR_TTL_MS)?;
        audit::record(
            tx,
            &hk,
            audit::SYSTEM,
            "initialized",
            None,
            None,
            json!({ "shares": shares, "threshold": threshold, "dev": dev }),
        )?;
        Ok(token)
    })?;
    Ok(json!({
        "shares": parts,
        "threshold": threshold,
        "operator_token": token,
    }))
}

pub async fn init(
    State(st): State<AppState>,
    ApiJson(req): ApiJson<InitReq>,
) -> ApiResult<Json<Value>> {
    initialize(
        &st,
        req.shares.unwrap_or(5),
        req.threshold.unwrap_or(3),
        false,
    )
    .map(Json)
}

#[derive(Deserialize)]
pub struct UnsealReq {
    #[serde(default)]
    share: Option<String>,
    #[serde(default)]
    reset: bool,
}

pub fn submit_share(st: &AppState, share: &str, ip: ClientIp) -> ApiResult<Value> {
    let was_sealed = st.barrier.is_sealed();
    let status = st.barrier.unseal(&st.store, share)?;
    if was_sealed && !status.sealed {
        st.after_unseal()?;
        let hk = st.hmac_key()?;
        st.tx(|tx| audit::record(tx, &hk, audit::SYSTEM, "unsealed", None, ip.0, json!({})))?;
        tracing::info!("barrier unsealed");
    }
    Ok(json!(status))
}

pub async fn unseal(
    State(st): State<AppState>,
    ip: ClientIp,
    ApiJson(req): ApiJson<UnsealReq>,
) -> ApiResult<Json<Value>> {
    if !st.limiter.hit(&format!("unseal:{}", ip.key()), 30, 60_000) {
        return Err(ApiError::RateLimited);
    }
    if req.reset {
        st.barrier.reset_unseal();
    }
    match req.share {
        Some(share) => submit_share(&st, &share, ip).map(Json),
        None => {
            let config = Barrier::seal_config(&st.store)?
                .ok_or_else(|| ApiError::bad("the server has not been initialised"))?;
            Ok(Json(json!({
                "sealed": st.barrier.is_sealed(),
                "progress": st.barrier.progress(),
                "threshold": config.threshold,
            })))
        }
    }
}

pub async fn seal(
    State(st): State<AppState>,
    ip: ClientIp,
    _op: Operator,
) -> ApiResult<Json<Value>> {
    let hk = st.hmac_key()?;
    st.tx(|tx| audit::record(tx, &hk, audit::SYSTEM, "sealed", None, ip.0, json!({})))?;
    st.seal();
    tracing::warn!("barrier sealed by operator");
    Ok(Json(json!({ "sealed": true })))
}

pub async fn rotate(
    State(st): State<AppState>,
    ip: ClientIp,
    _op: Operator,
) -> ApiResult<Json<Value>> {
    let term = st.barrier.rotate(&st.store)?;
    let hk = st.hmac_key()?;
    st.tx(|tx| {
        audit::record(
            tx,
            &hk,
            audit::SYSTEM,
            "keyring_rotated",
            None,
            ip.0,
            json!({ "term": term }),
        )
    })?;
    Ok(Json(json!({ "term": term })))
}

pub async fn status(State(st): State<AppState>, _op: Operator) -> ApiResult<Json<Value>> {
    let keyring = st.barrier.keyring()?;
    let counts = st.tx(|tx| {
        Ok(json!({
            "users": tx.count("id/user/")?,
            "devices": tx.count("id/device/")?,
            "vault_items": tx.count("kv/")?,
            "files": tx.count("fileidx/")?,
            "queued_messages": tx.count("mq/")?,
            "tokens": tx.count("auth/token/")?,
        }))
    })?;
    let db_bytes = std::fs::metadata(st.cfg.data_dir.join("astronote.db"))
        .map(|m| m.len())
        .unwrap_or(0);
    Ok(Json(json!({
        "term": keyring.active_term(),
        "terms": keyring.terms().into_iter().map(|(t, c)| json!({ "term": t, "created": c })).collect::<Vec<_>>(),
        "encryptions_since_unseal": keyring.encryptions.load(Ordering::Relaxed),
        "uptime_s": st.started.elapsed().as_secs(),
        "connections": st.conns.len(),
        "db_bytes": db_bytes,
        "counts": counts,
    })))
}
