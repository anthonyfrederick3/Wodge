//! Configuration comes from environment variables, so the same binary runs on
//! a laptop and in a container.
//!
//! | Variable                  | Default          | Meaning                                             |
//! |---------------------------|------------------|-----------------------------------------------------|
//! | `ASTRONOTE_ADDR`            | `127.0.0.1:8787` | Listen address                                      |
//! | `ASTRONOTE_DATA`            | `./data`         | Database and chunk directory                        |
//! | `ASTRONOTE_WEB`             | `./web/dist`     | Built front end to serve                            |
//! | `ASTRONOTE_DEV`             | off              | Initialise and unseal automatically (never in prod) |
//! | `ASTRONOTE_MAX_CHUNK_MB`    | `16`             | Largest accepted file chunk                         |
//! | `ASTRONOTE_TOKEN_TTL_HOURS` | `336`            | Lifetime of a sign-in token                         |
//! | `ASTRONOTE_FSYNC`           | on               | Flush each chunk to disk before acknowledging it    |
//! | `ASTRONOTE_TRANSFER_DAYS`   | `30`             | How long a sent file or share link stays available  |

use std::net::SocketAddr;
use std::path::PathBuf;

pub struct Config {
    pub addr: SocketAddr,
    pub data_dir: PathBuf,
    pub web_dir: PathBuf,
    pub dev: bool,
    pub max_chunk: usize,
    pub token_ttl_ms: u64,
    pub fsync_chunks: bool,
    pub transfer_ttl_ms: u64,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

fn flag(name: &str, default: bool) -> bool {
    match var(name).map(|v| v.to_ascii_lowercase()) {
        Some(v) => matches!(v.as_str(), "1" | "true" | "yes" | "on"),
        None => default,
    }
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        Ok(Config {
            addr: var("ASTRONOTE_ADDR")
                .unwrap_or_else(|| "127.0.0.1:8787".into())
                .parse()?,
            data_dir: var("ASTRONOTE_DATA")
                .unwrap_or_else(|| "data".into())
                .into(),
            web_dir: var("ASTRONOTE_WEB")
                .unwrap_or_else(|| "web/dist".into())
                .into(),
            dev: flag("ASTRONOTE_DEV", false),
            max_chunk: var("ASTRONOTE_MAX_CHUNK_MB")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(16)
                * 1024
                * 1024
                + 1024,
            token_ttl_ms: var("ASTRONOTE_TOKEN_TTL_HOURS")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(336)
                * 3_600_000,
            fsync_chunks: flag("ASTRONOTE_FSYNC", true),
            transfer_ttl_ms: var("ASTRONOTE_TRANSFER_DAYS")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(30)
                * 86_400_000,
        })
    }

    #[cfg(test)]
    pub fn for_tests(dir: &std::path::Path) -> Self {
        Config {
            addr: "127.0.0.1:0".parse().unwrap(),
            data_dir: dir.to_path_buf(),
            web_dir: dir.join("web"),
            dev: false,
            max_chunk: 1024 * 1024,
            token_ttl_ms: 3_600_000,
            fsync_chunks: false,
            transfer_ttl_ms: 86_400_000,
        }
    }
}
