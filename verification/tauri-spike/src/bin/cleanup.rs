// One-off cleanup: the verification spike (src/main.rs) used to create a fresh room on every run,
// so a demo account it's been signed in as accumulates hundreds of empty rooms — which makes the
// native app's stay-signed-in restore slow (it eager-loads every room). This leaves + forgets the
// rooms that look like spike cruft: DEFAULT rooms (no name), not a space, not a DM.
//
// SAFE BY DEFAULT — it's a DRY RUN that only LISTS what it would remove. Set CLEANUP_CONFIRM=1 to
// actually leave + forget them. Review the list first.
//
//   cargo run --bin cleanup                     # dry run: list candidates
//   CLEANUP_CONFIRM=1 cargo run --bin cleanup   # actually remove them
//   HS=... MX_USER=... MX_PW=... cargo run --bin cleanup   # override the account
use anyhow::Result;
use matrix_sdk::ruma::api::client::filter::FilterDefinition;
use matrix_sdk::ruma::api::client::sync::sync_events;
use matrix_sdk::{config::SyncSettings, Client};

#[tokio::main]
async fn main() -> Result<()> {
    let hs = env("HS", "http://localhost:8008");
    let user = env("MX_USER", "spike");
    let pw = env("MX_PW", "spikepass");
    let confirm = std::env::var("CLEANUP_CONFIRM").is_ok();

    println!("[cleanup] connecting to {hs} as {user}");
    let client = Client::builder().homeserver_url(&hs).build().await?;
    client.matrix_auth().login_username(&user, &pw).await?;
    // Lazy sync so the room summaries (member counts) populate — shown below to help judge.
    let filter = sync_events::v3::Filter::FilterDefinition(FilterDefinition::with_lazy_loading());
    client
        .sync_once(SyncSettings::default().filter(filter))
        .await?;

    let rooms = client.joined_rooms();
    let mut targets = Vec::new();
    let mut kept = Vec::new();
    for room in &rooms {
        // Spike cruft signature: a default UNNAMED room (CreateRoomRequest::new()), a DM (the spike
        // has no real DMs), or a room the spike named — it renames its test room "Spike Renamed"
        // and its space "Spike Space", so any name containing "spike" is ours. Anything else is
        // KEPT and listed so you can eyeball whether it's real.
        // "it-*" names come from the WEB integration-test suites (also throwaway).
        let looks_spike = match room.name() {
            None => true,
            Some(name) => {
                let lower = name.to_lowercase();
                lower.contains("spike") || lower.starts_with("it-")
            }
        } || room.is_direct().await.unwrap_or(false);
        if looks_spike {
            targets.push(room.clone());
        } else {
            kept.push(room.clone());
        }
    }

    println!(
        "[cleanup] {} joined rooms — {} look like spike cruft, {} KEPT",
        rooms.len(),
        targets.len(),
        kept.len()
    );
    println!("[cleanup] KEPT (named, non-spike, non-DM — review these are really yours):");
    for room in &kept {
        println!("    KEEP {}  name={:?}", room.room_id(), room.name());
    }

    if !confirm {
        println!(
            "[cleanup] DRY RUN — nothing removed. Review the list above, then re-run with \
             CLEANUP_CONFIRM=1 to leave + forget these {} rooms.",
            targets.len()
        );
        return Ok(());
    }

    let mut removed = 0u32;
    for room in &targets {
        match room.leave().await {
            Ok(()) => {
                let _ = room.forget().await; // best-effort: drop it from the room list too
                removed += 1;
            }
            Err(e) => println!("    leave {} failed: {e}", room.room_id()),
        }
    }
    println!(
        "[cleanup] left + forgot {removed}/{} spike rooms.",
        targets.len()
    );
    Ok(())
}

fn env(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}
