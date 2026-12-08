// The spawned `client.sync(...)` future overflows the default trait-solver recursion depth when
// checked for `Send` (same reason the app sets this in src-tauri/src/lib.rs).
#![recursion_limit = "512"]
// space_pl_probe — reproduce + verify the fix for the native "power levels: Local cache doesn't
// contain all necessary data" error when creating a space, against a real Synapse.
//
//   HS=http://127.0.0.1:8008 cargo run --bin space_pl_probe
//
// It (1) creates a space, (2) reads power_levels IMMEDIATELY (the racy read the UI does to gate
// "add room" — often Err(InsufficientData) before sync delivers the state), (3) retries the read
// the way the fix does (dto::power_levels_synced) and expects it to resolve, and (4) links a
// landing channel (restricted join rule + m.space.child) on the fresh space to confirm that path
// works too. PASS only if the retry resolves and the landing-channel sends succeed.
use anyhow::Result;
use matrix_sdk::config::SyncSettings;
use matrix_sdk::Client;

#[tokio::main]
async fn main() -> Result<()> {
    let hs = std::env::var("HS").unwrap_or_else(|_| "http://localhost:8008".into());
    let user = format!("plprobe{}", std::process::id());
    let dir = std::env::temp_dir().join(format!("chat-plprobe-{}", std::process::id()));
    let client = Client::builder()
        .homeserver_url(&hs)
        .sqlite_store(&dir, Some("plprobe-pass"))
        .build()
        .await?;

    {
        use matrix_sdk::ruma::api::client::account::register;
        use matrix_sdk::ruma::api::client::uiaa;
        let mut reg = register::v3::Request::new();
        reg.username = Some(user.clone());
        reg.password = Some("plprobePass1!".to_owned());
        reg.auth = Some(uiaa::AuthData::Dummy(uiaa::Dummy::new()));
        client.matrix_auth().register(reg).await?;
    }
    println!("[plprobe] registered + logged in as {user}");

    client.event_cache().subscribe()?;
    client.sync_once(SyncSettings::default()).await?;

    // A continuous background sync — exactly what the app's spawn_sync provides, and what the retry
    // relies on to deliver the new room's state into the local store.
    let sync_client = client.clone();
    let sync = tokio::spawn(async move {
        let _ = sync_client.sync(SyncSettings::default()).await;
    });

    // Create a space (creation_content.type = Space), mirroring create_space.
    let space = {
        use matrix_sdk::ruma::api::client::room::create_room::v3::{
            CreationContent, Request, RoomPreset,
        };
        use matrix_sdk::ruma::api::client::room::Visibility;
        use matrix_sdk::ruma::room::RoomType;
        use matrix_sdk::ruma::serde::Raw;
        let mut req = Request::new();
        req.name = Some("PL Probe Space".to_owned());
        req.visibility = Visibility::Private;
        req.preset = Some(RoomPreset::PrivateChat);
        let mut creation = CreationContent::new();
        creation.room_type = Some(RoomType::Space);
        req.creation_content = Some(Raw::new(&creation)?);
        client.create_room(req).await?
    };
    println!("[plprobe] created space {}", space.room_id());

    // (2) The immediate read the UI does — demonstrates the race (timing-dependent).
    match space.power_levels().await {
        Ok(_) => println!("[plprobe] immediate power_levels: OK (sync already caught up this run)"),
        Err(e) => println!("[plprobe] immediate power_levels: Err — {e}"),
    }

    // (3) The fix: bounded retry until sync delivers the state.
    let mut resolved_after = None;
    let mut first_err = None;
    for i in 0..15 {
        match space.power_levels().await {
            Ok(_) => {
                resolved_after = Some(i);
                break;
            }
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e.to_string());
                }
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
        }
    }

    // (4) Landing channel: child room + restricted join rule + suggested m.space.child link.
    let landing_ok = {
        use matrix_sdk::ruma::api::client::room::create_room::v3::{Request, RoomPreset};
        use matrix_sdk::ruma::api::client::room::Visibility;
        use matrix_sdk::ruma::events::room::join_rules::{
            AllowRule, JoinRule, Restricted, RoomJoinRulesEventContent,
        };
        use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
        let mut req = Request::new();
        req.name = Some("PL Probe Space".to_owned());
        req.visibility = Visibility::Private;
        req.preset = Some(RoomPreset::PrivateChat);
        let child = client.create_room(req).await?;
        let allow = vec![AllowRule::room_membership(space.room_id().to_owned())];
        let jr = child
            .send_state_event(RoomJoinRulesEventContent::new(JoinRule::Restricted(
                Restricted::new(allow),
            )))
            .await;
        let via = child
            .room_id()
            .server_name()
            .map(|s| s.to_owned())
            .map(|s| vec![s])
            .unwrap_or_default();
        let mut sc = SpaceChildEventContent::new(via);
        sc.suggested = true;
        let link = space.send_state_event_for_key(child.room_id(), sc).await;
        let ok = jr.is_ok() && link.is_ok();
        println!(
            "[plprobe] landing child {}: join_rules={:?}, space_child_link={:?}",
            child.room_id(),
            jr.map(|_| ()).map_err(|e| e.to_string()),
            link.map(|_| ()).map_err(|e| e.to_string()),
        );
        ok
    };

    sync.abort();

    match resolved_after {
        Some(n) => println!(
            "[plprobe] power_levels resolved after {n} retr{} (first error: {})",
            if n == 1 { "y" } else { "ies" },
            first_err.as_deref().unwrap_or("none — no race this run"),
        ),
        None => println!("[plprobe] power_levels NEVER resolved (first error: {first_err:?})"),
    }

    let pass = resolved_after.is_some() && landing_ok;
    println!("[plprobe] {}", if pass { "PASS" } else { "FAIL" });
    std::process::exit(if pass { 0 } else { 1 });
}
