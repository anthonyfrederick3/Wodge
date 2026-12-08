// Tauri/matrix-rust-sdk spike — the "risky part" of the mobile milestone, verified
// headless: does matrix-sdk compile natively and actually drive login + a write
// (create_room) + sync + a read (list rooms) against a real Synapse? This is the
// slice a #[tauri::command] layer would wrap; proving it here de-risks the port.
//
// Run against the throwaway Synapse from ../README.md (a `spike` user registered):
//   cargo run    # HS / MX_USER / MX_PW override the defaults below
use anyhow::Result;
use matrix_sdk::room::MessagesOptions;
use matrix_sdk::ruma::api::client::account::register;
use matrix_sdk::ruma::api::client::receipt::create_receipt;
use matrix_sdk::ruma::api::client::room::create_room::v3::{
    Request as CreateRoomRequest, RoomPreset,
};
use matrix_sdk::ruma::api::client::uiaa;
use matrix_sdk::ruma::events::receipt::ReceiptThread;
use matrix_sdk::ruma::events::room::encryption::RoomEncryptionEventContent;
use matrix_sdk::ruma::events::room::message::{MessageType, RoomMessageEventContent};
use matrix_sdk::ruma::events::InitialStateEvent;
use matrix_sdk::ruma::events::{
    AnySyncMessageLikeEvent, AnySyncTimelineEvent, SyncMessageLikeEvent,
};
use matrix_sdk::ruma::{EventEncryptionAlgorithm, RoomOrAliasId, UserId};
use matrix_sdk::{config::SyncSettings, Client};

