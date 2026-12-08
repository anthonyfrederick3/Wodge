//! Tokens, sign-in challenges and rate limits.
//!
//! Sign-in never sends a password or anything that can be replayed. The client
//! derives an Ed25519 key from the passphrase and signs a one-time challenge;
//! the server only ever holds the matching public key.

use axum::{
    extract::{ConnectInfo, FromRequestParts},
    http::{header::AUTHORIZATION, request::Parts},
};
use dashmap::DashMap;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};

use crate::error::{ApiError, ApiResult};
use crate::state::{AppState, Tx};
use crate::util::{b64, ct_eq, hmac_sha256, now_ms, random_bytes, sha256, unb64};

pub const OPERATOR_UID: &str = "_operator";
const CHALLENGE_TTL_MS: u64 = 120_000;
/// Sensitive account changes need a token issued this recently.
pub const FRESH_MS: u64 = 5 * 60_000;
const WEB_SESSION_POLICY: u8 = 1;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Session {
    pub uid: String,
    /// `None` until this browser has registered its device keys.
    pub did: Option<String>,
    pub operator: bool,
    pub issued: u64,
    pub expires: u64,
    pub method: String,
    #[serde(default)]
    pub web_policy: u8,
    #[serde(skip)]
    pub hash: String,
}

impl Session {
    fn is_current(&self, now: u64) -> bool {
        self.expires > now && (self.operator || self.web_policy == WEB_SESSION_POLICY)
    }

    pub fn device(&self) -> ApiResult<&str> {
        self.did
            .as_deref()
            .ok_or(ApiError::Forbidden("Register this device first."))
    }

    pub fn require_fresh(&self) -> ApiResult<()> {
        if now_ms().saturating_sub(self.issued) <= FRESH_MS {
            Ok(())
        } else {
            Err(ApiError::Forbidden("Sign in again to make this change."))
        }
    }
}

/// Tokens are stored by hash, so a copy of the store does not
/// contain anything that can be presented as a token.
pub fn token_hash(token: &str) -> String {
    hex::encode(sha256(token.as_bytes()))
}

fn index_path(uid: &str, did: Option<&str>, hash: &str) -> String {
    format!("auth/idx/{uid}/{}/{hash}", did.unwrap_or("-"))
}

pub fn issue(
    tx: &Tx<'_>,
    uid: &str,
    did: Option<&str>,
    operator: bool,
    method: &str,
    ttl_ms: u64,
) -> ApiResult<(String, Session)> {
    let token = format!("alk.{}", b64(random_bytes::<32>()));
    let hash = token_hash(&token);
    let now = now_ms();
    let session = Session {
        uid: uid.into(),
        did: did.map(Into::into),
        operator,
        issued: now,
        expires: now.saturating_add(ttl_ms),
        method: method.into(),
        web_policy: WEB_SESSION_POLICY,
        hash: hash.clone(),
    };
    tx.put_json(&format!("auth/token/{hash}"), &session)?;
    tx.put(&index_path(uid, did, &hash), b"")?;
    Ok((token, session))
}

pub fn revoke(tx: &Tx<'_>, session: &Session) -> ApiResult<()> {
    tx.del(&format!("auth/token/{}", session.hash))?;
    tx.del(&index_path(
        &session.uid,
        session.did.as_deref(),
        &session.hash,
    ))?;
    Ok(())
}

/// Recheck a credential inside transactions that can give it new authority.
pub fn require_current(tx: &Tx<'_>, session: &Session) -> ApiResult<()> {
    match tx.get_json::<Session>(&format!("auth/token/{}", session.hash))? {
        Some(current) if current.is_current(now_ms()) => Ok(()),
        _ => Err(ApiError::Unauthorized),
    }
}

/// Revoke every token of a user, or of one of their devices, except `keep`.
/// Returns the hashes of revoked sessions.
pub fn revoke_matching(
    tx: &Tx<'_>,
    uid: &str,
    did: Option<&str>,
    keep: Option<&str>,
) -> ApiResult<Vec<String>> {
    let prefix = match did {
        Some(d) => format!("auth/idx/{uid}/{d}/"),
        None => format!("auth/idx/{uid}/"),
    };
    let mut gone = Vec::new();
    for key in tx.keys(&prefix)? {
        let hash = key.rsplit('/').next().unwrap_or_default().to_string();
        if Some(hash.as_str()) == keep {
            continue;
        }
        tx.del(&format!("auth/token/{hash}"))?;
        tx.del(&key)?;
        gone.push(hash);
    }
    Ok(gone)
}

impl AppState {
    pub fn session_for(&self, token: &str) -> ApiResult<Session> {
        if self.barrier.is_sealed() {
            return Err(ApiError::Sealed);
        }
        let hash = token_hash(token);
        let now = now_ms();
        let stored: Option<Session> = self.tx(|tx| tx.get_json(&format!("auth/token/{hash}")))?;
        match stored {
            Some(mut session) if session.is_current(now) => {
                session.hash = hash;
                Ok(session)
            }
            _ => Err(ApiError::Unauthorized),
        }
    }
}

fn bearer(parts: &Parts) -> ApiResult<&str> {
    parts
        .headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(ApiError::Unauthorized)
}

/// A signed-in user.
impl FromRequestParts<AppState> for Session {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        let session = state.session_for(bearer(parts)?)?;
        if session.operator {
            return Err(ApiError::Forbidden(
                "Operator tokens cannot be used for user data.",
            ));
        }
        Ok(session)
    }
}

