//! Browser-bound authorization code grants. Provider credentials stay on the server.
use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, header},
};
use dashmap::DashMap;
use openidconnect::{
    AccessTokenHash, AuthorizationCode, ClientId, ClientSecret, CsrfToken, EndpointMaybeSet,
    EndpointNotSet, EndpointSet, IssuerUrl, Nonce, OAuth2TokenResponse, PkceCodeChallenge,
    PkceCodeVerifier, RedirectUrl, TokenResponse,
    core::{CoreAuthenticationFlow, CoreClient, CoreProviderMetadata},
    reqwest,
    url::Url,
};
use serde::{Deserialize, Serialize};
use std::time::Duration;

use crate::{
    auth::{ClientIp, MaybeSession, Session, token_hash},
    dto,
    error::{ApiError, ApiJson, ApiResult},
    state::AppState,
    util::{now_ms, random_bytes},
};

type Client = CoreClient<
    EndpointSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointMaybeSet,
    EndpointMaybeSet,
>;

pub struct Settings {
    pub issuer: IssuerUrl,
    pub client_id: ClientId,
    pub secret: ClientSecret,
    pub redirect: RedirectUrl,
}

impl Settings {
    pub fn new(issuer: String, id: String, secret: String, origin: &str) -> anyhow::Result<Self> {
        let issuer = IssuerUrl::new(issuer)?;
        let origin = Url::parse(origin)?;
        let secure = |url: &Url| {
            url.scheme() == "https"
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        };
        anyhow::ensure!(
            secure(issuer.url()) && secure(&origin) && origin.path() == "/",
            "OIDC issuer and public origin must be HTTPS URLs"
        );
        Ok(Self {
            issuer,
            client_id: ClientId::new(id),
            secret: ClientSecret::new(secret),
            redirect: RedirectUrl::new(origin.join("/v1/auth/oidc/callback")?.into())?,
        })
    }
}

const TTL: u64 = 5 * 60_000;
const MAX_FLOWS: usize = 1024;

struct Pending {
    browser: String,
    poll: String,
    verifier: PkceCodeVerifier,
    nonce: Nonce,
    expires: u64,
    linking: Option<(String, String)>,
}

pub struct Grant {
    pub binding: String,
    expires: u64,
    linking: Option<(String, String)>,
}

#[derive(Default)]
pub struct Flows {
    pending: DashMap<String, Pending>,
    ready: DashMap<String, Grant>,
    failed: DashMap<String, u64>,
}

impl Flows {
    pub fn clear(&self) {
        self.pending.clear();
        self.ready.clear();
        self.failed.clear();
    }

    pub fn take(&self, secret: &str, user: Option<&Session>) -> ApiResult<Grant> {
        let (_, grant) = self
            .ready
            .remove(&token_hash(secret))
            .ok_or(ApiError::Unauthorized)?;
        if grant.expires <= now_ms()
            || match (&grant.linking, user) {
                (None, None) => false,
                (Some((uid, hash)), Some(session)) => uid != &session.uid || hash != &session.hash,
                _ => true,
            }
        {
            return Err(ApiError::Unauthorized);
        }
        Ok(grant)
    }
}

fn cookie_name(state: &str) -> String {
    format!("__Secure-astro-oidc-{}", token_hash(state))
}

fn upstream() -> ApiError {
    ApiError::bad("Could not complete sign-in with the identity provider.")
}

async fn client(st: &AppState) -> ApiResult<(Client, reqwest::Client)> {
    let settings = st.cfg.oidc.as_ref().ok_or(ApiError::NotFound)?;
    // Only the in-process integration-test issuer can use HTTP.
    let test_loopback = cfg!(test) && settings.issuer.url().host_str() == Some("127.0.0.1");
    let http = reqwest::Client::builder()
        .https_only(!test_loopback)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| upstream())?;
    let metadata = CoreProviderMetadata::discover_async(settings.issuer.clone(), &http)
        .await
        .map_err(|_| upstream())?;
    if metadata.authorization_endpoint().url().scheme() != "https" && !test_loopback {
        return Err(upstream());
    }
    Ok((
        CoreClient::from_provider_metadata(
            metadata,
            settings.client_id.clone(),
            Some(settings.secret.clone()),
        )
        .set_redirect_uri(settings.redirect.clone()),
        http,
    ))
}

