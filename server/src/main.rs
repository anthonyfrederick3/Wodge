//! AstroNote server: one binary that serves the API, the WebSocket and the built
//! front end.

mod admin;
mod audit;
mod auth;
mod barrier;
mod config;
mod docs;
mod dto;
mod error;
mod files;
mod identity;
mod messaging;
mod oidc;
mod physical;
mod rooms;
mod shamir;
mod state;
mod sys;
#[cfg(test)]
mod tests;
mod util;
mod vault;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Request},
    http::{HeaderValue, header},
    middleware::{self, Next},
    response::Response,
    routing::{delete, get, post, put},
    serve::ListenerExt,
};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::time::Duration;
use tower_http::services::{ServeDir, ServeFile};

use crate::auth::ClientIp;
use crate::barrier::Barrier;
use crate::config::Config;
use crate::state::AppState;

pub fn app(st: AppState) -> Router {
    let large = DefaultBodyLimit::max(docs::MAX_SNAPSHOT + (64 << 10));
    let api = Router::new()
        .route("/sys/health", get(sys::health))
        .route("/sys/init", post(sys::init))
        .route("/sys/unseal", post(sys::unseal))
        .route("/sys/seal", post(sys::seal))
        .route("/sys/rotate", post(sys::rotate))
        .route("/sys/status", get(sys::status))
        .route("/sys/audit", get(audit::list_system))
        .route("/auth/oidc/start", post(oidc::start))
        .route("/auth/oidc/callback", get(oidc::callback))
        .route("/auth/oidc/status", post(oidc::status))
        .route("/auth/oidc/link", post(identity::link_oidc))
        .route("/admin/reprovision", post(identity::reprovision))
        .route("/auth/register", post(identity::register))
        .route("/auth/start", post(identity::auth_start))
        .route("/auth/finish", post(identity::auth_finish))
        .route("/auth/logout", post(identity::logout))
        .route("/auth/passphrase", post(identity::change_passphrase))
        .route("/auth/recovery", post(identity::change_recovery))
        .route("/me", get(identity::me))
        .route("/audit", get(audit::list_own))
        .route("/devices", post(identity::add_device))
        .route("/devices/{id}", delete(identity::revoke_device))
        .route("/prekeys", post(identity::upload_prekeys))
        .route("/users/lookup", post(identity::lookup))
        .route("/users/{uid}", get(identity::get_user))
        .route("/users/{uid}/bundles", post(identity::bundles))
        .route("/vault/items", get(vault::list))
        .route("/vault/items/{id}", put(vault::put).delete(vault::delete))
        .route("/vault/items/{id}/undelete", post(vault::undelete))
        .route("/vault/items/{id}/destroy", post(vault::destroy))
        .route("/vault/items/{id}/versions", get(vault::versions))
        .route("/vault/items/{id}/versions/{v}", get(vault::get_version))
        .route("/files", get(files::list).post(files::create))
        .route("/files/{id}", get(files::get_meta).delete(files::delete))
        .route("/files/{id}/status", get(files::status))
        .route("/files/{id}/complete", post(files::complete))
        .route("/files/{id}/link", post(files::set_link))
        .route(
            "/files/{id}/chunks/{n}",
            put(files::put_chunk).get(files::get_chunk),
        )
        .route("/rooms", get(rooms::list).post(rooms::create))
        .route("/rooms/directory", get(rooms::directory))
        .route(
            "/rooms/{id}",
            get(rooms::get).post(rooms::update).delete(rooms::destroy),
        )
        .route("/rooms/{id}/invite", post(rooms::invite))
        .route("/rooms/{id}/join", post(rooms::join))
        .route("/rooms/{id}/leave", post(rooms::leave))
        .route("/rooms/{id}/members", post(rooms::set_member))
        .route("/rooms/{id}/keys", post(rooms::put_keys))
        .route(
            "/rooms/{id}/messages",
            get(rooms::history).post(rooms::send),
        )
        .route("/rooms/{id}/messages/keys", post(rooms::save_keys))
        .route("/rooms/{id}/messages/redact", post(rooms::redact))
        .route("/rooms/{id}/read", post(rooms::read))
        .route(
            "/rooms/{id}/docs",
            get(docs::list).post(docs::create).layer(large),
        )
        .route("/rooms/{id}/docs/{doc}", get(docs::open).post(docs::update))
        .route("/rooms/{id}/docs/{doc}/updates", post(docs::append))
        .route(
            "/rooms/{id}/docs/{doc}/snapshot",
            post(docs::snapshot).layer(large),
        )
        .route("/private", get(rooms::private_list))
        .route("/private/{name}", put(rooms::private_put))
        .route("/admin", get(admin::overview))
        .route("/admin/users", post(admin::create_user))
        .route("/admin/users/{uid}", post(admin::update_user))
        .route("/admin/rooms/{id}", post(admin::update_room))
        .route("/admin/policy", post(admin::set_policy))
        .route("/admin/audit", get(admin::log))
        .route("/sys/admin", post(admin::bootstrap))
        .route("/ws", get(messaging::ws_handler))
        .with_state(st.clone());

    // The front end is static files, precompressed at build time.
    let web = &st.cfg.web_dir;
    let index = ServeFile::new(web.join("index.html"))
        .precompressed_br()
        .precompressed_gzip();
    let files = ServeDir::new(web)
        .precompressed_br()
        .precompressed_gzip()
        .fallback(index);
    let assets = ServeDir::new(web.join("assets"))
        .precompressed_br()
        .precompressed_gzip();

    let runtime = st.cfg.runtime.clone();
    Router::new()
        .route("/config.json", get(move || async move { Json(runtime) }))
        .nest("/v1", api)
        .nest_service("/assets", assets)
        .fallback_service(files)
        .layer(middleware::from_fn(security_headers))
}

