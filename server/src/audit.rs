//! Audit log: an append-only, hash-chained list of security events.
//!
//! Each account has its own chain, and the server has one for operator actions.
//! An entry stores the hash of the entry before it, so removing or editing an
//! entry breaks every hash after it. The client recomputes the chain when it
//! shows the list.
//!
//! Network addresses are never stored. Like OpenBao's audit devices, the log
//! keeps a keyed hash instead: enough to tell "same network as last time" from
//! "somewhere new" without retaining the address.

use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::net::IpAddr;

use crate::auth::{Operator, Session};
use crate::dto::AuditLog;
use crate::error::ApiResult;
use crate::state::{AppState, Tx};
use crate::util::{hmac_sha256, now_ms, sha256};

pub const SYSTEM: &str = "_sys";
// Labels such as this one ("airlock-...", "airlock/...") keep the project's first
// name. They are bound into stored ciphertext, signatures and the audit chain,
// so renaming them would make existing data unreadable.
const GENESIS: &str = "airlock-audit-v1";

#[derive(Serialize, Deserialize)]
pub struct Entry {
    n: u64,
    prev: String,
    hash: String,
    /// The event as a JSON string, kept verbatim so the hash can be recomputed.
    body: String,
}

pub fn record(
    tx: &Tx<'_>,
    hk: &[u8; 32],
    chain: &str,
    kind: &str,
    device: Option<&str>,
    ip: Option<IpAddr>,
    detail: Value,
) -> ApiResult<()> {
    let net = ip.map(|ip| hex::encode(&hmac_sha256(hk, &[b"net", ip.to_string().as_bytes()])[..4]));
    let body = json!({
        "ts": now_ms(),
        "kind": kind,
        "device": device,
        "net": net,
        "detail": detail,
    })
    .to_string();

    let head_path = format!("audit/h/{chain}");
    let (prev, n): (String, u64) = tx
        .get_json(&head_path)?
        .unwrap_or_else(|| (GENESIS.to_string(), 0));
    let hash = hex::encode(sha256(format!("{prev}\n{body}").as_bytes()));
    tx.put_json(
        &format!("audit/e/{chain}/{n:012}"),
        &Entry {
            n,
            prev,
            hash: hash.clone(),
            body,
        },
    )?;
    tx.put_json(&head_path, &(hash, n + 1))
}

pub fn system(
    tx: &Tx<'_>,
    hk: &[u8; 32],
    session: &Session,
    kind: &str,
    ip: Option<IpAddr>,
    mut detail: Value,
) -> ApiResult<()> {
    let did = session.did.as_deref();
    record(tx, hk, &session.uid, kind, did, ip, detail.clone())?;
    detail["actor"] = json!(session.uid);
    record(tx, hk, SYSTEM, kind, did, ip, detail)
}

pub fn tail(tx: &Tx<'_>, chain: &str, max: u64) -> ApiResult<AuditLog> {
    let head: Option<(String, u64)> = tx.get_json(&format!("audit/h/{chain}"))?;
    let (head_hash, count) = head.unwrap_or_else(|| (GENESIS.to_string(), 0));
    let prefix = format!("audit/e/{chain}/");
    // Entries are numbered, so the last `max` start just after this cursor.
    let cursor = (count > max).then(|| format!("{prefix}{:012}", count - max - 1));
    let entries: Vec<Entry> = tx
        .list_json::<Entry>(&prefix, cursor.as_deref(), max as usize)?
        .into_iter()
        .map(|(_, e)| e)
        .collect();
    Ok(AuditLog {
        genesis: GENESIS.into(),
        head: head_hash,
        count,
        entries,
    })
}

pub async fn list_own(State(st): State<AppState>, session: Session) -> ApiResult<Json<AuditLog>> {
    st.tx(|tx| tail(tx, &session.uid, 200)).map(Json)
}

pub async fn list_system(State(st): State<AppState>, _op: Operator) -> ApiResult<Json<AuditLog>> {
    st.tx(|tx| tail(tx, SYSTEM, 200)).map(Json)
}
