//! Exchange a Wodge session for a short-lived credential scoped to the forge.

use axum::{
    Form, Json,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
};
use dashmap::DashMap;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::{Session, token_hash};
use crate::config::ForgeConfig;
use crate::error::{ApiError, ApiResult};
use crate::forge_rooms::{account_name, check_membership};
use crate::state::AppState;
use crate::util::{now_ms, random_bytes};

const COOKIE: &str = "__Host-wodge-forge";
const LAUNCH_MS: u64 = 60_000;
const SESSION_SECONDS: u64 = 15 * 60;

#[derive(Clone)]
struct Grant {
    parent: String,
    expires: u64,
}

#[derive(Default)]
pub struct ForgeSessions {
    launches: DashMap<String, Grant>,
    cookies: DashMap<String, Grant>,
}

impl ForgeSessions {
    pub fn clear(&self) {
        self.launches.clear();
        self.cookies.clear();
    }

    pub fn expire(&self) {
        let now = now_ms();
        self.launches.retain(|_, grant| grant.expires > now);
        self.cookies.retain(|_, grant| grant.expires > now);
    }
}

fn configured(st: &AppState) -> ApiResult<&ForgeConfig> {
    st.cfg.forge.as_ref().ok_or(ApiError::NotFound)
}

fn at_forge_origin(st: &AppState, headers: &HeaderMap) -> ApiResult<()> {
    let forge = configured(st)?;
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    if host != forge.origin.strip_prefix("https://") {
        return Err(ApiError::NotFound);
    }
    Ok(())
}

fn live_parent(st: &AppState, grant: &Grant) -> ApiResult<Session> {
    if grant.expires <= now_ms() {
        return Err(ApiError::Unauthorized);
    }
    // Read the authoritative token record so logout and device revocation
    // take effect as soon as they commit, even on an already open forge tab.
    st.tx(|tx| {
        let parent = tx
            .get_json::<Session>(&format!("auth/token/{}", grant.parent))?
            .filter(|parent| !parent.operator && parent.did.is_some() && parent.expires > now_ms())
            .ok_or(ApiError::Unauthorized)?;
        check_membership(tx, &parent.uid)?;
        Ok(parent)
    })
}

fn cookie(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|line| line.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|value| value.trim().split_once('='))
        .filter_map(|(name, value)| (name == COOKIE).then_some(value));
    let value = values.next()?;
    (values.next().is_none() && valid_token(value)).then_some(value)
}

fn valid_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub async fn config(State(st): State<AppState>) -> Json<Value> {
    Json(json!({ "enabled": st.cfg.forge.is_some() }))
}

pub async fn launch(State(st): State<AppState>, session: Session) -> ApiResult<Json<Value>> {
    let forge = configured(&st)?;
    session.device()?;
    if !st
        .limiter
        .hit(&format!("forge:{}", session.hash), 12, LAUNCH_MS)
    {
        return Err(ApiError::RateLimited);
    }
    let grant = Grant {
        parent: session.hash,
        expires: (now_ms() + LAUNCH_MS).min(session.expires),
    };
    live_parent(&st, &grant)?;
    let code = hex::encode(random_bytes::<32>());
    st.forge.launches.insert(token_hash(&code), grant);
    Ok(Json(json!({ "origin": forge.origin, "code": code })))
}

#[derive(Deserialize)]
pub struct Exchange {
    code: String,
}

pub async fn exchange(
    State(st): State<AppState>,
    headers: HeaderMap,
    Form(body): Form<Exchange>,
) -> ApiResult<(StatusCode, HeaderMap)> {
    let forge = configured(&st)?;
    at_forge_origin(&st, &headers)?;
    if headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        != Some(forge.app_origin.as_str())
    {
        return Err(ApiError::Forbidden("Open Forgejo from the app."));
    }
    if !valid_token(&body.code) {
        return Err(ApiError::Unauthorized);
    }
    let (_, launch) = st
        .forge
        .launches
        .remove(&token_hash(&body.code))
        .ok_or(ApiError::Unauthorized)?;
    let parent = live_parent(&st, &launch)?;

    let existing = cookie(&headers).filter(|value| {
        st.forge
            .cookies
            .get(&token_hash(value))
            .is_some_and(|grant| grant.parent == launch.parent && grant.expires > now_ms())
    });
    let token = existing.map_or_else(
        || {
            if let Some(old) = cookie(&headers) {
                st.forge.cookies.remove(&token_hash(old));
            }
            hex::encode(random_bytes::<32>())
        },
        str::to_owned,
    );
    st.forge.cookies.insert(
        token_hash(&token),
        Grant {
            parent: launch.parent,
            expires: (now_ms() + SESSION_SECONDS * 1000).min(parent.expires),
        },
    );

    let mut response = HeaderMap::new();
    response.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_str(&forge.app_origin).map_err(ApiError::internal)?,
    );
    response.insert(
        header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
        HeaderValue::from_static("true"),
    );
    response.insert(header::VARY, HeaderValue::from_static("Origin"));
    response.append(
        header::SET_COOKIE,
        HeaderValue::from_str(&format!(
            "{COOKIE}={token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age={SESSION_SECONDS}"
        ))
        .map_err(ApiError::internal)?,
    );
    if existing.is_none() {
        // Clear Forgejo's own session and CSRF state on an account change.
        for name in ["wodge-forgejo", "wodge-forgejo-remember", "_csrf"] {
            response.append(
                header::SET_COOKIE,
                HeaderValue::from_str(&format!(
                    "{name}=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
                ))
                .map_err(ApiError::internal)?,
            );
        }
    }
    Ok((StatusCode::NO_CONTENT, response))
}

pub async fn check(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<HeaderMap> {
    at_forge_origin(&st, &headers)?;
    let token = cookie(&headers).ok_or(ApiError::Unauthorized)?;
    let grant = st
        .forge
        .cookies
        .get(&token_hash(token))
        .map(|grant| grant.clone())
        .ok_or(ApiError::Unauthorized)?;
    let session = live_parent(&st, &grant)?;
    let mut response = HeaderMap::new();
    response.insert(
        "x-webauth-user",
        HeaderValue::from_str(&account_name(&session.uid)).map_err(ApiError::internal)?,
    );
    Ok(response)
}
