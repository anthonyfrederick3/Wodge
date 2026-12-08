//! `AppError` — the wire error every `#[tauri::command]` returns. It serializes to
//! the SAME shape as the TS `AppError`/`DataLayerError` contract DTO
//! (`{ code, message, recoverable }`), so `tauri-invoke.ts` maps a rejected command
//! straight back into a `DataLayerError` the UI dispatches on. The `From` impls are
//! the reusable SDK-error → contract-code translation (the web layer's
//! `sdk-errors.ts` equivalent) — commands get it for free via `?`.

use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct AppError {
    pub code: String,
    pub message: String,
    pub recoverable: bool,
}

impl AppError {
    pub fn of(code: &str, message: impl Into<String>) -> Self {
        AppError {
            code: code.to_string(),
            message: message.into(),
            recoverable: false,
        }
    }
}

impl AppError {
    /// Mark this error as worth retrying.
    ///
    /// The one field reconnect logic reads. `of` defaults to `false`, which is the
    /// safe default for a refusal and the WRONG one for an outage: a caller acts on
    /// a non-recoverable error by giving up, so a transient failure marked terminal
    /// leaves a feature dead until the user restarts it by hand. Web's data layer
    /// sets `recoverable` on exactly these cases, and the two platforms must agree
    /// — a caller cannot branch on which one it is running on.
    pub fn retryable(mut self) -> Self {
        self.recoverable = true;
        self
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for AppError {}

/// Map an HTTP status to a contract error code (the shared classification).
fn code_for_status(status: u16) -> &'static str {
    match status {
        401 => "NotAuthenticated",
        403 => "Forbidden",
        404 => "NotFound",
        409 => "Conflict",
        429 => "RateLimited",
        500..=599 => "ServerError",
        _ => "ServerError",
    }
}

/// A CLEAN, user-facing message per contract code. The raw SDK error is logged to stderr for
/// debugging but must NOT cross the bridge — it can carry internal/server detail the UI should
/// never render (N8; parity with the web `sdk-errors` sanitization).
fn generic_message(code: &str) -> &'static str {
    match code {
        "NotAuthenticated" => "You’re not signed in, or your session has expired.",
        "Forbidden" => "You don’t have permission to do that.",
        "NotFound" => "That wasn’t found.",
        "Conflict" => "That conflicts with the current state.",
        "RateLimited" => "Too many requests — please try again in a moment.",
        "NetworkError" => "Couldn’t reach the server — check your connection and try again.",
        "InvalidInput" => "That input isn’t valid.",
        _ => "Something went wrong. Please try again.",
    }
}

/// Build an `AppError` that LOGS the raw detail (with a context tag) to stderr and puts only a
/// clean, code-based message on the wire. Use instead of `format!("{e}")` in any command — the
/// raw string can carry internal/server detail the UI must never render (N8).
pub fn opaque(code: &str, context: &str, detail: impl std::fmt::Display) -> AppError {
    eprintln!("[chat] {context}: {detail}");
    AppError::of(code, generic_message(code))
}

impl From<matrix_sdk::Error> for AppError {
    fn from(e: matrix_sdk::Error) -> Self {
        // Log the RAW detail for debugging; return only a clean code-based message.
        eprintln!("[chat] SDK error: {e}");
        let code = e
            .as_client_api_error()
            .map(|api| code_for_status(api.status_code.as_u16()))
            .unwrap_or("ServerError");
        AppError::of(code, generic_message(code))
    }
}

impl From<matrix_sdk::HttpError> for AppError {
    /// For the RAW `client.send(...)` path (e.g. get_space_rooms' hierarchy request): the SDK
    /// surfaces an API failure as `HttpError::Api` here, NOT the `Error::ClientApi` variant the
    /// `From<matrix_sdk::Error>` impl reads — so that path would flatten every failure to
    /// ServerError. Classify off `HttpError`'s own client-api error so 403→Forbidden, 404→NotFound
    /// etc. survive, while the raw detail still only goes to stderr (N8).
    fn from(e: matrix_sdk::HttpError) -> Self {
        eprintln!("[chat] SDK http error: {e}");
        let code = e
            .as_client_api_error()
            .map(|api| code_for_status(api.status_code.as_u16()))
            .unwrap_or("ServerError");
        AppError::of(code, generic_message(code))
    }
}

impl From<matrix_sdk::ClientBuildError> for AppError {
    fn from(e: matrix_sdk::ClientBuildError) -> Self {
        eprintln!("[chat] client build error: {e}");
        AppError::of("NetworkError", generic_message("NetworkError"))
    }
}

impl From<matrix_sdk::IdParseError> for AppError {
    fn from(e: matrix_sdk::IdParseError) -> Self {
        eprintln!("[chat] id parse error: {e}");
        AppError::of("InvalidInput", generic_message("InvalidInput"))
    }
}

/// Login-specific error mapping. Matrix `/login` returns 403 (M_FORBIDDEN /
/// M_USER_DEACTIVATED) for bad credentials, which for the LOGIN action means
/// "invalid username or password" (`NotAuthenticated`) — NOT a generic `Forbidden`,
/// matching the web layer (`sdk-errors.ts`). Other statuses use the generic mapping.
pub fn login_error(e: matrix_sdk::Error) -> AppError {
    let forbidden = e
        .as_client_api_error()
        .map(|a| a.status_code.as_u16() == 403)
        .unwrap_or(false);
    if forbidden {
        return AppError::of("NotAuthenticated", "Invalid username or password");
    }
    AppError::from(e)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_http_status_to_contract_codes() {
        assert_eq!(code_for_status(401), "NotAuthenticated");
        assert_eq!(code_for_status(403), "Forbidden");
        assert_eq!(code_for_status(404), "NotFound");
        assert_eq!(code_for_status(409), "Conflict");
        assert_eq!(code_for_status(429), "RateLimited");
        assert_eq!(code_for_status(500), "ServerError");
        assert_eq!(code_for_status(503), "ServerError");
        assert_eq!(code_for_status(418), "ServerError"); // unmapped → ServerError
    }

    #[test]
    fn serializes_to_the_appdto_wire_shape() {
        let v = serde_json::to_value(AppError::of("Forbidden", "nope")).unwrap();
        assert_eq!(v["code"], "Forbidden");
        assert_eq!(v["message"], "nope");
        assert_eq!(v["recoverable"], false);
    }
}
