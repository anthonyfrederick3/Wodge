//! Synapse Admin API (M8 server-admin console). These hit `/_synapse/admin/*`, which are NOT ruma
//! endpoints, so they go over raw reqwest with the signed-in access token instead of
//! `client.send()`. Model A (parity with the web `adminRequest`): the admin's OWN token authorizes
//! and the homeserver enforces server-admin — a non-admin gets 403 → Forbidden. Admin authority is
//! never asserted in the client; it only surfaces what the server already permits. (getAuditLog is
//! the web's in-session browser recorder, not a Synapse call — deferred separately.)

use crate::dto::{AdminRoomDto, AdminUserDto};
use crate::error::AppError;
use crate::state::AppState;
use matrix_sdk::Client;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminUserPageDto {
    items: Vec<AdminUserDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminRoomPageDto {
    items: Vec<AdminRoomDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

/// Send a Synapse Admin API request (path relative to `/_synapse/admin`) with the signed-in access
/// token; returns the parsed JSON (or `Null` for an empty body) or a contract-mapped error. Uses
/// only core reqwest methods (no feature-gated `.json()`/`.query()`) so it's build-config robust.
async fn admin_request(
    client: &Client,
    method: Method,
    path: &str,
    query: &[(&str, String)],
    body: Option<Value>,
) -> Result<Value, AppError> {
    let token = client
        .access_token()
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    let mut url = url::Url::parse(&format!(
        "{}/_synapse/admin{path}",
        client.homeserver().as_str().trim_end_matches('/')
    ))
    .map_err(|_| AppError::of("ServerError", "Invalid admin API URL"))?;
    url.query_pairs_mut()
        .extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
    let mut req = reqwest::Client::new()
        .request(method, url.as_str())
        .bearer_auth(token);
    if let Some(b) = body {
        req = req
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(serde_json::to_vec(&b).unwrap_or_default());
    }
    let resp = req
        .send()
        .await
        .map_err(|_| AppError::of("NetworkError", "Could not reach the admin API"))?;
    let status = resp.status();
    let bytes = resp
        .bytes()
        .await
        .map_err(|_| AppError::of("ServerError", "Malformed admin API response"))?;
    if status.is_success() {
        // Write endpoints (deactivate/reset/delete) return `{}` or nothing — treat empty as Null.
        return Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null));
    }
    // Mirror the web's translateAdminError classification.
    let code = match status.as_u16() {
        401 => "NotAuthenticated",
        403 => "Forbidden",
        404 => "NotFound",
        400 => "InvalidInput",
        409 => "Conflict",
        429 => "RateLimited",
        _ => "ServerError",
    };
    Err(AppError::of(code, "The admin API rejected the request"))
}

async fn admin_get(
    client: &Client,
    path: &str,
    query: &[(&str, String)],
) -> Result<Value, AppError> {
    admin_request(client, Method::GET, path, query, None).await
}

/// Whether the signed-in account holds server-admin (isServerAdmin). A PROBE, never a throw: ask
/// for the smallest page of the same endpoint listUsers uses — 200 = admin; anything else (403
/// non-admin, missing API, network trouble) reads as "no admin surface", so the UI just doesn't
/// offer the console. Every real admin call is still authorized server-side regardless.
#[tauri::command]
pub async fn is_server_admin(state: State<'_, AppState>) -> Result<bool, AppError> {
    let Ok(client) = state.require_client().await else {
        return Ok(false);
    };
    Ok(admin_get(
        &client,
        "/v2/users",
        &[("from", "0".into()), ("limit", "1".into())],
    )
    .await
    .is_ok())
}

/// List server accounts (listUsers) — INCLUDING deactivated ones (badged in the console), so an
/// admin sees what's been disabled. Paged by Synapse's opaque `next_token`.
#[tauri::command]
pub async fn list_users(
    state: State<'_, AppState>,
    cursor: Option<String>,
    limit: usize,
) -> Result<AdminUserPageDto, AppError> {
    if limit == 0 {
        return Err(AppError::of("InvalidInput", "limit must be positive"));
    }
    let client = state.require_client().await?;
    let resp = admin_get(
        &client,
        "/v2/users",
        &[
            ("from", cursor.unwrap_or_else(|| "0".into())),
            ("limit", limit.to_string()),
            ("guests", "false".into()),
            ("deactivated", "true".into()),
        ],
    )
    .await?;
    let items = resp
        .get("users")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().map(admin_user_from_json).collect())
        .unwrap_or_default();
    Ok(AdminUserPageDto {
        items,
        next_cursor: cursor_str(resp.get("next_token")),
    })
}

