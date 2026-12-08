use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::Duration;
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};

use crate::dto::{Delivery, Sent, ServerMsg};
use crate::error::{ApiError, ApiResult};
use crate::rooms::Item;
use crate::state::{AppState, Conn};
use crate::util::now_ms;

pub const QUEUE_TTL_MS: u64 = 90 * 24 * 3_600_000;
const DEDUPE_TTL_MS: u64 = 7 * 24 * 3_600_000;
const PAGE: usize = 200;
const MAX_WATCHED: usize = 32;

#[derive(Serialize, Deserialize, Clone)]
pub struct Envelope {
    pub id: String,
    pub room: String,
    pub from_user: String,
    pub from_device: String,
    pub ct: String,
    pub ts: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum ClientMsg {
    Auth {
        token: String,
    },
    Ack {
        ids: Vec<String>,
    },
    Signal {
        room: String,
        doc: Option<String>,
        ct: String,
    },
    Watch {
        room: String,
        doc: String,
        on: bool,
    },
    Ping {
        #[serde(default)]
        n: u64,
    },
}

fn text(msg: ServerMsg) -> Message {
    Message::Text(msg.text().into())
}

pub async fn ws_handler(ws: WebSocketUpgrade, State(st): State<AppState>) -> Response {
    ws.max_message_size(256 << 10)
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
            let _ = sink
                .send(text(ServerMsg::Error { error: err.body() }))
                .await;
            let _ = sink.close().await;
            return;
        }
    };

    let (out, mut outbox) = unbounded_channel::<Message>();
    let conn_id = st.next_conn_id();
    if let Some(previous) = st.conns.insert(
        did.clone(),
        Conn {
            id: conn_id,
            uid: session.uid.clone(),
            tx: out.clone(),
            watching: Mutex::new(HashSet::new()),
        },
    ) {
        let _ = previous.tx.send(text(ServerMsg::Replaced));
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
    let _ = out.send(text(ServerMsg::Ready {
        device: did.clone(),
        time: now_ms(),
        prekeys,
    }));
    if let Err(e) = drain(&st, &did, &out) {
        let _ = out.send(text(ServerMsg::Error { error: e.body() }));
    }

    while let Some(Ok(frame)) = stream.next().await {
        let frame = match frame {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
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
            Ok(ClientMsg::Signal { room, doc, ct }) => {
                if st.limiter.hit(&format!("signal:{did}"), 2400, 60_000) {
                    let _ = crate::rooms::signal(&st, &session, &room, doc, ct);
                }
            }
            Ok(ClientMsg::Watch { room, doc, on }) => {
                let allowed = !on
                    || st
                        .tx(|tx| crate::docs::watchable(tx, &room, &doc, &session.uid))
                        .is_ok();
                if let Some(conn) = st.conns.get(&did).filter(|c| c.id == conn_id) {
                    let mut watching = conn.watching.lock();
                    if !on {
                        watching.remove(&doc);
                    } else if allowed && watching.len() < MAX_WATCHED {
                        watching.insert(doc);
                    }
                }
            }
            Ok(ClientMsg::Ping { n }) => {
                let _ = out.send(text(ServerMsg::Pong { n, time: now_ms() }));
            }
            Ok(ClientMsg::Auth { .. }) => {}
            Err(e) => {
                let _ = out.send(text(ServerMsg::Invalid {
                    message: format!("unreadable frame: {e}"),
                }));
            }
        }
    }

    st.conns.remove_if(&did, |_, conn| conn.id == conn_id);
    let _ = out.send(Message::Close(None));
    let _ = writer.await;
}

fn drain(st: &AppState, did: &str, out: &UnboundedSender<Message>) -> ApiResult<()> {
    let prefix = format!("mq/{did}/");
    let cutoff = now_ms().saturating_sub(QUEUE_TTL_MS);
    let mut after: Option<String> = None;
    loop {
        let (fetched, last, items) = st.tx(|tx| {
            let page: Vec<(String, Envelope)> = tx.list_json(&prefix, after.as_deref(), PAGE)?;
            let fetched = page.len();
            let last = page.last().map(|(key, _)| key.clone());
            let mut items = Vec::with_capacity(fetched);
            for (_, env) in page {
                if env.ts >= cutoff {
                    let item: Option<Item> =
                        tx.get_json(&format!("rm/t/{}/{}", env.room, env.id))?;
                    items.push(Delivery { env, item });
                }
            }
            Ok((fetched, last, items))
        })?;
        after = last;
        if !items.is_empty() {
            let _ = out.send(text(ServerMsg::Batch { items }));
        }
        if fetched < PAGE {
            break;
        }
    }
    let _ = out.send(text(ServerMsg::Synced));
    Ok(())
}

pub fn sweep_expired(st: &AppState) -> ApiResult<usize> {
    let cutoff = now_ms().saturating_sub(QUEUE_TTL_MS);
    st.tx(|tx| {
        let mut removed = 0;
        for key in tx.keys("mq/")? {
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
        let cutoff = now_ms().saturating_sub(DEDUPE_TTL_MS);
        for (key, sent) in tx.list_json::<Sent>("rm/mid/", None, usize::MAX >> 1)? {
            if sent.ts < cutoff {
                tx.del(&key)?;
            }
        }
        Ok(removed)
    })
}