#[tokio::main]
async fn main() -> Result<()> {
    let hs = env("HS", "http://localhost:8008");
    let user = env("MX_USER", "spike");
    let pw = env("MX_PW", "spikepass");

    println!("[spike] connecting to {hs} as {user}");
    // Persistent (sqlite) crypto store — the same store login_password builds. Unique
    // dir per run so a stale store can't skew the "did it write?" check below.
    let store_dir = std::env::temp_dir().join(format!("chat-spike-crypto-{}", std::process::id()));
    let client = Client::builder()
        .homeserver_url(&hs)
        .sqlite_store(&store_dir, Some("spike-store-passphrase"))
        .build()
        .await?;

    // AUTH
    client
        .matrix_auth()
        .login_username(&user, &pw)
        .initial_device_display_name("tauri-spike")
        .await?;
    println!(
        "[spike] logged in: user_id={:?} device_id={:?}",
        client.user_id(),
        client.device_id()
    );

    // EVENT CACHE — subscribe BEFORE syncing so it processes every sync response. This is what
    // should populate latest_event_timestamp + num_unread (empty on a basic sync loop).
    client.event_cache().subscribe()?;
    println!("[spike] event_cache: subscribed");

    // SYNC first — load the account's EXISTING rooms so we can snapshot them and, at the end, clean
    // up ONLY the rooms THIS run creates (never a pre-existing one). The spike uses a fresh store
    // per run, so this first sync pulls the account's full joined-room list from the server.
    println!("[spike] syncing once…");
    client.sync_once(SyncSettings::default()).await?;
    let existing_before: std::collections::HashSet<_> = client
        .joined_rooms()
        .iter()
        .map(|r| r.room_id().to_owned())
        .collect();
    // Also snapshot INVITED rooms — the listInvites test has client2 invite this account, so a run
    // leaves a pending invite behind unless we reject the new ones at the end too (audit-5 P3).
    let invited_before: std::collections::HashSet<_> = client
        .invited_rooms()
        .iter()
        .map(|r| r.room_id().to_owned())
        .collect();

    // WRITE — create a room so the read below is non-empty.
    let created = client.create_room(CreateRoomRequest::new()).await?;
    println!("[spike] created room {}", created.room_id());

    // READ — list joined rooms (the listRooms contract shape).
    let rooms = client.joined_rooms();
    println!("[spike] joined_rooms = {}", rooms.len());
    for r in &rooms {
        let name = r
            .display_name()
            .await
            .map(|n| n.to_string())
            .unwrap_or_else(|_| "<unknown>".into());
        println!("        {}  name={name:?}", r.room_id());
    }

    // ── Room-lifecycle slice: exercise the exact matrix-sdk operations the new
    //    #[tauri::command]s wrap (invite / send + read-receipt / leave / join) LIVE,
    //    so the commands are proven against a real Synapse, not just type-checked. ──
    let server = client
        .user_id()
        .expect("logged in")
        .server_name()
        .to_owned();
    let user2 = env("MX_USER2", "probe_reg_test");

    // invite_user command → Room::invite_user_by_id
    match UserId::parse(format!("@{user2}:{server}")) {
        Ok(uid) => match created.invite_user_by_id(&uid).await {
            Ok(()) => println!("[spike] invited {uid}"),
            Err(e) => println!("[spike] invite skipped ({e})"),
        },
        Err(e) => println!("[spike] invite skipped (bad user id: {e})"),
    }

    // mark_read command → Room::send_single_receipt (needs a real event id, so send one)
    let sent = created
        .send(RoomMessageEventContent::text_plain("spike hello"))
        .await?;
    let event_id = sent.response.event_id;
    println!("[spike] sent event {event_id}");
    created
        .send_single_receipt(
            create_receipt::v3::ReceiptType::Read,
            ReceiptThread::Unthreaded,
            event_id.clone(),
        )
        .await?;
    println!("[spike] marked read up to {event_id}");

    // Timeline actions (add_reaction / edit_message / redact_event) — the new
    // #[tauri::command]s, driven LIVE so they're proven against a real Synapse.
    {
        use matrix_sdk::ruma::events::reaction::ReactionEventContent;
        use matrix_sdk::ruma::events::relation::Annotation;
        use matrix_sdk::ruma::events::room::message::ReplacementMetadata;
        created
            .send(ReactionEventContent::new(Annotation::new(
                event_id.clone(),
                "👍".to_owned(),
            )))
            .await?;
        println!("[spike] add_reaction: reacted 👍 to {event_id}");
        let edited = created
            .send(
                RoomMessageEventContent::text_plain("spike hello (edited)")
                    .make_replacement(ReplacementMetadata::new(event_id.clone(), None)),
            )
            .await?;
        println!(
            "[spike] edit_message: sent edit {}",
            edited.response.event_id
        );
        let to_redact = created
            .send(RoomMessageEventContent::text_plain("delete me"))
            .await?
            .response
            .event_id;
        created
            .redact(&to_redact, Some("spike redact"), None)
            .await?;
        println!("[spike] redact_event: redacted {to_redact}");
    }

    // remove_reaction command → room.relations + redact this user's matching reaction. The block
    // above reacted 👍 to event_id; find + redact it, then confirm none of my 👍 remain.
    {
        use matrix_sdk::room::RelationsOptions;
        use matrix_sdk::ruma::events::{
            AnySyncMessageLikeEvent, AnySyncTimelineEvent, SyncMessageLikeEvent,
        };
        let me = client.user_id().expect("logged in").to_owned();
        let mut redacted = 0;
        let rel = created
            .relations(event_id.clone(), RelationsOptions::default())
            .await?;
        for te in rel.chunk {
            if let Ok(AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::Reaction(
                SyncMessageLikeEvent::Original(r),
            ))) = te.raw().deserialize()
            {
                if r.sender == me
                    && r.content.relates_to.event_id == event_id
                    && r.content.relates_to.key == "👍"
                {
                    created.redact(&r.event_id, None, None).await?;
                    redacted += 1;
                }
            }
        }
        let after = created
            .relations(event_id.clone(), RelationsOptions::default())
            .await?;
        let remaining = after
            .chunk
            .iter()
            .filter(|te| {
                matches!(
                    te.raw().deserialize(),
                    Ok(AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::Reaction(
                        SyncMessageLikeEvent::Original(r),
                    ))) if r.sender == me && r.content.relates_to.key == "👍"
                )
            })
            .count();
        println!(
            "[spike] remove_reaction: redacted {redacted} of my 👍; remaining={remaining} (expect 0)"
        );
    }

    // get_power_levels command → Room::power_levels + power_levels_to_dto. The room creator
    // gets PL 100, so own_level must be 100 (proves for_user + the mapping against real data).
    {
        use matrix_sdk::ruma::events::room::power_levels::UserPowerLevel;
        let pl = created.power_levels().await?;
        let own = client.user_id().expect("logged in");
        let own_level = match pl.for_user(own) {
            UserPowerLevel::Int(i) => i64::from(i),
            UserPowerLevel::Infinite => i64::MAX,
            _ => -1,
        };
        println!(
            "[spike] power_levels: creator own_level={own_level} (expect 100), redact={}",
            i64::from(pl.redact)
        );
    }

    // list_members command → Room::members(JOIN) + member_to_dto. The creator is the sole
    // joined member at PL 100 → role "admin".
    {
        use matrix_sdk::ruma::events::room::power_levels::UserPowerLevel;
        use matrix_sdk::RoomMemberships;
        let members = created.members(RoomMemberships::JOIN).await?;
        let creator_pl = members
            .iter()
            .find(|m| Some(m.user_id()) == client.user_id())
            .map(|m| match m.power_level() {
                UserPowerLevel::Int(i) => i64::from(i),
                _ => -1,
            })
            .unwrap_or(-2);
        println!(
            "[spike] list_members: {} joined; creator power={creator_pl} (expect 100 → role admin)",
            members.len()
        );
    }

    // update_room command → Room::set_name / set_room_topic. Rename + set a topic, then sync and
    // read the name back.
    {
        created.set_name("Spike Renamed".to_string()).await?;
        created.set_room_topic("spike topic").await?;
        client.sync_once(SyncSettings::default()).await?;
        let name = created
            .display_name()
            .await
            .map(|n| n.to_string())
            .unwrap_or_default();
        println!("[spike] update_room: name now {name:?} (expect \"Spike Renamed\")");
    }

    // Space-child commands → send_state_event_for_key(m.space.child). Create a space, add the
    // `created` room to it (suggested), then tombstone the child (remove).
    {
        use matrix_sdk::ruma::api::client::room::create_room::v3::CreationContent;
        use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
        use matrix_sdk::ruma::room::RoomType;
        use matrix_sdk::ruma::serde::Raw;
        let mut creation = CreationContent::new();
        creation.room_type = Some(RoomType::Space);
        let mut space_req = CreateRoomRequest::new();
        space_req.creation_content = Some(Raw::new(&creation).expect("serialize creation content"));
        let space = client.create_room(space_req).await?;
        let child = created.room_id();
        let via = vec![client
            .user_id()
            .expect("logged in")
            .server_name()
            .to_owned()];
        let mut cc = SpaceChildEventContent::new(via);
        cc.suggested = true;
        space.send_state_event_for_key(child, cc).await?;
        println!(
            "[spike] add_room_to_space: {child} → space {} OK",
            space.room_id()
        );
        // get_space_tree child-read: sync, then count active (non-tombstoned) m.space.child.
        client.sync_once(SyncSettings::default()).await?;
        let child_events = space
            .get_state_events_static::<SpaceChildEventContent>()
            .await?;
        let active = child_events
            .iter()
            .filter_map(|r| r.deserialize().ok())
            .filter(|e| {
                e.as_sync()
                    .and_then(|s| s.as_original())
                    .is_some_and(|o| !o.content.via.is_empty())
            })
            .count();
        println!("[spike] get_space_tree: space has {active} active child(ren) (expect 1)");
        // get_space_rooms: the room-hierarchy API. Space + its child; the space is filtered out.
        {
            use matrix_sdk::ruma::api::client::space::get_hierarchy;
            use matrix_sdk::ruma::UInt;
            let mut req = get_hierarchy::v1::Request::new(space.room_id().to_owned());
            req.max_depth = UInt::new(1);
            let resp = client.send(req).await?;
            let children = resp
                .rooms
                .iter()
                .filter(|r| r.summary.room_id != space.room_id())
                .count();
            println!(
                "[spike] get_space_rooms: hierarchy returned {children} child room(s) (expect 1)"
            );
        }
        space
            .send_state_event_for_key(child, SpaceChildEventContent::new(vec![]))
            .await?;
        println!("[spike] remove_room_from_space: {child} removed OK");
    }

    // set_display_name command → Account::set_display_name (own global profile).
    {
        client
            .account()
            .set_display_name(Some("Spike Tester"))
            .await?;
        let dn = client.account().get_display_name().await?;
        println!("[spike] set_display_name: now {dn:?} (expect Some(\"Spike Tester\"))");
    }

    // Member moderation commands → update_power_levels / ban_user / unban_user on the invited
    // user2. Best-effort (skip-on-error) — they exercise the exact SDK calls the commands wrap.
    if let Ok(uid) = UserId::parse(format!("@{user2}:{server}")) {
        use matrix_sdk::ruma::Int;
        match created
            .update_power_levels(vec![(uid.as_ref(), Int::from(50))])
            .await
        {
            Ok(_) => println!("[spike] set_power_level: {uid} → 50 OK"),
            Err(e) => println!("[spike] set_power_level skipped ({e})"),
        }
        match created.ban_user(&uid, Some("spike test")).await {
            Ok(()) => println!("[spike] ban_user {uid} OK"),
            Err(e) => println!("[spike] ban_user skipped ({e})"),
        }
        // list_banned_members: BAN-membership query. Sync first so the just-sent ban lands in the
        // local member store (the same read list_members uses).
        client.sync_once(SyncSettings::default()).await.ok();
        if let Ok(banned) = created.members(matrix_sdk::RoomMemberships::BAN).await {
            println!(
                "[spike] list_banned_members: {} banned (expect >= 1)",
                banned.len()
            );
        }
        match created.unban_user(&uid, None).await {
            Ok(()) => println!("[spike] unban_user {uid} OK"),
            Err(e) => println!("[spike] unban_user skipped ({e})"),
        }

        // create_dm: start a DM with user2 (is_direct + invite + TrustedPrivateChat).
        {
            use matrix_sdk::ruma::api::client::room::create_room::v3::{Request, RoomPreset};
            let mut req = Request::new();
            req.is_direct = true;
            req.invite = vec![uid.clone()];
            req.preset = Some(RoomPreset::TrustedPrivateChat);
            match client.create_room(req).await {
                Ok(dm) => println!(
                    "[spike] create_dm: DM room {} is_direct={:?}",
                    dm.room_id(),
                    dm.is_direct().await
                ),
                Err(e) => println!("[spike] create_dm skipped ({e})"),
            }
        }
    }

    // enable_room_encryption command → Room::enable_encryption. Fresh room → enable → sync → check.
    {
        let room = client.create_room(CreateRoomRequest::new()).await?;
        room.enable_encryption().await?;
        client.sync_once(SyncSettings::default()).await?;
        println!(
            "[spike] enable_room_encryption: encrypted={} (expect true)",
            room.encryption_state().is_encrypted()
        );
    }

    // search_public_rooms command → public_rooms_filtered. Query the directory (may be empty if
    // the server restricts publication — the call itself is what we're proving).
    {
        use matrix_sdk::ruma::api::client::directory::get_public_rooms_filtered::v3::Request;
        use matrix_sdk::ruma::directory::{Filter, RoomTypeFilter};
        let mut filter = Filter::new();
        filter.room_types = vec![RoomTypeFilter::Default];
        let mut req = Request::new();
        req.filter = filter;
        let resp = client.public_rooms_filtered(req).await?;
        println!(
            "[spike] search_public_rooms: directory returned {} room(s)",
            resp.chunk.len()
        );
    }

    // get_read_marker command → Room::load_user_receipt. We sent a read receipt on event_id
    // earlier; sync + read it back.
    {
        use matrix_sdk::ruma::events::receipt::{ReceiptThread, ReceiptType};
        client.sync_once(SyncSettings::default()).await?;
        let own = client.user_id().expect("logged in");
        let marker = created
            .load_user_receipt(ReceiptType::Read, ReceiptThread::Unthreaded, own)
            .await?
            .map(|(e, _)| e.to_string());
        println!("[spike] get_read_marker: {marker:?} (expect Some)");
    }

    // set_profile_avatar / set_room_avatar commands → Account/Room::upload_avatar (upload + set).
    {
        let data = b"fake-avatar-bytes".to_vec();
        client
            .account()
            .upload_avatar(&mime::IMAGE_PNG, data.clone())
            .await?;
        // SessionDto.from_client reads get_avatar_url for avatarMxc — confirm it's set now.
        let avatar = client.account().get_avatar_url().await?;
        println!(
            "[spike] set_profile_avatar: uploaded {} bytes; avatar_url={} (expect Some → SessionDto.avatarMxc)",
            data.len(),
            avatar.is_some()
        );
        created
            .upload_avatar(&mime::IMAGE_PNG, data.clone(), None)
            .await?;
        println!("[spike] set_room_avatar: uploaded {} bytes OK", data.len());
    }

    // Regression guard for the room-list member-count bug: with LAZY loading (what login_password +
    // spawn_sync now use), Synapse sends each room's summary joined_member_count — the only source
    // for Room::joined_members_count(). A default (non-lazy) sync leaves it 0. Verified on a fresh
    // client whose FIRST (full) sync is lazy, so every room gets a count.
    {
        use matrix_sdk::ruma::api::client::filter::FilterDefinition;
        use matrix_sdk::ruma::api::client::sync::sync_events;
        let fresh = Client::builder().homeserver_url(&hs).build().await?;
        fresh
            .matrix_auth()
            .login_username(&user, &pw)
            .initial_device_display_name("tauri-spike-lazy")
            .await?;
        fresh.event_cache().subscribe()?;
        let filter =
            sync_events::v3::Filter::FilterDefinition(FilterDefinition::with_lazy_loading());
        fresh
            .sync_once(SyncSettings::default().filter(filter))
            .await?;
        let counted = fresh
            .joined_rooms()
            .iter()
            .filter(|r| r.joined_members_count() > 0)
            .count();
        println!(
            "[spike] lazy member-count: {}/{} joined rooms report a non-zero count",
            counted,
            fresh.joined_rooms().len()
        );
    }

    // is_server_admin / list_users commands → raw reqwest to the Synapse Admin API with the login
    // token. Proves the admin plumbing reaches a real Synapse (200 if admin, 403 if not — both
    // are a valid probe result, and the command maps 403 → the "no console" false).
    {
        let token = client.access_token().expect("logged in");
        let base = client
            .homeserver()
            .as_str()
            .trim_end_matches('/')
            .to_string();
        let resp = reqwest::Client::new()
            .get(format!("{base}/_synapse/admin/v2/users?from=0&limit=1"))
            .bearer_auth(token)
            .send()
            .await;
        match resp {
            Ok(r) => {
                let status = r.status();
                let n = r
                    .json::<serde_json::Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("total").and_then(|t| t.as_u64()));
                println!(
                    "[spike] admin (list_users): status={status} is_admin={} total_users={n:?}",
                    status.is_success()
                );
            }
            Err(e) => println!("[spike] admin probe failed ({e})"),
        }
        // Write path (create/deactivate/reset/destroy share one helper): probe a POST with a JSON
        // body reaches Synapse — 403 for a non-admin proves the verb + body plumbing, not just GET.
        let token2 = client.access_token().expect("logged in");
        let write = reqwest::Client::new()
            .post(format!(
                "{base}/_synapse/admin/v1/reset_password/@nobody:example"
            ))
            .bearer_auth(token2)
            .json(&serde_json::json!({ "new_password": "x", "logout_devices": true }))
            .send()
            .await;
        match write {
            Ok(r) => println!("[spike] admin write (POST body): status={}", r.status()),
            Err(e) => println!("[spike] admin write probe failed ({e})"),
        }
    }

    // login_sso_start/complete → the loopback capture mechanism. Bind a 127.0.0.1 listener, spawn
    // the same accept+parse the command uses, then simulate the homeserver's redirect (a GET with
    // ?state=&loginToken=) and confirm the token is captured over the channel. (The token EXCHANGE
    // is a standard matrix-sdk login_token call — verified by inspection; the dev Synapse has no
    // SSO IdP to drive an end-to-end loginToken.)
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::{TcpListener, TcpStream};
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let (tx, rx) = tokio::sync::oneshot::channel::<(String, String)>();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let target = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");
                let mut state = String::new();
                let mut token = None;
                for pair in query.split('&') {
                    if let Some((k, v)) = pair.split_once('=') {
                        match k {
                            "state" => state = v.to_string(),
                            "loginToken" => token = Some(v.to_string()),
                            _ => {}
                        }
                    }
                }
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                    .await;
                if let Some(token) = token {
                    let _ = tx.send((state, token));
                }
            }
        });
        // Simulate the browser redirect to the loopback.
        let mut client_stream = TcpStream::connect(("127.0.0.1", port)).await?;
        client_stream
            .write_all(b"GET /callback?state=nonce123&loginToken=syt_fake_token HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await?;
        let mut discard = Vec::new();
        let _ = client_stream.read_to_end(&mut discard).await;
        let captured = tokio::time::timeout(std::time::Duration::from_secs(5), rx).await;
        match captured {
            Ok(Ok((state, token))) => {
                println!("[spike] sso loopback: captured state={state:?} loginToken={token:?}")
            }
            _ => println!("[spike] sso loopback: FAILED to capture"),
        }
    }

    // search command → client.send(search_events::Request). Search for a term we've sent.
    {
        use matrix_sdk::ruma::api::client::search::search_events::v3::{
            Categories, Criteria, Request,
        };
        let mut categories = Categories::new();
        categories.room_events = Some(Criteria::new("spike".to_owned()));
        let resp = client.send(Request::new(categories)).await;
        match resp {
            Ok(r) => println!(
                "[spike] search: 'spike' returned {} hit(s)",
                r.search_categories.room_events.results.len()
            ),
            Err(e) => println!("[spike] search skipped ({e})"),
        }
    }

    // discover_homeserver command → server_name_or_homeserver_url + get_login_types.
    {
        use matrix_sdk::ruma::api::client::session::get_login_types::v3::LoginType;
        let disco = Client::builder()
            .server_name_or_homeserver_url(&hs)
            .build()
            .await?;
        let flows = disco.matrix_auth().get_login_types().await?;
        let password = flows
            .flows
            .iter()
            .any(|f| matches!(f, LoginType::Password(_)));
        println!(
            "[spike] discover_homeserver: url={} password={password} ({} flow(s))",
            disco.homeserver(),
            flows.flows.len()
        );
    }

    // list_own_devices command → client.devices() + per-device cross-signing verdict. (The
    // sign-out commands delete real sessions via UIA, so they're verified by inspection, not run.)
    {
        let devices = client.devices().await?;
        let own = client.user_id().expect("logged in");
        let mut verdicts = 0;
        for d in &devices.devices {
            if let Ok(Some(_)) = client.encryption().get_device(own, &d.device_id).await {
                verdicts += 1;
            }
        }
        println!(
            "[spike] list_own_devices: {} device(s), {verdicts} with a crypto verdict; current={:?}",
            devices.devices.len(),
            client.device_id()
        );
    }

    // resolve_media command → Media::upload + get_media_content. Upload a tiny blob, resolve it
    // back with use_cache=false, and confirm the bytes round-trip against real Synapse.
    {
        use matrix_sdk::media::{MediaFormat, MediaRequestParameters};
        use matrix_sdk::ruma::events::room::MediaSource;
        let data = b"spike-media-bytes".to_vec();
        let uploaded = client
            .media()
            .upload(&mime::TEXT_PLAIN, data.clone(), None)
            .await?;
        let request = MediaRequestParameters {
            source: MediaSource::Plain(uploaded.content_uri.clone()),
            format: MediaFormat::File,
        };
        let bytes = client.media().get_media_content(&request, false).await?;
        println!(
            "[spike] resolve_media: uploaded {} bytes to {}, resolved {} bytes, match={}",
            data.len(),
            uploaded.content_uri,
            bytes.len(),
            bytes == data
        );
    }

    // get_room command → room_to_detail_dto: join rule / history visibility / canonical alias
    // read straight off room state.
    println!(
        "[spike] get_room: join_rule={:?} history_visibility={:?} canonical_alias={:?}",
        created.join_rule(),
        created.history_visibility_or_default(),
        created.canonical_alias()
    );

    // EVENT CACHE payoff: after a final sync (so the cache ingests the messages sent above),
    // latest_event_timestamp should now be Some — that's what un-stubs last_activity_ts in
    // room_to_dto. Compare against the pre-cache spike, which proved it stayed None.
    client.sync_once(SyncSettings::default()).await?;
    println!(
        "[spike] event_cache payoff: latest_event_timestamp={:?}  num_unread_messages={}",
        created.latest_event_timestamp(),
        created.num_unread_messages(),
    );

    // SESSION PERSIST/RESTORE (keychain stay-signed-in): take the session, restore it into a
    // FRESH client (as a relaunch would), and prove the token still works via /whoami — no
    // re-login. This is exactly what current_session's restore path does (minus the keychain I/O).
    {
        use matrix_sdk::store::RoomLoadSettings;
        let session = client
            .matrix_auth()
            .session()
            .expect("logged in → has a session");
        let store_dir =
            std::env::temp_dir().join(format!("chat-spike-restore-{}", std::process::id()));
        let client2 = Client::builder()
            .homeserver_url(&hs)
            .sqlite_store(&store_dir, Some("spike-restore-pass"))
            .build()
            .await?;
        client2
            .matrix_auth()
            .restore_session(session, RoomLoadSettings::default())
            .await?;
        let who = client2.whoami().await?;
        println!(
            "[spike] session_restore: fresh client restored + /whoami OK → user_id={} (no re-login)",
            who.user_id
        );
    }

    // matrix-sdk-ui Timeline: the aggregating timeline (edits FOLDED onto the original, reactions
    // GROUPED by key) — the unlock for get_timeline reactions/edit display. Verify against Synapse.
    {
        use matrix_sdk::ruma::events::reaction::ReactionEventContent;
        use matrix_sdk::ruma::events::relation::Annotation;
        use matrix_sdk_ui::timeline::RoomExt;
        // A fresh reaction to aggregate (the 👍 above was removed).
        created
            .send(ReactionEventContent::new(Annotation::new(
                event_id.clone(),
                "❤️".to_owned(),
            )))
            .await?;
        // Build the LIVE timeline first, then sync so the reaction aggregates into it (a reaction
        // sent just before a fresh timeline build can miss the first sync — mirrors why the real
        // get_timeline runs on a continuously-synced client).
        let timeline = created.timeline().await?;
        client.sync_once(SyncSettings::default()).await?;
        client.sync_once(SyncSettings::default()).await?;
        timeline.paginate_backwards(50).await?;
        let items = timeline.items().await;
        for item in &items {
            let Some(ev) = item.as_event() else { continue };
            if ev.event_id() != Some(&event_id) {
                continue;
            }
            let msg = ev.content().as_message();
            let reactions: Vec<String> = ev
                .content()
                .reactions()
                .map(|r| {
                    r.iter()
                        .map(|(k, senders)| format!("{k}×{}", senders.len()))
                        .collect()
                })
                .unwrap_or_default();
            println!(
                "[spike] ui_timeline: body={:?} is_edited={} reactions={:?} (expect edited body + ❤️×1)",
                msg.map(|m| m.body().to_owned()),
                msg.map(|m| m.is_edited()).unwrap_or(false),
                reactions,
            );
        }
    }

    // leave_room command → Room::leave (on a public room spike created).
    let mut public_req = CreateRoomRequest::new();
    public_req.preset = Some(RoomPreset::PublicChat);
    let public_room = client.create_room(public_req).await?;
    let public_id = public_room.room_id().to_owned();
    public_room.leave().await?;
    println!("[spike] left {public_id}");

    // join_room command → Client::join_room_by_id_or_alias. A valid join needs a room
    // that still has a member (a room whose only member left has no server to route
    // through), so a SECOND user creates a public room and spike joins it BY ID — the
    // id's domain is the via-server, and that server holds the creator.
    let pw2 = env("MX_PW2", "probe12345");
    let client2 = Client::builder().homeserver_url(&hs).build().await?;
    client2
        .matrix_auth()
        .login_username(&user2, &pw2)
        .initial_device_display_name("tauri-spike-2")
        .await?;
    let mut pub2 = CreateRoomRequest::new();
    pub2.preset = Some(RoomPreset::PublicChat);
    let room2_id = client2.create_room(pub2).await?.room_id().to_owned();
    let target = RoomOrAliasId::parse(room2_id.as_str())?;
    let via = target
        .server_name()
        .map(|s| vec![s.to_owned()])
        .unwrap_or_default();
    let joined = client.join_room_by_id_or_alias(&target, &via).await?;
    println!("[spike] joined {} (created by {user2})", joined.room_id());

    // create_room command's ENCRYPTION path: an m.room.encryption initial state event
    // must actually turn the room encrypted (silent no-encryption would be a leak).
    let mut enc_req = CreateRoomRequest::new();
    enc_req.name = Some("spike encrypted".into());
    enc_req.preset = Some(RoomPreset::PrivateChat);
    let enc = RoomEncryptionEventContent::new(EventEncryptionAlgorithm::MegolmV1AesSha2);
    enc_req.initial_state = vec![InitialStateEvent::with_empty_state_key(enc).to_raw_any()];
    let enc_room = client.create_room(enc_req).await?;
    println!(
        "[spike] created encrypted room {} — is_encrypted(pre-sync)={}",
        enc_room.room_id(),
        enc_room.encryption_state().is_encrypted()
    );
    client.sync_once(SyncSettings::default()).await?;
    let enc_after = client
        .get_room(enc_room.room_id())
        .map(|r| r.encryption_state().is_encrypted())
        .unwrap_or(false);
    println!("[spike] encrypted room is_encrypted(post-sync)={enc_after}");

    // get_timeline command → Room::messages (backward pagination) + the same event
    // deserialization event_to_dto does. Read back the "spike hello" we sent earlier.
    let mut msg_opts = MessagesOptions::backward();
    msg_opts.limit = 20u32.into();
    let page = created.messages(msg_opts).await?;
    let texts: Vec<String> = page
        .chunk
        .iter()
        .filter_map(|te| {
            let AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomMessage(
                SyncMessageLikeEvent::Original(e),
            )) = te.raw().deserialize().ok()?
            else {
                return None;
            };
            // Mirror event_to_dto: drop m.replace edits (they update the original, not a bubble).
            if matches!(
                e.content.relates_to,
                Some(matrix_sdk::ruma::events::room::message::Relation::Replacement(_))
            ) {
                return None;
            }
            match e.content.msgtype {
                MessageType::Text(t) => Some(t.body),
                _ => None,
            }
        })
        .collect();
    // Proof: the edit we sent ("spike hello (edited)") is DROPPED, not shown as a new bubble.
    println!(
        "[spike] edit-drop: edited-body present in timeline? {} (expect false)",
        texts.iter().any(|t| t.contains("(edited)"))
    );
    println!(
        "[spike] get_timeline: {} text msgs, prev_cursor={}, contains 'spike hello'={}",
        texts.len(),
        page.end.is_some(),
        texts.iter().any(|t| t == "spike hello")
    );

    // bootstrap_encryption: invisible E2EE setup for a FRESH account — the exact
    // ensure_account_encryption flow (register → cross-signing UIA → recovery().enable()).
    let fresh_user = format!("e2ee{}", std::process::id());
    let fresh_dir = std::env::temp_dir().join(format!("chat-e2ee-{}", std::process::id()));
    let fresh = Client::builder()
        .homeserver_url(&hs)
        .sqlite_store(&fresh_dir, Some("e2ee-store-pass"))
        .build()
        .await?;
    let mut reg = register::v3::Request::new();
    reg.username = Some(fresh_user.clone());
    reg.password = Some("e2eePass123!".to_owned());
    reg.auth = Some(uiaa::AuthData::Dummy(uiaa::Dummy::new())); // dev Synapse: open registration
    reg.initial_device_display_name = Some("e2ee-spike".to_owned());
    fresh.matrix_auth().register(reg).await?;
    fresh.sync_once(SyncSettings::default()).await?;
    if let Err(e) = fresh.encryption().bootstrap_cross_signing(None).await {
        let challenge = e.as_uiaa_response().expect("expected a UIA challenge");
        let mut pw = uiaa::Password::new(
            uiaa::UserIdentifier::Matrix(uiaa::MatrixUserIdentifier::new(fresh_user.clone())),
            "e2eePass123!".to_owned(),
        );
        pw.session = challenge.session.clone();
        fresh
            .encryption()
            .bootstrap_cross_signing(Some(uiaa::AuthData::Password(pw)))
            .await?;
    }
    let recovery_key = fresh.encryption().recovery().enable().await?;
    let complete = fresh
        .encryption()
        .cross_signing_status()
        .await
        .map(|s| s.is_complete())
        .unwrap_or(false);
    println!(
        "[spike] E2EE bootstrap (fresh {fresh_user}): cross_signing_complete={complete}, recovery_key_len={}",
        recovery_key.len()
    );

    // restore_encryption: a SECOND device for the same account recovers via the key —
    // it should go from NOT cross-signing-ready to ready (recovery().recover()).
    let dev2_dir = std::env::temp_dir().join(format!("chat-e2ee2-{}", std::process::id()));
    let dev2 = Client::builder()
        .homeserver_url(&hs)
        .sqlite_store(&dev2_dir, Some("dev2-store-pass"))
        .build()
        .await?;
    dev2.matrix_auth()
        .login_username(&fresh_user, "e2eePass123!")
        .initial_device_display_name("e2ee-spike-2")
        .await?;
    dev2.sync_once(SyncSettings::default()).await?;
    let ready = |c: &matrix_sdk::encryption::CrossSigningStatus| c.is_complete();
    let before = dev2
        .encryption()
        .cross_signing_status()
        .await
        .as_ref()
        .map(ready)
        .unwrap_or(false);
    dev2.encryption().recovery().recover(&recovery_key).await?;
    let after = dev2
        .encryption()
        .cross_signing_status()
        .await
        .as_ref()
        .map(ready)
        .unwrap_or(false);
    println!("[spike] restore (device 2): cross_signing ready before={before} after={after}");

    // session-restore (device reuse): a RELAUNCH reopens the SAME store and re-logs-in
    // REUSING the device id — same device, crypto intact, cross-signing still ready with
    // no re-bootstrap (the session isn't persisted; the device is). Drop dev1 first so
    // the sqlite store isn't held open by two clients.
    let dev1_id = fresh.device_id().expect("device id").to_string();
    drop(fresh);
    let relaunch = Client::builder()
        .homeserver_url(&hs)
        .sqlite_store(&fresh_dir, Some("e2ee-store-pass"))
        .build()
        .await?;
    relaunch
        .matrix_auth()
        .login_username(&fresh_user, "e2eePass123!")
        .device_id(&dev1_id)
        .initial_device_display_name("e2ee-spike")
        .await?;
    relaunch.sync_once(SyncSettings::default()).await?;
    let same_device = relaunch
        .device_id()
        .map(|d| d.as_str() == dev1_id)
        .unwrap_or(false);
    let still_ready = relaunch
        .encryption()
        .cross_signing_status()
        .await
        .as_ref()
        .map(ready)
        .unwrap_or(false);
    println!("[spike] session-restore (device reuse): same_device={same_device} cross_signing_ready={still_ready}");

    // ── listSpaces / listInvites / unread — the shell-mount DTO fields, on REAL data ──
    {
        use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
        use matrix_sdk::ruma::events::StateEventType;

        // listSpaces: a space with one child → childCount (via-filtered) + canManage.
        let mut space_req = CreateRoomRequest::new();
        space_req.name = Some("Spike Space".to_owned());
        let mut creation =
            matrix_sdk::ruma::api::client::room::create_room::v3::CreationContent::new();
        creation.room_type = Some(matrix_sdk::ruma::room::RoomType::Space);
        space_req.creation_content = Some(matrix_sdk::ruma::serde::Raw::new(&creation)?);
        let space = client.create_room(space_req).await?;
        let child =
            SpaceChildEventContent::new(vec![client.user_id().unwrap().server_name().to_owned()]);
        space
            .send_state_event_for_key(created.room_id(), child)
            .await?;
        client.sync_once(SyncSettings::default()).await?;
        let active = space
            .get_state_events_static::<SpaceChildEventContent>()
            .await?
            .iter()
            .filter_map(|r| r.deserialize().ok())
            .filter(|e| {
                e.as_sync()
                    .and_then(|s| s.as_original())
                    .is_some_and(|o| !o.content.via.is_empty())
            })
            .count();
        let can_manage = space
            .power_levels()
            .await
            .map(|pl| pl.user_can_send_state(space.own_user_id(), StateEventType::SpaceChild))
            .unwrap_or(false);
        println!("[spike] listSpaces: childCount={active} canManage={can_manage} (expect 1, true)");

        // listInvites: client2 invites `client`; the invite's inviter resolves.
        let inv_room = client2.create_room(CreateRoomRequest::new()).await?;
        inv_room
            .invite_user_by_id(client.user_id().unwrap())
            .await?;
        client.sync_once(SyncSettings::default()).await?;
        match client
            .invited_rooms()
            .iter()
            .find(|r| r.room_id() == inv_room.room_id())
        {
            Some(inv) => match inv.invite_details().await {
                Ok(d) => println!(
                    "[spike] listInvites: invites={} inviter_id={} (expect {})",
                    client.invited_rooms().len(),
                    d.inviter_id,
                    client2.user_id().unwrap()
                ),
                Err(e) => println!("[spike] listInvites: invite_details err {e}"),
            },
            None => println!("[spike] listInvites: invite not visible yet"),
        }

        // unread: client2 sends into the room `client` joined → unread + last-activity.
        // Sync a few times (a real app syncs continuously; single sync_once can race the send).
        if let Some(r2) = client2.get_room(&room2_id) {
            r2.send(RoomMessageEventContent::text_plain("unread probe"))
                .await?;
        }
        for _ in 0..5 {
            client.sync_once(SyncSettings::default()).await?;
            let cr2 = client.get_room(&room2_id);
            if cr2
                .as_ref()
                .map(|r| r.num_unread_messages() > 0)
                .unwrap_or(false)
                || cr2
                    .as_ref()
                    .and_then(|r| r.latest_event_timestamp())
                    .is_some()
            {
                break;
            }
        }
        if let Some(cr2) = client.get_room(&room2_id) {
            println!(
                "[spike] unread: num_unread_messages={} last_activity_ts={:?} (expect >0, Some)",
                cr2.num_unread_messages(),
                cr2.latest_event_timestamp()
            );
        }
    }

    // Persistent crypto store proof: the sqlite store was created + written on disk.
    let store_files = std::fs::read_dir(&store_dir)
        .map(|d| d.count())
        .unwrap_or(0);
    println!(
        "[spike] persistent crypto store: {store_files} files under {}",
        store_dir.display()
    );

    // Clean up after ourselves: leave + forget the rooms THIS run created, so repeated runs don't
    // accumulate hundreds of throwaway rooms (which bloats the demo account and slows the native
    // app's restore). Best-effort; a sync first so we see everything created above. Skip with
    // SPIKE_KEEP_ROOMS=1 if you want to inspect the created rooms afterward.
    if std::env::var("SPIKE_KEEP_ROOMS").is_err() {
        client.sync_once(SyncSettings::default()).await.ok();
        let mut removed = 0u32;
        // Leave rooms JOINED this run + reject invites RECEIVED this run — both by snapshot diff, so
        // a pre-existing room/invite is never touched (audit-5 P2/P3).
        for room in client.joined_rooms() {
            if !existing_before.contains(room.room_id()) && room.leave().await.is_ok() {
                let _ = room.forget().await;
                removed += 1;
            }
        }
        for room in client.invited_rooms() {
            if !invited_before.contains(room.room_id()) && room.leave().await.is_ok() {
                let _ = room.forget().await;
                removed += 1;
            }
        }
        // client2 is the dedicated probe account (MX_USER2, e.g. probe_reg_test) — it created the
        // public room this account joined + the invite room, and holds invites from this run. It's a
        // throwaway helper, so drop ALL of its rooms/invites so it doesn't accumulate either.
        client2.sync_once(SyncSettings::default()).await.ok();
        let mut removed2 = 0u32;
        for room in client2
            .joined_rooms()
            .into_iter()
            .chain(client2.invited_rooms())
        {
            if room.leave().await.is_ok() {
                let _ = room.forget().await;
                removed2 += 1;
            }
        }
        println!(
            "[spike] cleanup: left/rejected {removed} rooms for this account + {removed2} for the probe account (SPIKE_KEEP_ROOMS=1 to skip)"
        );
    }

    println!("[spike] OK — login + create + sync + list + invite + send + receipt + leave + join + encrypted-create + timeline-read + persistent-store ran natively.");
    Ok(())
}

fn env(k: &str, default: &str) -> String {
    std::env::var(k).unwrap_or_else(|_| default.to_string())
}