/// Create a new account (createUser). PUT /v2/users is an UPSERT, so a "create" surface first GETs
/// the id — a 404 means it's free (proceed), a 200 means it exists (reject, never silently
/// overwrite). `admin:false` — the console never mints server admins.
#[tauri::command]
pub async fn create_user(
    state: State<'_, AppState>,
    localpart: String,
    password: String,
    display_name: Option<String>,
) -> Result<AdminUserDto, AppError> {
    let trimmed = localpart.trim();
    if trimmed.is_empty() {
        return Err(AppError::of(
            "InvalidInput",
            "That doesn't look like a valid username",
        ));
    }
    if password.is_empty() {
        return Err(AppError::of("InvalidInput", "A password is required"));
    }
    let client = state.require_client().await?;
    let domain = client
        .user_id()
        .map(|u| u.server_name().to_string())
        .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))?;
    let user_id = format!("@{trimmed}:{domain}");
    let path = format!("/v2/users/{}", urlencoding(&user_id));
    // Pre-check for existence (a 404 is the ONLY error that means "free to create").
    match admin_get(&client, &path, &[]).await {
        Ok(_) => return Err(AppError::of("InvalidInput", "That account already exists")),
        Err(e) if e.code == "NotFound" => {}
        Err(e) => return Err(e),
    }
    let mut body = json!({ "password": password, "admin": false });
    if let Some(name) = display_name.as_deref().filter(|n| !n.is_empty()) {
        body["displayname"] = Value::String(name.to_string());
    }
    admin_request(&client, Method::PUT, &path, &[], Some(body)).await?;
    Ok(AdminUserDto {
        user_id,
        display_name: display_name.filter(|n| !n.is_empty()),
        is_server_admin: false,
        deactivated: false,
    })
}

/// The camelCase patch `updateAdminUser` sends. Only present fields change; a
/// profile field clears with an empty string.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminUserUpdate {
    admin: Option<bool>,
    display_name: Option<String>,
    avatar_url: Option<String>,
}

/// Update an account's server-admin flag and/or profile (updateAdminUser). Refuses to change the
/// signed-in admin's OWN admin flag — a self-lockout foot-gun. A profile field clears with "".
#[tauri::command]
pub async fn update_admin_user(
    state: State<'_, AppState>,
    user_id: String,
    patch: AdminUserUpdate,
) -> Result<(), AppError> {
    let client = state.require_client().await?;
    if patch.admin.is_some() && client.user_id().map(|u| u.as_str()) == Some(user_id.as_str()) {
        return Err(AppError::of(
            "InvalidInput",
            "You can't change your own server-admin status",
        ));
    }
    let mut body = serde_json::Map::new();
    if let Some(admin) = patch.admin {
        body.insert("admin".to_string(), json!(admin));
    }
    if let Some(name) = patch.display_name {
        body.insert("displayname".to_string(), Value::String(name));
    }
    if let Some(avatar) = patch.avatar_url {
        body.insert("avatar_url".to_string(), Value::String(avatar));
    }
    if body.is_empty() {
        return Err(AppError::of("InvalidInput", "Nothing to update"));
    }
    let path = format!("/v2/users/{}", urlencoding(&user_id));
    admin_request(&client, Method::PUT, &path, &[], Some(Value::Object(body))).await?;
    Ok(())
}

/// Deactivate (disable, not GDPR-erase) an account (deactivateUser). Refuses to deactivate the
/// signed-in admin's own account — that would lock them out mid-session.
#[tauri::command]
pub async fn deactivate_user(state: State<'_, AppState>, user_id: String) -> Result<(), AppError> {
    let client = state.require_client().await?;
    if client.user_id().map(|u| u.as_str()) == Some(user_id.as_str()) {
        return Err(AppError::of(
            "InvalidInput",
            "You can't deactivate your own account",
        ));
    }
    let path = format!("/v1/deactivate/{}", urlencoding(&user_id));
    admin_request(
        &client,
        Method::POST,
        &path,
        &[],
        Some(json!({ "erase": false })),
    )
    .await?;
    Ok(())
}

