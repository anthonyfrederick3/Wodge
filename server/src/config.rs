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

use anyhow::{Context, ensure};
use axum::http::Uri;
use serde::Serialize;
use std::net::SocketAddr;
use std::path::PathBuf;

pub struct Config {
    pub addr: SocketAddr,
    pub data_dir: PathBuf,
    pub web_dir: PathBuf,
    pub dev: bool,
    pub passphrase: bool,
    pub open_registration: bool,
    pub oidc: Option<crate::oidc::Settings>,
    pub admin_keys: Vec<String>,
    pub runtime: RuntimeConfig,
    pub max_chunk: usize,
    pub token_ttl_ms: u64,
    pub fsync_chunks: bool,
    pub transfer_ttl_ms: u64,
}

/// Public browser capabilities. Keep secrets and internal addresses out of this type.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeConfig {
    pub sign_in_methods: Vec<&'static str>,
    pub features: OptionalServices,
}

#[derive(Clone, Default, Serialize)]
pub struct OptionalServices {
    pub boards: Option<String>,
    pub design: Option<String>,
    pub git: Option<String>,
}

/// A set but empty (or blank) variable counts as unset, so its default applies.
fn var(name: &str) -> anyhow::Result<Option<String>> {
    match std::env::var(name) {
        Ok(value) if value.trim().is_empty() => Ok(None),
        Ok(value) => Ok(Some(value.trim().to_owned())),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(err) => Err(err).with_context(|| format!("invalid {name}")),
    }
}

fn flag(name: &str, default: bool) -> anyhow::Result<bool> {
    match var(name)?
        .as_deref()
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("1" | "true" | "yes" | "on") => Ok(true),
        Some("0" | "false" | "no" | "off") => Ok(false),
        None => Ok(default),
        _ => anyhow::bail!("invalid {name}: expected a boolean"),
    }
}

fn scaled(name: &str, default: u64, units: u64, overhead: u64) -> anyhow::Result<u64> {
    let count = match var(name)? {
        Some(value) => value.parse().with_context(|| format!("invalid {name}"))?,
        None => default,
    };
    ensure!(count > 0, "{name} must be positive");
    count
        .checked_mul(units)
        .and_then(|v| v.checked_add(overhead))
        .with_context(|| format!("{name} is too large"))
}

fn service_url(name: &str) -> anyhow::Result<Option<String>> {
    let Some(value) = var(name)?.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let valid = value.parse::<Uri>().ok().is_some_and(|uri| {
        uri.scheme_str() == Some("https")
            && uri.authority().is_some_and(|authority| {
                !authority.host().is_empty() && !authority.as_str().contains('@')
            })
    });
    ensure!(
        valid && !value.contains(['#', '?', '\\']),
        "{name} must be an HTTPS URL without credentials, query, or fragment"
    );
    Ok(Some(value))
}

