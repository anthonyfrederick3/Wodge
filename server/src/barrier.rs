//! The barrier: everything written to the store passes through here and is
//! encrypted first. The design follows OpenBao's:
//!
//! ```text
//!   key shares --(Shamir, k of n)--> unseal key
//!   unseal key --decrypts--> root key          (stored wrapped, outside the barrier)
//!   root key   --decrypts--> keyring           (stored wrapped, outside the barrier)
//!   keyring    --encrypts--> every record      (one key per "term"; rotation adds a term)
//! ```
//!
//! While sealed, the process holds no key at all and can only report its
//! status and accept unseal shares.
//!
//! Records are sealed with XChaCha20-Poly1305. Its 192-bit nonce makes random
//! nonces safe for any number of records, so there is no per-key message limit
//! to track. The record's storage path is the associated data: a ciphertext
//! copied to another path fails to decrypt.

use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, Payload},
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use zeroize::Zeroizing;

use crate::error::{ApiError, ApiResult};
use crate::physical::{Store, core_get, core_put};
use crate::shamir;
use crate::util::{b64, now_ms, random_bytes, unb64_n};

const FORMAT_V1: u8 = 1;
const HEADER_LEN: usize = 1 + 4;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;

type Key = Zeroizing<[u8; 32]>;

fn seal_raw(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Vec<u8> {
    let nonce = random_bytes::<NONCE_LEN>();
    let cipher = XChaCha20Poly1305::new_from_slice(key).expect("key is 32 bytes");
    let ct = cipher
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .expect("encryption of an in-memory buffer cannot fail");
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    out
}

fn open_raw(key: &[u8; 32], aad: &[u8], data: &[u8]) -> Option<Vec<u8>> {
    if data.len() < NONCE_LEN + TAG_LEN {
        return None;
    }
    let (nonce, ct) = data.split_at(NONCE_LEN);
    let nonce: [u8; NONCE_LEN] = nonce.try_into().ok()?;
    let cipher = XChaCha20Poly1305::new_from_slice(key).ok()?;
    cipher
        .decrypt(&XNonce::from(nonce), Payload { msg: ct, aad })
        .ok()
}

#[derive(Serialize, Deserialize)]
struct KeyringFile {
    active: u32,
    terms: Vec<TermFile>,
}

#[derive(Serialize, Deserialize)]
struct TermFile {
    term: u32,
    key: String,
    created: u64,
}

/// The set of record-encryption keys. New writes use the active term; every
/// older term is kept so existing records still decrypt.
pub struct Keyring {
    active: u32,
    keys: BTreeMap<u32, (Key, u64)>,
    root: Key,
    pub encryptions: AtomicU64,
}

impl Keyring {
    fn fresh(root: Key) -> Self {
        let mut keys = BTreeMap::new();
        keys.insert(1, (Zeroizing::new(random_bytes::<32>()), now_ms()));
        Keyring {
            active: 1,
            keys,
            root,
            encryptions: AtomicU64::new(0),
        }
    }

    fn rotated(&self) -> Self {
        let mut keys = self.keys.clone();
        let term = self.active + 1;
        keys.insert(term, (Zeroizing::new(random_bytes::<32>()), now_ms()));
        Keyring {
            active: term,
            keys,
            root: self.root.clone(),
            encryptions: AtomicU64::new(0),
        }
    }

    fn to_wrapped(&self) -> Vec<u8> {
        let file = KeyringFile {
            active: self.active,
            terms: self
                .keys
                .iter()
                .map(|(term, (key, created))| TermFile {
                    term: *term,
                    key: b64(&key[..]),
                    created: *created,
                })
                .collect(),
        };
        let json = Zeroizing::new(serde_json::to_vec(&file).expect("keyring serialises"));
        seal_raw(&self.root, b"airlock/keyring", &json)
    }

    fn from_wrapped(root: Key, data: &[u8]) -> ApiResult<Self> {
        let json = Zeroizing::new(
            open_raw(&root, b"airlock/keyring", data)
                .ok_or_else(|| ApiError::internal("keyring does not decrypt with the root key"))?,
        );
        let file: KeyringFile = serde_json::from_slice(&json)?;
        let mut keys = BTreeMap::new();
        for t in file.terms {
            keys.insert(t.term, (Zeroizing::new(unb64_n::<32>(&t.key)?), t.created));
        }
        if !keys.contains_key(&file.active) {
            return Err(ApiError::internal("keyring has no active term"));
        }
        Ok(Keyring {
            active: file.active,
            keys,
            root,
            encryptions: AtomicU64::new(0),
        })
    }

    pub fn active_term(&self) -> u32 {
        self.active
    }

    pub fn terms(&self) -> Vec<(u32, u64)> {
        self.keys.iter().map(|(t, (_, c))| (*t, *c)).collect()
    }

    /// `[version][term, big endian][nonce][ciphertext + tag]`
    pub fn encrypt(&self, path: &str, plaintext: &[u8]) -> Vec<u8> {
        let (key, _) = &self.keys[&self.active];
        let body = seal_raw(key, path.as_bytes(), plaintext);
        let mut out = Vec::with_capacity(HEADER_LEN + body.len());
        out.push(FORMAT_V1);
        out.extend_from_slice(&self.active.to_be_bytes());
        out.extend_from_slice(&body);
        self.encryptions.fetch_add(1, Ordering::Relaxed);
        out
    }

    pub fn decrypt(&self, path: &str, data: &[u8]) -> ApiResult<Vec<u8>> {
        let corrupt = || ApiError::internal(format!("record at {path} failed authentication"));
        if data.len() < HEADER_LEN || data[0] != FORMAT_V1 {
            return Err(corrupt());
        }
        let term = u32::from_be_bytes(data[1..5].try_into().expect("four bytes"));
        let (key, _) = self.keys.get(&term).ok_or_else(corrupt)?;
        open_raw(key, path.as_bytes(), &data[HEADER_LEN..]).ok_or_else(corrupt)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SealConfig {
    pub kind: String,
    pub shares: u8,
    pub threshold: u8,
    pub created: u64,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy)]
pub struct UnsealStatus {
    pub sealed: bool,
    pub progress: u8,
    pub threshold: u8,
}

pub struct Barrier {
    keyring: RwLock<Option<Arc<Keyring>>>,
    /// Shares received so far in the current unseal attempt.
    progress: Mutex<Vec<Vec<u8>>>,
}

impl Default for Barrier {
    fn default() -> Self {
        Self::new()
    }
}

impl Barrier {
    pub fn new() -> Self {
        Barrier {
            keyring: RwLock::new(None),
            progress: Mutex::new(Vec::new()),
        }
    }

    /// The keyring, or `Sealed`. Cloning the `Arc` means a request that is
    /// already running keeps working across a rotation or a seal.
    pub fn keyring(&self) -> ApiResult<Arc<Keyring>> {
        self.keyring.read().clone().ok_or(ApiError::Sealed)
    }

    pub fn is_sealed(&self) -> bool {
        self.keyring.read().is_none()
    }

    pub fn progress(&self) -> u8 {
        self.progress.lock().len() as u8
    }

    pub fn seal_config(store: &Store) -> ApiResult<Option<SealConfig>> {
        match store.core_get("seal-config")? {
            Some(raw) => Ok(Some(serde_json::from_slice(&raw)?)),
            None => Ok(None),
        }
    }

    /// One-time initialisation. Generates the unseal key, root key and first
    /// keyring term, stores the wrapped keys, and returns the key shares as
    /// hex. The shares are never stored: this is the only time they exist on
    /// the server. The barrier is left unsealed.
    pub fn init(&self, store: &Store, shares: u8, threshold: u8) -> ApiResult<Vec<String>> {
        if threshold == 0 || shares < threshold || shares > 16 {
            return Err(ApiError::bad(
                "choose 1 to 16 key shares and a threshold no larger than the share count",
            ));
        }
        let mut conn = store.lock();
        let tx = conn.transaction()?;
        if core_get(&tx, "seal-config")?.is_some() {
            return Err(ApiError::Conflict(
                "already_initialized",
                serde_json::json!({}),
            ));
        }
        let unseal_key: Key = Zeroizing::new(random_bytes::<32>());
        let root: Key = Zeroizing::new(random_bytes::<32>());
        let keyring = Keyring::fresh(root.clone());

        let config = SealConfig {
            kind: "shamir".into(),
            shares,
            threshold,
            created: now_ms(),
        };
        core_put(&tx, "seal-config", &serde_json::to_vec(&config)?)?;
        core_put(
            &tx,
            "root-key",
            &seal_raw(&unseal_key, b"airlock/root-key", &root[..]),
        )?;
        core_put(&tx, "keyring", &keyring.to_wrapped())?;
        let parts =
            shamir::split(&unseal_key[..], shares, threshold).map_err(ApiError::internal)?;
        tx.commit()?;

        *self.keyring.write() = Some(Arc::new(keyring));
        self.progress.lock().clear();
        Ok(parts.iter().map(hex::encode).collect())
    }

    /// Submit one key share. When the threshold is reached the shares are
    /// combined and tried; a wrong set clears the attempt.
    pub fn unseal(&self, store: &Store, share_hex: &str) -> ApiResult<UnsealStatus> {
        let config = Self::seal_config(store)?
            .ok_or_else(|| ApiError::bad("the server has not been initialised"))?;
        if !self.is_sealed() {
            return Ok(UnsealStatus {
                sealed: false,
                progress: 0,
                threshold: config.threshold,
            });
        }
        let share = hex::decode(share_hex.trim())
            .ok()
            .filter(|s| s.len() == 33)
            .ok_or_else(|| ApiError::bad("that is not a valid key share"))?;

        let mut progress = self.progress.lock();
        if !progress.contains(&share) {
            progress.push(share);
        }
        if (progress.len() as u8) < config.threshold {
            return Ok(UnsealStatus {
                sealed: true,
                progress: progress.len() as u8,
                threshold: config.threshold,
            });
        }

        let combined = shamir::combine(&progress);
        progress.clear();
        drop(progress);

        let wrong = || ApiError::bad("those key shares do not unseal this server");
        let unseal_key: Key = Zeroizing::new(
            combined
                .ok()
                .and_then(|k| <[u8; 32]>::try_from(k).ok())
                .ok_or_else(wrong)?,
        );
        let wrapped_root = store
            .core_get("root-key")?
            .ok_or_else(|| ApiError::internal("root key record is missing"))?;
        let root: Key = Zeroizing::new(
            open_raw(&unseal_key, b"airlock/root-key", &wrapped_root)
                .and_then(|r| <[u8; 32]>::try_from(r).ok())
                .ok_or_else(wrong)?,
        );
        let wrapped_keyring = store
            .core_get("keyring")?
            .ok_or_else(|| ApiError::internal("keyring record is missing"))?;
        let keyring = Keyring::from_wrapped(root, &wrapped_keyring)?;
        *self.keyring.write() = Some(Arc::new(keyring));
        Ok(UnsealStatus {
            sealed: false,
            progress: 0,
            threshold: config.threshold,
        })
    }

    pub fn reset_unseal(&self) {
        self.progress.lock().clear();
    }

    /// Drop every key. Keys are zeroised when the last request holding the
    /// keyring finishes.
    pub fn seal(&self) {
        *self.keyring.write() = None;
        self.progress.lock().clear();
    }

    /// Add a keyring term. New writes use it at once; nothing is re-encrypted.
    pub fn rotate(&self, store: &Store) -> ApiResult<u32> {
        let mut slot = self.keyring.write();
        let current = slot.as_ref().ok_or(ApiError::Sealed)?;
        let next = current.rotated();
        core_put(&store.lock(), "keyring", &next.to_wrapped())?;
        let term = next.active;
        *slot = Some(Arc::new(next));
        Ok(term)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_round_trip_and_are_bound_to_their_path() {
        let store = Store::open_in_memory().unwrap();
        let barrier = Barrier::new();
        barrier.init(&store, 3, 2).unwrap();
        let kr = barrier.keyring().unwrap();
        let ct = kr.encrypt("kv/alice/item", b"hello");
        assert_ne!(&ct[HEADER_LEN + NONCE_LEN..], b"hello");
        assert_eq!(kr.decrypt("kv/alice/item", &ct).unwrap(), b"hello");
        // Same bytes under another path must not open.
        assert!(kr.decrypt("kv/mallory/item", &ct).is_err());
        // A flipped bit must not open.
        let mut bad = ct.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(kr.decrypt("kv/alice/item", &bad).is_err());
    }

    #[test]
    fn seal_unseal_needs_the_threshold_and_the_right_shares() {
        let store = Store::open_in_memory().unwrap();
        let barrier = Barrier::new();
        let shares = barrier.init(&store, 5, 3).unwrap();
        let ct = barrier.keyring().unwrap().encrypt("p", b"secret");

        barrier.seal();
        assert!(barrier.is_sealed());
        assert!(matches!(barrier.keyring(), Err(ApiError::Sealed)));

        // Two shares are not enough.
        assert!(barrier.unseal(&store, &shares[0]).unwrap().sealed);
        let st = barrier.unseal(&store, &shares[1]).unwrap();
        assert!(st.sealed);
        assert_eq!(st.progress, 2);
        // The same share twice does not count twice.
        assert_eq!(barrier.unseal(&store, &shares[1]).unwrap().progress, 2);
        // The third one opens it.
        assert!(!barrier.unseal(&store, &shares[4]).unwrap().sealed);
        assert_eq!(
            barrier.keyring().unwrap().decrypt("p", &ct).unwrap(),
            b"secret"
        );

        // A forged share is rejected and clears the attempt.
        barrier.seal();
        let mut forged = hex::decode(&shares[2]).unwrap();
        forged[0] ^= 0xff;
        barrier.unseal(&store, &shares[0]).unwrap();
        barrier.unseal(&store, &shares[1]).unwrap();
        assert!(barrier.unseal(&store, &hex::encode(forged)).is_err());
        assert!(barrier.is_sealed());
        assert_eq!(barrier.progress(), 0);
    }

    #[test]
    fn init_happens_once() {
        let store = Store::open_in_memory().unwrap();
        let barrier = Barrier::new();
        barrier.init(&store, 1, 1).unwrap();
        assert!(matches!(
            barrier.init(&store, 1, 1),
            Err(ApiError::Conflict("already_initialized", _))
        ));
    }

    #[test]
    fn rotation_keeps_old_records_readable_and_survives_a_reseal() {
        let store = Store::open_in_memory().unwrap();
        let barrier = Barrier::new();
        let shares = barrier.init(&store, 1, 1).unwrap();
        let old = barrier.keyring().unwrap().encrypt("p", b"before");
        assert_eq!(barrier.rotate(&store).unwrap(), 2);
        let kr = barrier.keyring().unwrap();
        let new = kr.encrypt("p", b"after");
        assert_eq!(&old[1..5], &1u32.to_be_bytes());
        assert_eq!(&new[1..5], &2u32.to_be_bytes());
        assert_eq!(kr.decrypt("p", &old).unwrap(), b"before");

        barrier.seal();
        barrier.unseal(&store, &shares[0]).unwrap();
        let kr = barrier.keyring().unwrap();
        assert_eq!(kr.active_term(), 2);
        assert_eq!(kr.decrypt("p", &old).unwrap(), b"before");
        assert_eq!(kr.decrypt("p", &new).unwrap(), b"after");
    }
}
