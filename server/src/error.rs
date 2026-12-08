//! One error type for the whole API. Every failure leaves the server as JSON:
//! `{ "error": "<code>", "message": "<human text>", "detail": { ... } }`.

use axum::{
    Json,
    extract::{FromRequest, Request},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

pub type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug)]
pub enum ApiError {
    /// The barrier is sealed (or the server was never initialised): nothing
    /// behind it can be read.
    Sealed,
    Unauthorized,
    Forbidden(&'static str),
    ForgePending,
    NotFound,
    /// A check-and-set or uniqueness rule failed. `detail` says what the
    /// current state is so the client can recover without another round trip.
    Conflict(&'static str, Value),
    /// The recipient device list sent with a message is out of date.
    Mismatch(Value),
    Bad(String),
    TooLarge,
    RateLimited,
    Internal(String),
}

impl ApiError {
    pub fn bad(msg: impl Into<String>) -> Self {
        ApiError::Bad(msg.into())
    }

    pub fn internal(err: impl std::fmt::Display) -> Self {
        ApiError::Internal(err.to_string())
    }

    /// (status, machine code, human message, optional detail)
    pub fn parts(&self) -> (StatusCode, &'static str, String, Option<Value>) {
        match self {
            ApiError::Sealed => (
                StatusCode::SERVICE_UNAVAILABLE,
                "sealed",
                "The server is sealed. An operator has to unseal it.".into(),
                None,
            ),
            ApiError::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "Sign in again.".into(),
                None,
            ),
            ApiError::Forbidden(m) => (StatusCode::FORBIDDEN, "forbidden", (*m).into(), None),
            ApiError::ForgePending => (
                StatusCode::SERVICE_UNAVAILABLE,
                "forge_pending",
                "Forgejo is applying room permissions. Try again shortly.".into(),
                None,
            ),
            ApiError::NotFound => (StatusCode::NOT_FOUND, "not_found", "Not found.".into(), None),
            ApiError::Conflict(code, d) => (
                StatusCode::CONFLICT,
                code,
                "The request conflicts with the current state.".into(),
                Some(d.clone()),
            ),
            ApiError::Mismatch(d) => (
                StatusCode::PRECONDITION_FAILED,
                "device_mismatch",
                "The recipient device list is out of date.".into(),
                Some(d.clone()),
            ),
            ApiError::Bad(m) => (StatusCode::BAD_REQUEST, "bad_request", m.clone(), None),
            ApiError::TooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                "The request body is too large.".into(),
                None,
            ),
            ApiError::RateLimited => (
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "Too many attempts. Wait a minute and try again.".into(),
                None,
            ),
            ApiError::Internal(m) => {
                tracing::error!(error = %m, "internal error");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "Something went wrong on the server.".into(),
                    None,
                )
            }
        }
    }

    pub fn to_json(&self) -> Value {
        let (_, code, message, detail) = self.parts();
        match detail {
            Some(d) => json!({ "error": code, "message": message, "detail": d }),
            None => json!({ "error": code, "message": message }),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = self.parts().0;
        (status, Json(self.to_json())).into_response()
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        ApiError::internal(format!("storage: {e}"))
    }
}

impl From<std::io::Error> for ApiError {
    fn from(e: std::io::Error) -> Self {
        ApiError::internal(format!("io: {e}"))
    }
}

impl From<serde_json::Error> for ApiError {
    fn from(e: serde_json::Error) -> Self {
        ApiError::internal(format!("json: {e}"))
    }
}

/// `Json<T>` with our error shape for malformed bodies.
pub struct ApiJson<T>(pub T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    T: DeserializeOwned,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(v)) => Ok(ApiJson(v)),
            Err(e) => Err(ApiError::Bad(e.body_text())),
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for ApiError {}