/// A signed-in user, or nobody. Used where a capability alone can be enough.
pub struct MaybeSession(pub Option<Session>);

impl FromRequestParts<AppState> for MaybeSession {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        if !parts.headers.contains_key(AUTHORIZATION) {
            if state.barrier.is_sealed() {
                return Err(ApiError::Sealed);
            }
            return Ok(MaybeSession(None));
        }
        Session::from_request_parts(parts, state)
            .await
            .map(|s| MaybeSession(Some(s)))
    }
}

/// The operator token created at initialisation.
pub struct Operator;

impl FromRequestParts<AppState> for Operator {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        let session = state.session_for(bearer(parts)?)?;
        if !session.operator {
            return Err(ApiError::Forbidden("This needs the operator token."));
        }
        Ok(Operator)
    }
}

/// The peer address, when the server was started with connection info.
pub struct ClientIp(pub Option<IpAddr>);

impl<S: Send + Sync> FromRequestParts<S> for ClientIp {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(ClientIp(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|c| c.0.ip()),
        ))
    }
}

impl ClientIp {
    pub fn key(&self) -> String {
        self.0
            .map(|ip| ip.to_string())
            .unwrap_or_else(|| "-".into())
    }
}

/// A stateless sign-in challenge: `time || nonce || HMAC(server key, ...)`.
/// Any instance holding the MAC key can verify it, so no shared session store
/// is needed between the two sign-in calls.
pub fn make_challenge(hk: &[u8; 32], username: &str, method: &str) -> String {
    let mut body = [0u8; 24];
    body[..8].copy_from_slice(&now_ms().to_be_bytes());
    body[8..].copy_from_slice(&random_bytes::<16>());
    let mac = hmac_sha256(
        hk,
        &[b"challenge", username.as_bytes(), method.as_bytes(), &body],
    );
    let mut out = body.to_vec();
    out.extend_from_slice(&mac);
    b64(out)
}

pub fn check_challenge(
    st: &AppState,
    hk: &[u8; 32],
    username: &str,
    method: &str,
    challenge: &str,
) -> ApiResult<()> {
    let raw = unb64(challenge).map_err(|_| ApiError::Unauthorized)?;
    if raw.len() != 56 {
        return Err(ApiError::Unauthorized);
    }
    let (body, mac) = raw.split_at(24);
    let expected = hmac_sha256(
        hk,
        &[b"challenge", username.as_bytes(), method.as_bytes(), body],
    );
    if !ct_eq(mac, &expected) {
        return Err(ApiError::Unauthorized);
    }
    let issued = u64::from_be_bytes(body[..8].try_into().expect("eight bytes"));
    let now = now_ms();
    if now.saturating_sub(issued) > CHALLENGE_TTL_MS {
        return Err(ApiError::Unauthorized);
    }
    // Each challenge works once. In a multi-instance deployment this set
    // moves to the shared cache (see the architecture document).
    let nonce: [u8; 16] = body[8..].try_into().expect("sixteen bytes");
    if st.used_nonces.len() > 10_000 {
        st.used_nonces.retain(|_, expiry| *expiry > now);
    }
    if st
        .used_nonces
        .insert(nonce, issued + CHALLENGE_TTL_MS)
        .is_some()
    {
        return Err(ApiError::Unauthorized);
    }
    Ok(())
}

pub fn verify_sig(public_key: &[u8; 32], message: &[u8], signature: &[u8; 64]) -> bool {
    VerifyingKey::from_bytes(public_key)
        .map(|key| {
            key.verify_strict(message, &Signature::from_bytes(signature))
                .is_ok()
        })
        .unwrap_or(false)
}

/// Fixed-window counters, kept in memory.
#[derive(Default)]
pub struct RateLimiter {
    windows: DashMap<String, (u64, u32)>,
    /// Development mode multiplies every limit, so test runs are not throttled.
    scale: std::sync::atomic::AtomicU32,
}

impl RateLimiter {
    pub fn set_scale(&self, scale: u32) {
        self.scale
            .store(scale, std::sync::atomic::Ordering::Relaxed);
    }

    /// Count one event. Returns false once `max` events happened in the window.
    pub fn hit(&self, key: &str, max: u32, window_ms: u64) -> bool {
        let scale = self.scale.load(std::sync::atomic::Ordering::Relaxed).max(1);
        let max = max.saturating_mul(scale);
        let now = now_ms();
        if self.windows.len() > 50_000 {
            self.windows
                .retain(|_, (start, _)| now.saturating_sub(*start) < 600_000);
        }
        let mut entry = self.windows.entry(key.to_string()).or_insert((now, 0));
        if now.saturating_sub(entry.0) >= window_ms {
            *entry = (now, 0);
        }
        entry.1 += 1;
        entry.1 <= max
    }
}

impl AppState {
    /// Is the session behind this token hash still valid? Used by long-lived
    /// connections to notice that they were signed out or revoked.
    pub fn session_for_hash(&self, hash: &str) -> Option<Session> {
        let now = now_ms();
        self.tx(|tx| tx.get_json::<Session>(&format!("auth/token/{hash}")))
            .ok()
            .flatten()
            .filter(|s| s.is_current(now))
            .map(|mut session| {
                session.hash = hash.to_owned();
                session
            })
    }
}