/// Script sources are limited to this origin. `wasm-unsafe-eval` allows the
/// two WebAssembly modules (Argon2id and Zstandard) to compile; it does not
/// allow `eval`. Styles need `unsafe-inline` because web components set
/// inline styles.
const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; \
worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; \
form-action 'self'";

async fn security_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_owned();
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .filter(|h| {
            h.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b':' | b'[' | b']'))
        })
        .map(str::to_owned);
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    h.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );
    if path == "/config.json" || path.starts_with("/v1/") {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    } else if path.starts_with("/assets/") {
        // File names contain a content hash, so they never change.
        h.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    } else {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        // Some browsers do not let 'self' cover WebSockets, so name the host.
        let csp = match host {
            Some(host) => format!("{CSP}; connect-src 'self' ws://{host} wss://{host}"),
            None => format!("{CSP}; connect-src 'self'"),
        };
        if let Ok(value) = HeaderValue::from_str(&csp) {
            h.insert(header::CONTENT_SECURITY_POLICY, value);
        }
    }
    res
}

/// Development mode only: initialise with a single key share on first start,
/// keep it in a local file, and unseal with it on later starts. This is what
/// `bao server -dev` does for OpenBao. A real deployment starts sealed and is
/// unsealed by operators, or by a cloud KMS.
fn dev_bootstrap(st: &AppState) -> anyhow::Result<()> {
    let key_file = st.cfg.data_dir.join("dev-unseal.json");
    if Barrier::seal_config(&st.store)?.is_none() {
        let out = sys::initialize(st, 1, 1, true)?;
        let body = json!({
            "warning": "Development only. Anyone who can read this file can unseal the server.",
            "shares": out.shares,
            "operator_token": out.operator_token,
        });
        write_private(&key_file, serde_json::to_vec_pretty(&body)?.as_slice())?;
        tracing::warn!(
            file = %key_file.display(),
            "DEV MODE: initialised with one key share, stored next to the data"
        );
    } else if let Ok(raw) = std::fs::read(&key_file) {
        let saved: Value = serde_json::from_slice(&raw)?;
        for share in saved["shares"].as_array().into_iter().flatten() {
            if let Some(share) = share.as_str() {
                sys::submit_share(st, share, ClientIp(None))?;
            }
        }
        tracing::warn!("DEV MODE: unsealed automatically from the local key file");
    }
    Ok(())
}

fn write_private(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(data)
}

/// Hourly housekeeping: abandoned uploads and expired queued messages.
async fn janitor(st: AppState) {
    let mut tick = tokio::time::interval(Duration::from_secs(3600));
    loop {
        tick.tick().await;
        if st.barrier.is_sealed() {
            continue;
        }
        match files::sweep_stale_uploads(&st).await {
            Ok(0) => {}
            Ok(n) => tracing::info!(removed = n, "removed abandoned uploads"),
            Err(e) => tracing::warn!(error = %e, "upload sweep failed"),
        }
        match docs::sweep(&st) {
            Ok(0) => {}
            Ok(n) => tracing::info!(removed = n, "purged deleted documents"),
            Err(e) => tracing::warn!(error = %e, "document sweep failed"),
        }
        match messaging::sweep_expired(&st) {
            Ok(0) => {}
            Ok(n) => tracing::info!(removed = n, "removed expired queued messages"),
            Err(e) => tracing::warn!(error = %e, "queue sweep failed"),
        }
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_target(false)
        .compact()
        .init();
    let started = std::time::Instant::now();
    let cfg = Config::from_env()?;
    let st = AppState::new(cfg)?;
    if st.cfg.dev {
        dev_bootstrap(&st)?;
        // Automated test runs sign in far more often than a person does.
        st.limiter.set_scale(100);
    }
    let initialized = Barrier::seal_config(&st.store)?.is_some();
    tokio::spawn(janitor(st.clone()));

    // Small request/response pairs dominate, so do not let Nagle's algorithm
    // hold them back.
    let listener = tokio::net::TcpListener::bind(st.cfg.addr)
        .await?
        .tap_io(|tcp| {
            let _ = tcp.set_nodelay(true);
        });
    tracing::info!(
        addr = %st.cfg.addr,
        initialized,
        sealed = st.barrier.is_sealed(),
        web = %st.cfg.web_dir.display(),
        startup_ms = started.elapsed().as_millis() as u64,
        "astronote listening"
    );
    axum::serve(
        listener,
        app(st.clone()).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    Ok(())
}
