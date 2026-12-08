// matrix-sdk's sync future is deeply nested; evaluating its `Send` bound for
// `tokio::spawn` (bridge.rs) overflows the default trait-solver recursion depth.
#![recursion_limit = "256"]

//! Native (Tauri) shell for the AstroNote client.
//!
//! The React frontend is unchanged — Tauri hosts it in a webview and the TS
//! `TauriDataLayer` calls the `#[tauri::command]`s below (which drive
//! `matrix-rust-sdk`) instead of matrix-js-sdk. Reusable pieces every command
//! leans on: [`state::AppState`] (the shared client + `require_client` guard),
//! [`error::AppError`] (the SDK-error → contract-code mapping), [`dto`] (serde
//! DTO mirrors + conversions), and [`bridge`] (the sync-stream → Tauri-event
//! forwarder). See `docs/tauri-spike.md`.

mod bridge;
mod commands;
mod crypto;
mod dto;
mod error;
mod state;

use state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .setup(|app| {
            // Anti-flash failsafe: the main window is created hidden (`visible: false`) and the
            // frontend reveals it once painted (`show_main_window`). If the frontend wedges before
            // that call, show the window anyway after a grace period — an invisible, unkillable-
            // by-click app is worse than a flash.
            use tauri::Manager;
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                if let Some(window) = app_handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(true) {
                        let _ = window.show();
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::show_main_window,
            commands::register_account,
            commands::login_password,
            commands::current_session,
            commands::logout,
            commands::list_rooms,
            commands::get_room,
            commands::join_room,
            commands::leave_room,
            commands::create_room,
            commands::invite_user,
            commands::mark_read,
            commands::get_typing,
            commands::set_typing,
            commands::get_timeline,
            commands::send_message,
            commands::bootstrap_encryption,
            commands::change_recovery_passphrase,
            commands::restore_encryption,
            commands::get_encryption_state,
            commands::is_server_admin,
            commands::list_spaces,
            commands::list_invites,
            commands::redact_event,
            commands::add_reaction,
            commands::remove_reaction,
            commands::edit_message,
            commands::get_power_levels,
            commands::list_board_events,
            commands::put_board_event,
            commands::boards_enabled,
            commands::enable_boards,
            commands::can_enable_boards,
            commands::mint_board_sync_ticket,
            commands::mint_design_ticket,
            commands::board_sync_url,
            commands::get_global_account_data,
            commands::set_global_account_data,
            commands::list_board_thumbnails,
            commands::put_board_thumbnail,
            commands::list_board_comments,
            commands::load_older_board_comments,
            commands::send_board_comment,
            commands::list_members,
            commands::get_membership,
            commands::resolve_media,
            commands::upload_media,
            commands::set_power_level,
            commands::set_invite_power_level,
            commands::kick_member,
            commands::ban_member,
            commands::unban_member,
            commands::set_display_name,
            commands::update_room,
            commands::add_room_to_space,
            commands::remove_room_from_space,
            commands::get_space_tree,
            commands::get_space_rooms,
            commands::list_banned_members,
            commands::create_space,
            commands::create_dm,
            commands::enable_room_encryption,
            commands::search_public_rooms,
            commands::search_public_spaces,
            commands::search_users,
            commands::get_read_marker,
            commands::set_profile_avatar,
            commands::set_room_avatar,
            commands::list_own_devices,
            commands::sign_out_device,
            commands::sign_out_other_devices,
            commands::discover_homeserver,
            commands::search,
            commands::list_users,
            commands::create_user,
            commands::update_admin_user,
            commands::deactivate_user,
            commands::reset_user_password,
            commands::list_all_rooms,
            commands::destroy_room,
            commands::login_sso_start,
            commands::login_sso_complete,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the AstroNote Tauri application");
}
