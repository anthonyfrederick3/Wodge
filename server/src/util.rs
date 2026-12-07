//! Small helpers shared by every module: time, randomness, encoding, hashing.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

use crate::error::{ApiError, ApiResult};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("operating system RNG unavailable");
    b
}

/// 128-bit random identifier. Lowercase hex, so it is safe as a file name on
/// case-insensitive file systems and inside storage paths.
pub fn random_id() -> String {
    hex::encode(random_bytes::<16>())
}

pub fn b64(data: impl AsRef<[u8]>) -> String {
    B64.encode(data)
}

pub fn unb64(s: &str) -> ApiResult<Vec<u8>> {
    B64.decode(s)
        .map_err(|_| ApiError::bad("invalid base64url value"))
}

pub fn unb64_n<const N: usize>(s: &str) -> ApiResult<[u8; N]> {
    unb64(s)?
        .try_into()
        .map_err(|_| ApiError::bad("value has the wrong length"))
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

/// HMAC-SHA-256 over length-prefixed parts, so that ("ab", "c") and ("a", "bc")
/// never produce the same tag.
pub fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut mac =
        <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("hmac accepts any key length");
    for p in parts {
        mac.update(&(p.len() as u32).to_be_bytes());
        mac.update(p);
    }
    mac.finalize().into_bytes().into()
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

/// Identifiers supplied by clients (item ids, device ids, user ids) end up
/// inside storage paths, so the alphabet is restricted.
pub fn valid_id(s: &str) -> bool {
    (8..=64).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

pub fn check_id(s: &str) -> ApiResult<()> {
    if valid_id(s) {
        Ok(())
    } else {
        Err(ApiError::bad("invalid identifier"))
    }
}

/// Server-generated ids are exactly 32 lowercase hex characters. File ids are
/// used to build file-system paths, so this check is the path-traversal guard.
pub fn check_hex_id(s: &str) -> ApiResult<()> {
    if s.len() == 32 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(())
    } else {
        Err(ApiError::NotFound)
    }
}
