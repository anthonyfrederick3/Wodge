// Reproduces the native room-picture pipeline against a real Synapse: upload media → set
// m.room.avatar → sync → does `Room::avatar_url()` (the RoomDto.avatar_mxc source) see it? → can
// `get_media_content` (the resolve_media command's call) fetch those bytes? Isolates whether the
// "room pictures don't load on native" bug is in the DTO source or the media resolve.
//
//   cargo run --bin avatar_probe    # HS / MX_USER / MX_PW override the defaults
use anyhow::Result;
use matrix_sdk::config::SyncSettings;
use matrix_sdk::media::{MediaFormat, MediaRequestParameters};
use matrix_sdk::ruma::api::client::room::create_room::v3::Request as CreateRoomRequest;
use matrix_sdk::ruma::events::room::avatar::RoomAvatarEventContent;
use matrix_sdk::ruma::events::room::MediaSource;
use matrix_sdk::Client;

#[tokio::main]
async fn main() -> Result<()> {
    let hs = std::env::var("HS").unwrap_or_else(|_| "http://localhost:8008".into());
    let user = std::env::var("MX_USER").unwrap_or_else(|_| "spike".into());
    let pw = std::env::var("MX_PW").unwrap_or_else(|_| "spikepass".into());
    let client = Client::builder().homeserver_url(&hs).build().await?;
    client.matrix_auth().login_username(&user, &pw).await?;
    println!("[probe] logged in as {user}");

    // A room + a 1x1 PNG avatar.
    let room = client.create_room(CreateRoomRequest::new()).await?;
    println!("[probe] created {}", room.room_id());
    let png: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    let upload = client.media().upload(&mime::IMAGE_PNG, png.to_vec(), None).await?;
    let mxc = upload.content_uri.clone();
    println!("[probe] uploaded avatar → {mxc}");
    let mut avatar = RoomAvatarEventContent::new();
    avatar.url = Some(mxc.clone());
    room.send_state_event(avatar).await?;
    println!("[probe] m.room.avatar set");

    // Sync (lazy, like the app) then read back what room_to_dto reads.
    client
        .sync_once(crate::spike_lazy())
        .await?;
    let refreshed = client.get_room(room.room_id()).expect("room known");
    println!(
        "[probe] Room::avatar_url() after sync = {:?}   <-- RoomDto.avatar_mxc source",
        refreshed.avatar_url().map(|u| u.to_string())
    );

    // The resolve_media call, verbatim.
    let request = MediaRequestParameters {
        source: MediaSource::Plain(mxc),
        format: MediaFormat::File,
    };
    match client.media().get_media_content(&request, false).await {
        Ok(bytes) => println!("[probe] get_media_content OK ({} bytes) <-- resolve_media path", bytes.len()),
        Err(e) => println!("[probe] get_media_content FAILED: {e}"),
    }

    let _ = room.leave().await;
    let _ = refreshed.forget().await;
    Ok(())
}

/// The app's lazy sync settings (member-lazy filter), mirrored.
fn spike_lazy() -> SyncSettings {
    use matrix_sdk::ruma::api::client::filter::FilterDefinition;
    use matrix_sdk::ruma::api::client::sync::sync_events;
    let filter = sync_events::v3::Filter::FilterDefinition(FilterDefinition::with_lazy_loading());
    SyncSettings::default().filter(filter)
}
