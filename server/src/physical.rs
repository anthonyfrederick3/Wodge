//! Physical storage. Nothing in this file knows about encryption.
//!
//! * `Store` is an ordered key/value table (SQLite in WAL mode). Paths are
//!   plain text, values are opaque bytes. The barrier encrypts every value
//!   before it gets here, so this layer is treated as untrusted.
//! * `BlobStore` keeps file chunks on disk. Chunks are already encrypted by the
//!   client, so they are written as received.
//!
//! In the cloud design the same two interfaces are backed by PostgreSQL and an
//! S3-compatible bucket; see the architecture document.

use parking_lot::{Mutex, MutexGuard};
use rusqlite::{Connection, OptionalExtension, params};
use std::path::{Path, PathBuf};

pub struct Store {
    conn: Mutex<Connection>,
}

const SCHEMA: &str = "
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -65536;
    PRAGMA mmap_size = 268435456;
    PRAGMA wal_autocheckpoint = 4000;
    CREATE TABLE IF NOT EXISTS core (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS kv (path TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
";

impl Store {
    pub fn open(dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(dir)?;
        Self::with_connection(Connection::open(dir.join("astronote.db"))?)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> anyhow::Result<Self> {
        Self::with_connection(Connection::open_in_memory()?)
    }

    fn with_connection(conn: Connection) -> anyhow::Result<Self> {
        conn.execute_batch(SCHEMA)?;
        conn.set_prepared_statement_cache_capacity(64);
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock()
    }

    /// `core` holds the few records that live outside the barrier: the seal
    /// configuration, the wrapped root key and the wrapped keyring.
    pub fn core_get(&self, key: &str) -> rusqlite::Result<Option<Vec<u8>>> {
        core_get(&self.conn.lock(), key)
    }
}

pub fn core_get(c: &Connection, key: &str) -> rusqlite::Result<Option<Vec<u8>>> {
    c.prepare_cached("SELECT value FROM core WHERE key = ?1")?
        .query_row([key], |r| r.get(0))
        .optional()
}

pub fn core_put(c: &Connection, key: &str, value: &[u8]) -> rusqlite::Result<()> {
    c.prepare_cached(
        "INSERT INTO core(key, value) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )?
    .execute(params![key, value])?;
    Ok(())
}

pub fn kv_get(c: &Connection, path: &str) -> rusqlite::Result<Option<Vec<u8>>> {
    c.prepare_cached("SELECT value FROM kv WHERE path = ?1")?
        .query_row([path], |r| r.get(0))
        .optional()
}

pub fn kv_put(c: &Connection, path: &str, value: &[u8]) -> rusqlite::Result<()> {
    c.prepare_cached(
        "INSERT INTO kv(path, value) VALUES(?1, ?2)
         ON CONFLICT(path) DO UPDATE SET value = excluded.value",
    )?
    .execute(params![path, value])?;
    Ok(())
}

pub fn kv_del(c: &Connection, path: &str) -> rusqlite::Result<bool> {
    Ok(c.prepare_cached("DELETE FROM kv WHERE path = ?1")?
        .execute([path])?
        > 0)
}

/// First key after every key that starts with `prefix`. Paths are ASCII, so
/// bumping the last byte is enough.
fn prefix_end(prefix: &str) -> String {
    let mut bytes = prefix.as_bytes().to_vec();
    if let Some(last) = bytes.last_mut() {
        *last += 1;
    }
    String::from_utf8(bytes).expect("storage paths are ASCII")
}

/// Rows under `prefix` in key order. `after` is an exclusive cursor.
pub fn kv_list(
    c: &Connection,
    prefix: &str,
    after: Option<&str>,
    limit: usize,
) -> rusqlite::Result<Vec<(String, Vec<u8>)>> {
    let end = prefix_end(prefix);
    let mut out = Vec::new();
    match after {
        Some(cursor) => {
            let mut st = c.prepare_cached(
                "SELECT path, value FROM kv WHERE path > ?1 AND path < ?2 ORDER BY path LIMIT ?3",
            )?;
            let rows = st.query_map(params![cursor, end, limit as i64], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
            for row in rows {
                out.push(row?);
            }
        }
        None => {
            let mut st = c.prepare_cached(
                "SELECT path, value FROM kv WHERE path >= ?1 AND path < ?2 ORDER BY path LIMIT ?3",
            )?;
            let rows = st.query_map(params![prefix, end, limit as i64], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
            for row in rows {
                out.push(row?);
            }
        }
    }
    Ok(out)
}

pub fn kv_tail(
    c: &Connection,
    prefix: &str,
    before: Option<&str>,
    limit: usize,
) -> rusqlite::Result<Vec<(String, Vec<u8>)>> {
    let end = before.map_or_else(|| prefix_end(prefix), str::to_owned);
    let mut st = c.prepare_cached(
        "SELECT path, value FROM kv WHERE path >= ?1 AND path < ?2 ORDER BY path DESC LIMIT ?3",
    )?;
    let rows = st.query_map(params![prefix, end, limit as i64], |r| {
        Ok((r.get(0)?, r.get(1)?))
    })?;
    let mut out: Vec<(String, Vec<u8>)> = rows.collect::<rusqlite::Result<_>>()?;
    out.reverse();
    Ok(out)
}

pub fn kv_keys(c: &Connection, prefix: &str) -> rusqlite::Result<Vec<String>> {
    let mut st =
        c.prepare_cached("SELECT path FROM kv WHERE path >= ?1 AND path < ?2 ORDER BY path")?;
    let rows = st.query_map(params![prefix, prefix_end(prefix)], |r| r.get(0))?;
    rows.collect()
}

pub fn kv_count(c: &Connection, prefix: &str) -> rusqlite::Result<u64> {
    c.prepare_cached("SELECT COUNT(*) FROM kv WHERE path >= ?1 AND path < ?2")?
        .query_row(params![prefix, prefix_end(prefix)], |r| r.get::<_, i64>(0))
        .map(|n| n as u64)
}

pub fn kv_del_prefix(c: &Connection, prefix: &str) -> rusqlite::Result<usize> {
    c.prepare_cached("DELETE FROM kv WHERE path >= ?1 AND path < ?2")?
        .execute(params![prefix, prefix_end(prefix)])
}

/// Chunk files on disk: `<root>/<first two id chars>/<file id>/<chunk number>`.
pub struct BlobStore {
    root: PathBuf,
}

impl BlobStore {
    pub fn new(root: PathBuf) -> std::io::Result<Self> {
        std::fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    /// `id` must already have passed `check_hex_id`.
    pub fn dir(&self, id: &str) -> PathBuf {
        self.root.join(&id[..2]).join(id)
    }

    pub fn chunk_path(&self, id: &str, n: u32) -> PathBuf {
        self.dir(id).join(format!("{n:06}"))
    }

    pub async fn create(&self, id: &str) -> std::io::Result<()> {
        tokio::fs::create_dir_all(self.dir(id)).await
    }

    /// (chunk number, stored size) for every finished chunk, in order.
    pub async fn present(&self, id: &str) -> std::io::Result<Vec<(u32, u64)>> {
        let mut out = Vec::new();
        let mut entries = match tokio::fs::read_dir(self.dir(id)).await {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
            Err(e) => return Err(e),
        };
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            // Unfinished uploads are written as "<n>.<random>.part" and renamed when complete.
            if name.len() == 6
                && let Ok(n) = name.parse::<u32>()
            {
                out.push((n, entry.metadata().await?.len()));
            }
        }
        out.sort_unstable();
        Ok(out)
    }

    pub async fn remove(&self, id: &str) -> std::io::Result<()> {
        match tokio::fs::remove_dir_all(self.dir(id)).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_scans_are_ordered_and_bounded() {
        let store = Store::open_in_memory().unwrap();
        let c = store.lock();
        for p in ["a/1", "a/2", "a/3", "b/1", "a0"] {
            kv_put(&c, p, p.as_bytes()).unwrap();
        }
        let keys = kv_keys(&c, "a/").unwrap();
        assert_eq!(keys, vec!["a/1", "a/2", "a/3"]);
        let page = kv_list(&c, "a/", Some("a/1"), 10).unwrap();
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].0, "a/2");
        assert_eq!(kv_count(&c, "a/").unwrap(), 3);
        assert_eq!(kv_del_prefix(&c, "a/").unwrap(), 3);
        assert_eq!(kv_keys(&c, "a").unwrap(), vec!["a0"]);
    }
}
