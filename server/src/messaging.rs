//! Message delivery. The server is a relay and a queue: it accepts one
//! ciphertext per recipient device, stores each until that device confirms
//! receipt, and pushes it over the device's WebSocket if one is open.
//!
//! As in Wire, the sender encrypts separately for every device of the
//! recipient and for their own other devices. The server checks that list
//! against the devices it knows. If it is out of date the message is refused
//! and the reply says which devices are missing or gone, so the client can fix
//! its sessions and send again.

use axum::{
    Json,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::time::Duration;
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};

use crate::auth::Session;
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::identity::{device_ids, load_user};
use crate::state::{AppState, Conn};
use crate::util::{check_id, now_ms};

/// Largest ciphertext for one device, base64 characters.
const MAX_CIPHERTEXT: usize = 256 * 1024;
const MAX_RECIPIENT_DEVICES: usize = 32;
pub const QUEUE_TTL_MS: u64 = 30 * 24 * 3_600_000;
const PAGE: usize = 200;

#[derive(Serialize, Deserialize, Clone)]
pub struct Envelope {
    pub id: String,
    pub from_user: String,
    pub from_device: String,
    pub ct: String,
    pub ts: u64,
}

#[derive(Deserialize)]
pub struct SendReq {
    /// The other user in the conversation.
    pub peer: String,
    /// user id -> device id -> ciphertext
    pub recipients: HashMap<String, HashMap<String, String>>,
}

pub fn send(st: &AppState, session: &Session, req: SendReq) -> ApiResult<Value> {
    let did = session.device()?;
    check_id(&req.peer)?;
    let mut total = 0usize;
    for (uid, devices) in &req.recipients {
        check_id(uid)?;
        for (device, ct) in devices {
            check_id(device)?;
            if ct.len() > MAX_CIPHERTEXT {
                return Err(ApiError::TooLarge);
            }
            total += 1;
        }
    }
    if total > MAX_RECIPIENT_DEVICES {
        return Err(ApiError::bad("too many recipient devices"));
    }

    let (id, ts) = st.next_id();
    let deliveries = st.tx(|tx| {
        crate::auth::require_current(tx, session)?;
        if load_user(tx, &req.peer)?.is_none() {
            return Err(ApiError::NotFound);
        }
        // Who must receive this: every device of the peer, and every other
        // device of the sender.
        let mut expected: BTreeMap<&str, BTreeSet<String>> = BTreeMap::new();
        expected
            .entry(req.peer.as_str())
            .or_default()
            .extend(device_ids(tx, &req.peer)?);
        expected
            .entry(session.uid.as_str())
            .or_default()
            .extend(device_ids(tx, &session.uid)?);
        if let Some(own) = expected.get_mut(session.uid.as_str()) {
            own.remove(did);
        }

        let mut missing = serde_json::Map::new();
        for (uid, devices) in &expected {
            let given = req.recipients.get(*uid);
            let absent: Vec<&String> = devices
                .iter()
                .filter(|d| !given.is_some_and(|g| g.contains_key(*d)))
                .collect();
            if !absent.is_empty() {
                missing.insert((*uid).to_string(), json!(absent));
            }
        }
        let mut deleted = serde_json::Map::new();
        for (uid, devices) in &req.recipients {
            let known = expected.get(uid.as_str());
            let gone: Vec<&String> = devices
                .keys()
                .filter(|d| !known.is_some_and(|k| k.contains(*d)))
                .collect();
            if !gone.is_empty() {
                deleted.insert(uid.clone(), json!(gone));
            }
        }
        if !missing.is_empty() || !deleted.is_empty() {
            return Err(ApiError::Mismatch(
                json!({ "missing": missing, "deleted": deleted }),
            ));
        }

        let mut out = Vec::with_capacity(total);
        for devices in req.recipients.values() {
            for (device, ct) in devices {
                let envelope = Envelope {
                    id: id.clone(),
                    from_user: session.uid.clone(),
                    from_device: did.to_string(),
                    ct: ct.clone(),
                    ts,
                };
                tx.put_json(&format!("mq/{device}/{id}"), &envelope)?;
                out.push((device.clone(), envelope));
            }
        }
        Ok(out)
    })?;

    // Stored first, pushed second: a device that is offline, or whose socket
    // drops right now, finds the message in its queue when it reconnects.
    for (device, envelope) in deliveries {
        st.push(&device, &json!({ "t": "msg", "env": envelope }));
    }
    Ok(json!({ "id": id, "ts": ts }))
}

pub async fn send_http(
    State(st): State<AppState>,
    session: Session,
    ApiJson(req): ApiJson<SendReq>,
) -> ApiResult<Json<Value>> {
    send(&st, &session, req).map(Json)
}

// ------------------------------------------------------------- WebSocket

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum ClientMsg {
    /// First frame on every connection. The token is not put in the URL,
    /// where it would end up in logs.
    Auth { token: String },
    /// These envelopes were decrypted and stored; drop them from the queue.
    Ack { ids: Vec<String> },
    Send {
        rid: u64,
        peer: String,
        recipients: HashMap<String, HashMap<String, String>>,
    },
    Ping {
        #[serde(default)]
        n: u64,
    },
}