fn validate_listener(addr: SocketAddr, dev: bool, tls_proxy: bool) -> anyhow::Result<()> {
    ensure!(
        !dev || (addr.ip().is_loopback() && !tls_proxy),
        "ASTRONOTE_DEV requires a loopback address without a TLS proxy"
    );
    ensure!(
        addr.ip().is_loopback() || tls_proxy,
        "a non-loopback ASTRONOTE_ADDR requires ASTRONOTE_TLS_PROXY=1 and a TLS-terminating reverse proxy"
    );
    Ok(())
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let addr = var("ASTRONOTE_ADDR")?
            .unwrap_or_else(|| "127.0.0.1:8787".into())
            .parse()
            .context("invalid ASTRONOTE_ADDR")?;
        let dev = flag("ASTRONOTE_DEV", false)?;
        validate_listener(addr, dev, flag("ASTRONOTE_TLS_PROXY", false)?)?;
        let passphrase = flag("ASTRONOTE_PASSPHRASE", true)?;
        let open_registration = match var("ASTRONOTE_REGISTRATION")?.as_deref() {
            Some("open") => true,
            Some("invite") => false,
            None => dev,
            _ => anyhow::bail!("ASTRONOTE_REGISTRATION must be open or invite"),
        };
        let required = |name| {
            var(name)?
                .filter(|value| !value.is_empty())
                .with_context(|| format!("{name} is required when OIDC is enabled"))
        };
        let oidc = if flag("ASTRONOTE_OIDC", false)? {
            ensure!(!dev, "OIDC requires a production HTTPS deployment");
            Some(crate::oidc::Settings::new(
                required("ASTRONOTE_OIDC_ISSUER")?,
                required("ASTRONOTE_OIDC_CLIENT_ID")?,
                required("ASTRONOTE_OIDC_CLIENT_SECRET")?,
                &required("ASTRONOTE_PUBLIC_ORIGIN")?,
            )?)
        } else {
            None
        };
        ensure!(
            passphrase || oidc.is_some(),
            "enable at least one sign-in method"
        );
        let mut sign_in_methods = Vec::new();
        if passphrase {
            sign_in_methods.push("passphrase");
        }
        if oidc.is_some() {
            sign_in_methods.push("oidc");
        }
        let admin_keys: Vec<_> = var("ASTRONOTE_ADMIN_ACCOUNT_KEYS")?
            .unwrap_or_default()
            .split_whitespace()
            .map(str::to_owned)
            .collect();
        for key in &admin_keys {
            let (uid, key) = key
                .split_once(':')
                .context("expected user-id:public-key in ASTRONOTE_ADMIN_ACCOUNT_KEYS")?;
            crate::util::check_id(uid).map_err(|_| anyhow::anyhow!("invalid admin user ID"))?;
            crate::util::unb64_n::<32>(key)
                .map_err(|_| anyhow::anyhow!("invalid admin public key"))?;
        }
        Ok(Config {
            addr,
            data_dir: var("ASTRONOTE_DATA")?
                .unwrap_or_else(|| "data".into())
                .into(),
            web_dir: var("ASTRONOTE_WEB")?
                .unwrap_or_else(|| "web/dist".into())
                .into(),
            dev,
            passphrase,
            open_registration,
            oidc,
            admin_keys,
            max_chunk: scaled("ASTRONOTE_MAX_CHUNK_MB", 16, 1024 * 1024, 1024)?
                .try_into()
                .context("ASTRONOTE_MAX_CHUNK_MB is too large for this platform")?,
            token_ttl_ms: scaled("ASTRONOTE_TOKEN_TTL_HOURS", 336, 3_600_000, 0)?,
            fsync_chunks: flag("ASTRONOTE_FSYNC", true)?,
            transfer_ttl_ms: scaled("ASTRONOTE_TRANSFER_DAYS", 30, 86_400_000, 0)?,
            runtime: RuntimeConfig {
                sign_in_methods,
                features: OptionalServices {
                    boards: service_url("ASTRONOTE_BOARDS_URL")?,
                    design: service_url("ASTRONOTE_DESIGN_URL")?,
                    git: service_url("ASTRONOTE_GIT_URL")?,
                },
            },
        })
    }

    #[cfg(test)]
    pub fn for_tests(dir: &std::path::Path) -> Self {
        Config {
            addr: "127.0.0.1:0".parse().unwrap(),
            data_dir: dir.to_path_buf(),
            web_dir: dir.join("web"),
            dev: false,
            passphrase: true,
            open_registration: true,
            oidc: None,
            admin_keys: Vec::new(),
            runtime: RuntimeConfig {
                sign_in_methods: vec!["passphrase"],
                features: OptionalServices::default(),
            },
            max_chunk: 1024 * 1024,
            token_ttl_ms: 3_600_000,
            fsync_chunks: false,
            transfer_ttl_ms: 86_400_000,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{flag, validate_listener, var};

    #[test]
    fn empty_variables_fall_back_to_defaults() {
        // Names used by no other test, so parallel tests cannot interfere.
        // SAFETY: only this test reads or writes these variables.
        unsafe {
            std::env::set_var("ASTRONOTE_TEST_EMPTY", "");
            std::env::set_var("ASTRONOTE_TEST_BLANK", "   ");
        }
        assert_eq!(var("ASTRONOTE_TEST_EMPTY").unwrap(), None);
        assert_eq!(var("ASTRONOTE_TEST_BLANK").unwrap(), None);
        assert!(flag("ASTRONOTE_TEST_EMPTY", true).unwrap());
        assert!(!flag("ASTRONOTE_TEST_BLANK", false).unwrap());
    }

    #[test]
    fn listener_requires_tls_proxy_for_non_loopback_and_keeps_dev_local() {
        let loopback = "127.0.0.1:8787".parse().unwrap();
        let public = "[::]:8787".parse().unwrap();
        assert!(validate_listener(loopback, true, false).is_ok());
        assert!(validate_listener(loopback, true, true).is_err());
        assert!(validate_listener(public, true, true).is_err());
        assert!(validate_listener(public, false, false).is_err());
        assert!(validate_listener(public, false, true).is_ok());
    }
}
