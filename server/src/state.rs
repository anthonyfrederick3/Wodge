//! Application state, and `Tx`: the only way request handlers touch storage.
//!
//! `Tx` is a transaction on the store seen through the barrier. Every read is
//! decrypted and authenticated, every write is encrypted, and a handler's
//! reads and writes commit together or not at all.

use axum::extract::ws::Message;
use dashmap::DashMap;
use parking_lot::{Mutex, RwLock};
use rusqlite::{Connection, TransactionBehavior};
use serde::{Serialize, de::DeserializeOwned};
use std::collections::HashSet;
use std::ops::Deref;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;
use tokio::sync::mpsc::UnboundedSender;
use zeroize::Zeroizing;

use crate::auth::RateLimiter;
use crate::barrier::{Barrier, Keyring};
use crate::config::Config;
use crate::dto::ServerMsg;
use crate::error::{ApiError, ApiResult};
use crate::physical::{
    BlobStore, Store, kv_count, kv_del, kv_del_prefix, kv_get, kv_keys, kv_list, kv_put, kv_tail,
};
use crate::util::{now_ms, random_bytes};

pub struct Tx<'a> {
    conn: &'a Connection,
    keyring: &'a Keyring,
}

impl Tx<'_> {
    pub fn get(&self, path: &str) -> ApiResult<Option<Vec<u8>>> {
        match kv_get(self.conn, path)? {
            Some(ct) => Ok(Some(self.keyring.decrypt(path, &ct)?)),
            None => Ok(None),
        }
    }

    pub fn put(&self, path: &str, value: &[u8]) -> ApiResult<()> {
        Ok(kv_put(self.conn, path, &self.keyring.encrypt(path, value))?)
    }

    pub fn get_json<T: DeserializeOwned>(&self, path: &str) -> ApiResult<Option<T>> {
        match self.get(path)? {
            Some(raw) => Ok(Some(serde_json::from_slice(&raw)?)),
            None => Ok(None),
        }
    }

    pub fn put_json<T: Serialize>(&self, path: &str, value: &T) -> ApiResult<()> {
        self.put(path, &serde_json::to_vec(value)?)
    }

    pub fn del(&self, path: &str) -> ApiResult<bool> {
        Ok(kv_del(self.conn, path)?)
    }

    /// Rows under `prefix`, in key order, after the exclusive cursor `after`.
    pub fn list(
        &self,
        prefix: &str,
        after: Option<&str>,
        limit: usize,
    ) -> ApiResult<Vec<(String, Vec<u8>)>> {
        kv_list(self.conn, prefix, after, limit)?
            .into_iter()
            .map(|(path, ct)| {
                let value = self.keyring.decrypt(&path, &ct)?;
                Ok((path, value))
            })
            .collect()
    }

    pub fn list_json<T: DeserializeOwned>(
        &self,
        prefix: &str,
        after: Option<&str>,
        limit: usize,
    ) -> ApiResult<Vec<(String, T)>> {
        self.list(prefix, after, limit)?
            .into_iter()
            .map(|(path, raw)| Ok((path, serde_json::from_slice(&raw)?)))
            .collect()
    }

    pub fn tail_json<T: DeserializeOwned>(
        &self,
        prefix: &str,
        before: Option<&str>,
        limit: usize,
    ) -> ApiResult<Vec<(String, T)>> {
        kv_tail(self.conn, prefix, before, limit)?
            .into_iter()
            .map(|(path, ct)| {
                let raw = self.keyring.decrypt(&path, &ct)?;
                Ok((path, serde_json::from_slice(&raw)?))
            })
            .collect()
    }

    pub fn last_key(&self, prefix: &str) -> ApiResult<Option<String>> {
        Ok(kv_tail(self.conn, prefix, None, 1)?.pop().map(|(k, _)| k))
    }

    pub fn keys(&self, prefix: &str) -> ApiResult<Vec<String>> {
        Ok(kv_keys(self.conn, prefix)?)
    }

    pub fn count(&self, prefix: &str) -> ApiResult<u64> {
        Ok(kv_count(self.conn, prefix)?)
    }

    pub fn del_prefix(&self, prefix: &str) -> ApiResult<usize> {
        Ok(kv_del_prefix(self.conn, prefix)?)
    }
}

/// One live WebSocket. A device has at most one; a newer one replaces it.
pub struct Conn {
    pub id: u64,
    pub uid: String,
    pub tx: UnboundedSender<Message>,
    pub watching: Mutex<HashSet<String>>,
}

pub struct Inner {
    pub cfg: Config,
    pub store: Store,
    pub barrier: Barrier,
    pub blobs: BlobStore,
    /// Token hash -> session. A cache in front of the store, cleared on seal.
    pub oidc: crate::oidc::Flows,
    /// Device id -> live connection.
    pub conns: DashMap<String, Conn>,
    pub limiter: RateLimiter,
    /// Sign-in challenge nonces that were already used, with their expiry.
    pub used_nonces: DashMap<[u8; 16], u64>,
    pub started: Instant,
    hmac_key: RwLock<Option<Zeroizing<[u8; 32]>>>,
    seq: AtomicU64,
    conn_seq: AtomicU64,
}