pub async fn start(
    State(st): State<AppState>,
    ip: ClientIp,
    MaybeSession(session): MaybeSession,
) -> ApiResult<(HeaderMap, Json<dto::OidcStarted>)> {
    if let Some(session) = &session {
        session.device()?;
        session.require_fresh()?;
    }
    if !st.limiter.hit(&format!("oidc:{}", ip.key()), 30, 60_000) {
        return Err(ApiError::RateLimited);
    }
    let now = now_ms();
    st.oidc.pending.retain(|_, p| p.expires > now);
    st.oidc.ready.retain(|_, p| p.expires > now);
    st.oidc.failed.retain(|_, expiry| *expiry > now);
    if st.oidc.pending.len() + st.oidc.ready.len() + st.oidc.failed.len() >= MAX_FLOWS {
        return Err(ApiError::RateLimited);
    }
    let (client, _) = client(&st).await?;
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let (url, state, nonce) = client
        .authorize_url(
            CoreAuthenticationFlow::AuthorizationCode,
            CsrfToken::new_random,
            Nonce::new_random,
        )
        .set_pkce_challenge(challenge)
        .url();
    let browser = hex::encode(random_bytes::<32>());
    let poll = hex::encode(random_bytes::<32>());
    let cookie = format!(
        "{}={browser}; Secure; HttpOnly; SameSite=Lax; Path=/v1/auth/oidc/callback; Max-Age=300",
        cookie_name(state.secret())
    );
    st.oidc.pending.insert(
        token_hash(state.secret()),
        Pending {
            browser: token_hash(&browser),
            poll: token_hash(&poll),
            verifier,
            nonce,
            expires: now + TTL,
            linking: session.map(|s| (s.uid, s.hash)),
        },
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|_| upstream())?,
    );
    Ok((
        headers,
        Json(dto::OidcStarted {
            url: url.into(),
            grant: poll,
        }),
    ))
}

#[derive(Deserialize)]
pub struct Callback {
    state: String,
    code: Option<String>,
}

pub async fn callback(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(req): Query<Callback>,
) -> ApiResult<(HeaderMap, &'static str)> {
    st.hmac_key()?;
    let cookie = cookie_name(&req.state);
    let browser = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|cookies| cookies.split(';'))
        .filter_map(|value| value.trim().split_once('='))
        .find_map(|(name, value)| (name == cookie).then_some(token_hash(value)))
        .ok_or(ApiError::Unauthorized)?;
    let (_, pending) = st
        .oidc
        .pending
        .remove_if(&token_hash(&req.state), |_, p| p.browser == browser)
        .ok_or(ApiError::Unauthorized)?;
    if pending.expires <= now_ms() {
        return Err(ApiError::Unauthorized);
    }
    let verified = async {
        let code = req.code.ok_or_else(upstream)?;
        exchange_identity(&st, code, pending.verifier, &pending.nonce).await
    }
    .await;
    let succeeded = verified.is_ok();
    if let Ok(binding) = verified {
        st.oidc.ready.insert(
            pending.poll,
            Grant {
                binding,
                expires: now_ms() + TTL,
                linking: pending.linking,
            },
        );
    } else {
        st.oidc.failed.insert(pending.poll, pending.expires);
    }
    let value = format!(
        "{cookie}=; Secure; HttpOnly; SameSite=Lax; Path=/v1/auth/oidc/callback; Max-Age=0"
    );
    let mut out = HeaderMap::new();
    out.insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&value).map_err(|_| upstream())?,
    );
    Ok((
        out,
        if succeeded {
            "Identity verified. Return to the AstroNote tab to finish signing in."
        } else {
            "Organization sign-in did not complete. Return to the AstroNote tab to try again."
        },
    ))
}

async fn exchange_identity(
    st: &AppState,
    code: String,
    pkce: PkceCodeVerifier,
    nonce: &Nonce,
) -> ApiResult<String> {
    let (client, http) = client(st).await?;
    let response = client
        .exchange_code(AuthorizationCode::new(code))
        .map_err(|_| upstream())?
        .set_pkce_verifier(pkce)
        .request_async(&http)
        .await
        .map_err(|_| upstream())?;
    let id = response.id_token().ok_or_else(upstream)?;
    let verifier = client.id_token_verifier();
    let claims = id.claims(&verifier, nonce).map_err(|_| upstream())?;
    if let Some(expected) = claims.access_token_hash() {
        let actual = AccessTokenHash::from_token(
            response.access_token(),
            id.signing_alg().map_err(|_| upstream())?,
            id.signing_key(&verifier).map_err(|_| upstream())?,
        )
        .map_err(|_| upstream())?;
        if expected != &actual {
            return Err(upstream());
        }
    }
    let key = serde_json::to_string(&(claims.issuer().as_str(), claims.subject().as_str()))
        .map_err(|_| upstream())?;
    Ok(format!("id/oidc/{}", token_hash(&key)))
}

#[derive(Serialize, Deserialize)]
pub struct Poll {
    pub grant: String,
}

pub async fn status(
    State(st): State<AppState>,
    ApiJson(req): ApiJson<Poll>,
) -> ApiResult<Json<dto::OidcStatus>> {
    if st.cfg.oidc.is_none() {
        return Err(ApiError::NotFound);
    }
    let key = token_hash(&req.grant);
    if st.oidc.failed.remove(&key).is_some() {
        return Err(upstream());
    }
    let Some(grant) = st.oidc.ready.get(&key).filter(|g| g.expires > now_ms()) else {
        return Ok(Json(dto::OidcStatus {
            ready: false,
            username: None,
        }));
    };
    let username = st.tx(|tx| {
        tx.get_json::<String>(&grant.binding)?
            .map(|uid| crate::identity::load_user(tx, &uid))
            .transpose()
            .map(|u| u.flatten().map(|u| u.username))
    })?;
    Ok(Json(dto::OidcStatus {
        ready: true,
        username,
    }))
}