fn text(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

pub async fn ws_handler(ws: WebSocketUpgrade, State(st): State<AppState>) -> Response {
    ws.max_message_size(2 << 20)
        .on_upgrade(move |socket| run(socket, st))
}

async fn run(socket: WebSocket, st: AppState) {
    let (mut sink, mut stream) = socket.split();

    let hello = tokio::time::timeout(Duration::from_secs(10), stream.next()).await;
    let session = match hello {
        Ok(Some(Ok(Message::Text(frame)))) => match serde_json::from_str(frame.as_str()) {
            Ok(ClientMsg::Auth { token }) => st.session_for(&token),
            _ => Err(ApiError::Unauthorized),
        },
        _ => Err(ApiError::Unauthorized),
    };
    let (session, did) = match session {
        Ok(s) if !s.operator && s.did.is_some() => {
            let did = s.did.clone().unwrap_or_default();
            (s, did)
        }
        other => {
            let err = other.err().unwrap_or(ApiError::Unauthorized);
            let mut reply = err.to_json();
            reply["t"] = json!("error");
            let _ = sink.send(text(reply)).await;
            let _ = sink.close().await;
            return;
        }
    };

    // All writes go through one channel so pushes from other requests and
    // replies from this loop cannot interleave inside a frame.
    let (out, mut outbox) = unbounded_channel::<Message>();
    let conn_id = st.next_conn_id();
    if let Some(previous) = st.conns.insert(
        did.clone(),
        Conn {
            id: conn_id,
            uid: session.uid.clone(),
            tx: out.clone(),
        },
    ) {
        let _ = previous.tx.send(text(json!({ "t": "replaced" })));
        let _ = previous.tx.send(Message::Close(None));
    }
    let writer = tokio::spawn(async move {
        while let Some(frame) = outbox.recv().await {
            let closing = matches!(frame, Message::Close(_));
            if sink.send(frame).await.is_err() || closing {
                break;
            }
        }
        let _ = sink.close().await;
    });

    let prekeys = st.tx(|tx| tx.count(&format!("id/opk/{did}/"))).unwrap_or(0);
    let _ = out.send(text(
        json!({ "t": "ready", "device": did, "time": now_ms(), "prekeys": prekeys }),
    ));
    if let Err(e) = drain(&st, &did, &out) {
        let mut reply = e.to_json();
        reply["t"] = json!("error");
        let _ = out.send(text(reply));
    }

    while let Some(Ok(frame)) = stream.next().await {
        let frame = match frame {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
        // A revoked or expired session ends the connection.
        if st.session_for_hash(&session.hash).is_none() {
            break;
        }
        match serde_json::from_str::<ClientMsg>(frame.as_str()) {
            Ok(ClientMsg::Ack { ids }) => {
                let _ = st.tx(|tx| {
                    for id in ids.iter().take(1000) {
                        if id.len() <= 24 && id.bytes().all(|c| c.is_ascii_digit()) {
                            tx.del(&format!("mq/{did}/{id}"))?;
                        }
                    }
                    Ok(())
                });
            }
            Ok(ClientMsg::Send {
                rid,
                peer,
                recipients,
            }) => {
                let mut reply = match send(&st, &session, SendReq { peer, recipients }) {
                    Ok(mut ok) => {
                        ok["t"] = json!("sent");
                        ok
                    }
                    Err(e) => {
                        let mut err = e.to_json();
                        err["t"] = json!("failed");
                        err
                    }
                };
                reply["rid"] = json!(rid);
                let _ = out.send(text(reply));
            }
            Ok(ClientMsg::Ping { n }) => {
                let _ = out.send(text(json!({ "t": "pong", "n": n, "time": now_ms() })));
            }
            Ok(ClientMsg::Auth { .. }) => {}
            Err(e) => {
                // Say so, rather than leaving the client waiting for an answer.
                let _ = out.send(text(
                    json!({ "t": "invalid", "message": format!("unreadable frame: {e}") }),
                ));
            }
        }
    }

    st.conns.remove_if(&did, |_, conn| conn.id == conn_id);
    let _ = out.send(Message::Close(None));
    let _ = writer.await;
}

/// Send everything waiting in this device's queue, oldest first.
fn drain(st: &AppState, did: &str, out: &UnboundedSender<Message>) -> ApiResult<()> {
    let prefix = format!("mq/{did}/");
    let cutoff = now_ms().saturating_sub(QUEUE_TTL_MS);
    let mut after: Option<String> = None;
    loop {
        let page: Vec<(String, Envelope)> =
            st.tx(|tx| tx.list_json(&prefix, after.as_deref(), PAGE))?;
        let fetched = page.len();
        after = page.last().map(|(key, _)| key.clone());
        let items: Vec<Envelope> = page
            .into_iter()
            .map(|(_, e)| e)
            .filter(|e| e.ts >= cutoff)
            .collect();
        if !items.is_empty() {
            let _ = out.send(text(json!({ "t": "batch", "items": items })));
        }
        if fetched < PAGE {
            break;
        }
    }
    let _ = out.send(text(json!({ "t": "synced" })));
    Ok(())
}

/// Delete queued messages older than the retention period.
pub fn sweep_expired(st: &AppState) -> ApiResult<usize> {
    let cutoff = now_ms().saturating_sub(QUEUE_TTL_MS);
    st.tx(|tx| {
        let mut removed = 0;
        for key in tx.keys("mq/")? {
            // mq/<device>/<13-digit milliseconds><6-digit counter>
            let ts = key
                .rsplit('/')
                .next()
                .and_then(|id| id.get(..13))
                .and_then(|ms| ms.parse::<u64>().ok());
            if ts.is_some_and(|ts| ts < cutoff) {
                tx.del(&key)?;
                removed += 1;
            }
        }
        Ok(removed)
    })
}