/// Reset an account's password (resetUserPassword). `logout_devices:true` — a reset retires the
/// account's existing sessions. No password material is ever logged.
#[tauri::command]
pub async fn reset_user_password(
    state: State<'_, AppState>,
    user_id: String,
    new_password: String,
) -> Result<(), AppError> {
    if new_password.is_empty() {
        return Err(AppError::of("InvalidInput", "A new password is required"));
    }
    let client = state.require_client().await?;
    let path = format!("/v1/reset_password/{}", urlencoding(&user_id));
    admin_request(
        &client,
        Method::POST,
        &path,
        &[],
        Some(json!({ "new_password": new_password, "logout_devices": true })),
    )
    .await?;
    Ok(())
}

/// Org-wide room oversight (listAllRooms) — every room the server knows, including ones the admin
/// isn't in. Paged by Synapse's `next_batch`.
#[tauri::command]
pub async fn list_all_rooms(
    state: State<'_, AppState>,
    cursor: Option<String>,
    limit: usize,
) -> Result<AdminRoomPageDto, AppError> {
    if limit == 0 {
        return Err(AppError::of("InvalidInput", "limit must be positive"));
    }
    let client = state.require_client().await?;
    let resp = admin_get(
        &client,
        "/v1/rooms",
        &[
            ("from", cursor.unwrap_or_else(|| "0".into())),
            ("limit", limit.to_string()),
        ],
    )
    .await?;
    let items = resp
        .get("rooms")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().map(admin_room_from_json).collect())
        .unwrap_or_default();
    Ok(AdminRoomPageDto {
        items,
        next_cursor: cursor_str(resp.get("next_batch")),
    })
}

/// Destroy a room (destroyRoom): `purge:true` removes its history; `block:false` leaves the id
/// reusable. Server-side the admin must be authorized; a non-admin gets Forbidden.
#[tauri::command]
pub async fn destroy_room(state: State<'_, AppState>, room_id: String) -> Result<(), AppError> {
    let client = state.require_client().await?;
    let path = format!("/v1/rooms/{}", urlencoding(&room_id));
    admin_request(
        &client,
        Method::DELETE,
        &path,
        &[],
        Some(json!({ "block": false, "purge": true })),
    )
    .await?;
    Ok(())
}

/// A Synapse pagination token (`next_token` / `next_batch`) → the string cursor the contract uses.
fn cursor_str(token: Option<&Value>) -> Option<String> {
    match token {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

/// Minimal path-segment percent-encoding for a `@user:host` / `!room:host` id (encodes the few
/// chars that would break the URL path — `:` `@` `/` `!` `#`), so ids embed safely.
fn urlencoding(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            ':' => "%3A".to_string(),
            '@' => "%40".to_string(),
            '/' => "%2F".to_string(),
            '!' => "%21".to_string(),
            '#' => "%23".to_string(),
            other => other.to_string(),
        })
        .collect()
}

fn admin_user_from_json(u: &Value) -> AdminUserDto {
    AdminUserDto {
        user_id: u
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        display_name: u
            .get("displayname")
            .and_then(Value::as_str)
            .map(String::from),
        is_server_admin: u.get("admin").and_then(Value::as_bool).unwrap_or(false),
        deactivated: u
            .get("deactivated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

fn admin_room_from_json(r: &Value) -> AdminRoomDto {
    let encrypted = r
        .get("encryption")
        .and_then(Value::as_str)
        .is_some_and(|e| !e.is_empty());
    AdminRoomDto {
        room_id: r
            .get("room_id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        name: r.get("name").and_then(Value::as_str).map(String::from),
        joined_members: r.get("joined_members").and_then(Value::as_u64).unwrap_or(0),
        encrypted,
        is_public: r.get("public").and_then(Value::as_bool).unwrap_or(false),
        is_space: r.get("room_type").and_then(Value::as_str) == Some("m.space"),
        creator: r.get("creator").and_then(Value::as_str).map(String::from),
    }
}