#[derive(Clone)]
pub struct AppState(Arc<Inner>);

impl Deref for AppState {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}

impl AppState {
    pub fn new(cfg: Config) -> anyhow::Result<Self> {
        let store = Store::open(&cfg.data_dir)?;
        let blobs = BlobStore::new(cfg.data_dir.join("blobs"))?;
        Ok(Self::assemble(cfg, store, blobs))
    }

    fn assemble(cfg: Config, store: Store, blobs: BlobStore) -> Self {
        AppState(Arc::new(Inner {
            cfg,
            store,
            barrier: Barrier::new(),
            blobs,
            oidc: crate::oidc::Flows::default(),
            conns: DashMap::new(),
            limiter: RateLimiter::default(),
            used_nonces: DashMap::new(),
            started: Instant::now(),
            hmac_key: RwLock::new(None),
            seq: AtomicU64::new(0),
            conn_seq: AtomicU64::new(1),
        }))
    }

    /// Run `f` in one storage transaction behind the barrier. Fails with
    /// `Sealed` when there is no keyring. The closure is synchronous, so the
    /// lock is never held across an await point.
    pub fn tx<T>(&self, f: impl FnOnce(&Tx<'_>) -> ApiResult<T>) -> ApiResult<T> {
        let keyring = self.barrier.keyring()?;
        let mut conn = self.store.lock();
        let txn = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&Tx {
            conn: &txn,
            keyring: &keyring,
        })?;
        txn.commit()?;
        Ok(out)
    }

    /// Server-side MAC key: sign-in challenges, the username index and audit
    /// pseudonyms. It lives behind the barrier and in memory only while
    /// unsealed.
    pub fn hmac_key(&self) -> ApiResult<[u8; 32]> {
        self.hmac_key
            .read()
            .as_ref()
            .map(|k| **k)
            .ok_or(ApiError::Sealed)
    }

    pub fn after_unseal(&self) -> ApiResult<()> {
        let key = self.tx(|tx| match tx.get("sys/hmac-key")? {
            Some(k) => {
                <[u8; 32]>::try_from(k).map_err(|_| ApiError::internal("stored MAC key is damaged"))
            }
            None => {
                let k = random_bytes::<32>();
                tx.put("sys/hmac-key", &k)?;
                Ok(k)
            }
        })?;
        *self.hmac_key.write() = Some(Zeroizing::new(key));
        Ok(())
    }

    /// Seal the barrier and forget everything derived from it.
    pub fn seal(&self) {
        self.barrier.seal();
        *self.hmac_key.write() = None;
        self.oidc.clear();
        self.used_nonces.clear();
        for conn in self.conns.iter() {
            let _ = conn.tx.send(Message::Close(None));
        }
        self.conns.clear();
    }

    /// Time-ordered id for queued messages: milliseconds, then a counter.
    pub fn next_id(&self) -> (String, u64) {
        let ts = now_ms();
        let n = self.seq.fetch_add(1, Ordering::Relaxed) % 1_000_000;
        (format!("{ts:013}{n:06}"), ts)
    }

    pub fn next_conn_id(&self) -> u64 {
        self.conn_seq.fetch_add(1, Ordering::Relaxed)
    }

    /// Push an event to one device if it is connected.
    pub fn push(&self, did: &str, event: &ServerMsg) {
        if let Some(conn) = self.conns.get(did) {
            let _ = conn.tx.send(Message::Text(event.text().into()));
        }
    }

    fn push_where(&self, wanted: impl Fn(&str, &Conn) -> bool, event: &ServerMsg) {
        let text = event.text();
        for conn in self.conns.iter() {
            if wanted(conn.key(), &conn) {
                let _ = conn.tx.send(Message::Text(text.clone().into()));
            }
        }
    }

    pub fn push_users(&self, uids: &[String], except: Option<&str>, event: &ServerMsg) {
        let uids: HashSet<&str> = uids.iter().map(String::as_str).collect();
        self.push_where(
            |did, c| uids.contains(c.uid.as_str()) && Some(did) != except,
            event,
        );
    }

    pub fn push_watchers(
        &self,
        doc: &str,
        uids: &[String],
        except: Option<&str>,
        event: &ServerMsg,
    ) {
        let uids: HashSet<&str> = uids.iter().map(String::as_str).collect();
        self.push_where(
            |did, c| {
                uids.contains(c.uid.as_str())
                    && Some(did) != except
                    && c.watching.lock().contains(doc)
            },
            event,
        );
    }

    /// Push an event to every connected device of a user, except one.
    pub fn push_user(&self, uid: &str, except: Option<&str>, event: &ServerMsg) {
        self.push_where(|did, c| c.uid == uid && Some(did) != except, event);
    }

    /// Close a device's socket, for example after it was revoked.
    pub fn kick(&self, did: &str) {
        if let Some((_, conn)) = self.conns.remove(did) {
            let _ = conn.tx.send(Message::Close(None));
        }
    }
}
