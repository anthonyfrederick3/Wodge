//! API tests. They drive the real router in-process with a real barrier, an
//! in-memory database and a temporary chunk directory.

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode, header},
};
use ed25519_dalek::{Signer, SigningKey};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::state::AppState;
use crate::util::{b64, random_bytes, sha256, unb64};

struct Harness {
    app: Router,
    st: AppState,
    _dir: tempfile::TempDir,
}

impl Harness {
    fn sealed() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::for_tests(dir.path());
        Harness {
            app: crate::app(st.clone()),
            st,
            _dir: dir,
        }
    }

    async fn ready() -> (Self, Value) {
        let h = Self::sealed();
        let (status, init) = h
            .json("POST", "/v1/sys/init", None, json!({ "shares": 3, "threshold": 2 }))
            .await;
        assert_eq!(status, 200, "{init}");
        (h, init)
    }

    async fn send(&self, req: Request<Body>) -> (StatusCode, Vec<u8>) {
        let res = self.app.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let body = res.into_body().collect().await.unwrap().to_bytes().to_vec();
        (status, body)
    }

    fn request(method: &str, path: &str, token: Option<&str>) -> axum::http::request::Builder {
        let mut b = Request::builder().method(method).uri(path);
        if let Some(t) = token {
            b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        b
    }

    async fn json(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let req = Self::request(method, path, token)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let (status, raw) = self.send(req).await;
        (status, serde_json::from_slice(&raw).unwrap_or(Value::Null))
    }

    async fn get(&self, path: &str, token: Option<&str>) -> (StatusCode, Value) {
        let req = Self::request("GET", path, token).body(Body::empty()).unwrap();
        let (status, raw) = self.send(req).await;
        (status, serde_json::from_slice(&raw).unwrap_or(Value::Null))
    }
}

struct TestUser {
    #[allow(dead_code)]
    name: String,
    auth: SigningKey,
    recovery: SigningKey,
    account: SigningKey,
    token: String,
    uid: String,
    did: String,
}

fn key() -> SigningKey {
    SigningKey::from_bytes(&random_bytes::<32>())
}

fn device_id() -> String {
    format!("dev-{}", hex::encode(random_bytes::<6>()))
}

/// What a browser sends to register itself: device keys, a certificate from
/// the account key, a signed prekey and two one-time prekeys.
fn device_req(account: &SigningKey, id: &str) -> Value {
    let ik = key();
    let ik_dh = random_bytes::<32>();
    let mut msg = b"airlock-device-v1".to_vec();
    msg.extend(account.verifying_key().to_bytes());
    msg.extend(id.as_bytes());
    msg.extend(ik.verifying_key().to_bytes());
    msg.extend(ik_dh);
    let spk = random_bytes::<32>();
    let mut spk_msg = b"airlock-spk-v1".to_vec();
    spk_msg.extend(spk);
    json!({
        "id": id,
        "label": "Test browser",
        "ik_sign": b64(ik.verifying_key().to_bytes()),
        "ik_dh": b64(ik_dh),
        "cert": b64(account.sign(&msg).to_bytes()),
        "spk": { "id": 1, "key": b64(spk), "sig": b64(ik.sign(&spk_msg).to_bytes()) },
        "opks": [
            { "id": 1, "key": b64(random_bytes::<32>()) },
            { "id": 2, "key": b64(random_bytes::<32>()) },
        ],
    })
}

fn kdf() -> Value {
    json!({ "alg": "argon2id", "m": 65536, "t": 3, "p": 1, "salt": b64(random_bytes::<16>()) })
}

async fn register(h: &Harness, name: &str) -> TestUser {
    let (auth, recovery, account) = (key(), key(), key());
    let did = device_id();
    let (status, out) = h
        .json(
            "POST",
            "/v1/auth/register",
            None,
            json!({
                "username": name,
                "display_name": name.to_uppercase(),
                "kdf": kdf(),
                "auth_pub": b64(auth.verifying_key().to_bytes()),
                "wrapped_ak": b64([7u8; 72]),
                "recovery_auth_pub": b64(recovery.verifying_key().to_bytes()),
                "recovery_wrapped_ak": b64([8u8; 72]),
                "account_pub": b64(account.verifying_key().to_bytes()),
                "device": device_req(&account, &did),
            }),
        )
        .await;
    assert_eq!(status, 200, "{out}");
    TestUser {
        name: name.into(),
        auth,
        recovery,
        account,
        token: out["token"].as_str().unwrap().into(),
        uid: out["user"]["id"].as_str().unwrap().into(),
        did,
    }
}

async fn sign_in(
    h: &Harness,
    name: &str,
    signer: &SigningKey,
    method: &str,
    device: Option<&str>,
) -> (StatusCode, Value) {
    let (_, start) = h
        .json(
            "POST",
            "/v1/auth/start",
            None,
            json!({ "username": name, "method": method }),
        )
        .await;
    let challenge = start["challenge"].as_str().unwrap();
    let msg = format!("airlock-auth-v1\n{method}\n{name}\n{challenge}");
    h.json(
        "POST",
        "/v1/auth/finish",
        None,
        json!({
            "username": name,
            "method": method,
            "challenge": challenge,
            "signature": b64(signer.sign(msg.as_bytes()).to_bytes()),
            "device_id": device,
        }),
    )
    .await
}

#[tokio::test]
async fn a_sealed_server_answers_only_health_and_unseal() {
    let h = Harness::sealed();
    let (_, health) = h.get("/v1/sys/health", None).await;
    assert_eq!(health["initialized"], false);
    assert_eq!(health["sealed"], true);
    let (status, body) = h
        .json("POST", "/v1/auth/start", None, json!({ "username": "alice" }))
        .await;
    assert_eq!(status, 503);
    assert_eq!(body["error"], "sealed");

    let (_, init) = h
        .json("POST", "/v1/sys/init", None, json!({ "shares": 3, "threshold": 2 }))
        .await;
    let shares: Vec<String> = init["shares"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_string())
        .collect();
    assert_eq!(shares.len(), 3);
    let operator = init["operator_token"].as_str().unwrap();
    // Initialising twice is refused.
    let (status, _) = h.json("POST", "/v1/sys/init", None, json!({})).await;
    assert_eq!(status, 409);

    let alice = register(&h, "alice").await;
    let (status, _) = h.get("/v1/me", Some(&alice.token)).await;
    assert_eq!(status, 200);

    // Only the operator can seal.
    let (status, _) = h.json("POST", "/v1/sys/seal", Some(&alice.token), json!({})).await;
    assert_eq!(status, 403);
    let (status, _) = h.json("POST", "/v1/sys/seal", Some(operator), json!({})).await;
    assert_eq!(status, 200);

    // Sealed: a valid token gets nothing, and the token cache is gone.
    let (status, body) = h.get("/v1/me", Some(&alice.token)).await;
    assert_eq!(status, 503, "{body}");
    assert!(h.st.sessions.is_empty());

    let (_, step) = h
        .json("POST", "/v1/sys/unseal", None, json!({ "share": shares[2] }))
        .await;
    assert_eq!(step["sealed"], true);
    assert_eq!(step["progress"], 1);
    let (_, step) = h
        .json("POST", "/v1/sys/unseal", None, json!({ "share": shares[0] }))
        .await;
    assert_eq!(step["sealed"], false);

    // The same token works again: it was stored behind the barrier.
    let (status, me) = h.get("/v1/me", Some(&alice.token)).await;
    assert_eq!(status, 200);
    assert_eq!(me["user"]["username"], "alice");

    // Rotation adds a term and keeps old records readable.
    let (status, rotated) = h.json("POST", "/v1/sys/rotate", Some(operator), json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(rotated["term"], 2);
    let (status, _) = h.get("/v1/me", Some(&alice.token)).await;
    assert_eq!(status, 200);
    let (_, sys_audit) = h.get("/v1/sys/audit", Some(operator)).await;
    let kinds: Vec<String> = sys_audit["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            serde_json::from_str::<Value>(e["body"].as_str().unwrap()).unwrap()["kind"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    assert_eq!(kinds, ["initialized", "sealed", "unsealed", "keyring_rotated"]);
}

#[tokio::test]
async fn sign_in_proves_the_key_and_cannot_be_replayed() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice").await;

    // Usernames are unique, whatever the case.
    let (status, body) = h
        .json(
            "POST",
            "/v1/auth/register",
            None,
            json!({
                "username": "Alice", "display_name": "x", "kdf": kdf(),
                "auth_pub": b64([1u8; 32]), "wrapped_ak": b64([7u8; 72]),
                "recovery_auth_pub": b64([1u8; 32]), "recovery_wrapped_ak": b64([8u8; 72]),
                "account_pub": b64(alice.account.verifying_key().to_bytes()),
                "device": device_req(&alice.account, &device_id()),
            }),
        )
        .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"], "username_taken");

    // The right key signs in and gets the wrapped account key back.
    let (status, ok) = sign_in(&h, "alice", &alice.auth, "passphrase", Some(&alice.did)).await;
    assert_eq!(status, 200, "{ok}");
    assert_eq!(ok["wrapped_ak"], b64([7u8; 72]));
    assert_eq!(ok["device_id"], alice.did);

    // A different key does not.
    let (status, _) = sign_in(&h, "alice", &key(), "passphrase", None).await;
    assert_eq!(status, 401);
    // The passphrase key is not accepted for the recovery method.
    let (status, _) = sign_in(&h, "alice", &alice.auth, "recovery", None).await;
    assert_eq!(status, 401);

    // A captured sign-in request cannot be sent twice.
    let (_, start) = h
        .json("POST", "/v1/auth/start", None, json!({ "username": "alice" }))
        .await;
    let challenge = start["challenge"].as_str().unwrap();
    let msg = format!("airlock-auth-v1\npassphrase\nalice\n{challenge}");
    let finish = json!({
        "username": "alice",
        "challenge": challenge,
        "signature": b64(alice.auth.sign(msg.as_bytes()).to_bytes()),
    });
    let (first, _) = h.json("POST", "/v1/auth/finish", None, finish.clone()).await;
    let (second, _) = h.json("POST", "/v1/auth/finish", None, finish).await;
    assert_eq!((first, second), (StatusCode::OK, StatusCode::UNAUTHORIZED));

    // An unknown name gets the same kind of answer, with a stable decoy salt.
    let (s1, a) = h
        .json("POST", "/v1/auth/start", None, json!({ "username": "nobody" }))
        .await;
    let (_, b) = h
        .json("POST", "/v1/auth/start", None, json!({ "username": "nobody" }))
        .await;
    assert_eq!(s1, 200);
    assert_eq!(a["kdf"]["salt"], b["kdf"]["salt"]);
    assert_eq!(a["kdf"]["alg"], "argon2id");

    // Signing out ends the token.
    let token = ok["token"].as_str().unwrap();
    let (status, _) = h.json("POST", "/v1/auth/logout", Some(token), json!({})).await;
    assert_eq!(status, 200);
    let (status, _) = h.get("/v1/me", Some(token)).await;
    assert_eq!(status, 401);

    // Repeated wrong guesses are slowed down.
    let mut last = StatusCode::OK;
    for _ in 0..12 {
        last = sign_in(&h, "alice", &key(), "passphrase", None).await.0;
    }
    assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn recovery_and_passphrase_change() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice").await;

    // The recovery key signs in on a browser with no device yet.
    let (status, rec) = sign_in(&h, "alice", &alice.recovery, "recovery", None).await;
    assert_eq!(status, 200, "{rec}");
    assert_eq!(rec["wrapped_ak"], b64([8u8; 72]));
    assert_eq!(rec["device_id"], Value::Null);
    let fresh = rec["token"].as_str().unwrap();

    // A token without a device cannot send messages.
    let (status, _) = h
        .json(
            "POST",
            "/v1/messages",
            Some(fresh),
            json!({ "peer": alice.uid, "recipients": {} }),
        )
        .await;
    assert_eq!(status, 403);

    // Set a new passphrase: only keys change, and the old session is ended.
    let new_auth = key();
    let (status, out) = h
        .json(
            "POST",
            "/v1/auth/passphrase",
            Some(fresh),
            json!({
                "kdf": kdf(),
                "auth_pub": b64(new_auth.verifying_key().to_bytes()),
                "wrapped_ak": b64([9u8; 72]),
            }),
        )
        .await;
    assert_eq!(status, 200, "{out}");
    assert_eq!(out["signed_out"], 1);
    let (status, _) = h.get("/v1/me", Some(&alice.token)).await;
    assert_eq!(status, 401);
    let (status, _) = sign_in(&h, "alice", &alice.auth, "passphrase", None).await;
    assert_eq!(status, 401);
    let (status, ok) = sign_in(&h, "alice", &new_auth, "passphrase", Some(&alice.did)).await;
    assert_eq!(status, 200);
    assert_eq!(ok["wrapped_ak"], b64([9u8; 72]));

    // A token that is no longer fresh cannot change the passphrase.
    let token = ok["token"].as_str().unwrap().to_string();
    let hash = crate::auth::token_hash(&token);
    h.st.sessions.alter(&hash, |_, mut s| {
        s.issued -= crate::auth::FRESH_MS + 1;
        s
    });
    let (status, _) = h
        .json(
            "POST",
            "/v1/auth/passphrase",
            Some(&token),
            json!({ "kdf": kdf(), "auth_pub": b64([3u8; 32]), "wrapped_ak": b64([9u8; 72]) }),
        )
        .await;
    assert_eq!(status, 403);
}

#[tokio::test]
async fn vault_versions_check_and_set_and_trash() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice").await;
    let bob = register(&h, "bob").await;
    let t = Some(alice.token.as_str());
    let path = "/v1/vault/items/item-0001";

    let (status, v1) = h.json("PUT", path, t, json!({ "cas": 0, "data": b64(b"first") })).await;
    assert_eq!(status, 200, "{v1}");
    assert_eq!(v1["version"], 1);

    // A second "create" loses instead of overwriting.
    let (status, conflict) = h.json("PUT", path, t, json!({ "cas": 0, "data": b64(b"x") })).await;
    assert_eq!(status, 409);
    assert_eq!(conflict["error"], "version_conflict");
    assert_eq!(conflict["detail"]["current"], 1);

    let (_, v2) = h.json("PUT", path, t, json!({ "cas": 1, "data": b64(b"second") })).await;
    assert_eq!(v2["version"], 2);

    let (_, all) = h.get("/v1/vault/items?since=0", t).await;
    assert_eq!(all["items"].as_array().unwrap().len(), 1);
    assert_eq!(all["items"][0]["version"], 2);
    assert_eq!(all["items"][0]["data"], b64(b"second"));
    let rev = all["rev"].as_u64().unwrap();

    // Nothing changed since: an empty answer.
    let (_, none) = h.get(&format!("/v1/vault/items?since={rev}"), t).await;
    assert!(none["items"].as_array().unwrap().is_empty());

    // Old versions stay readable; only the last ten are kept.
    let (_, old) = h.get(&format!("{path}/versions/1"), t).await;
    assert_eq!(old["data"], b64(b"first"));
    for v in 2..12 {
        let (status, _) = h
            .json("PUT", path, t, json!({ "cas": v, "data": b64(format!("v{}", v + 1)) }))
            .await;
        assert_eq!(status, 200);
    }
    let (_, versions) = h.get(&format!("{path}/versions"), t).await;
    assert_eq!(versions["current"], 12);
    assert_eq!(versions["versions"].as_array().unwrap().len(), 10);
    assert_eq!(versions["versions"][0]["v"], 3);
    let (status, _) = h.get(&format!("{path}/versions/1"), t).await;
    assert_eq!(status, 404);

    // Another account sees nothing and cannot touch it.
    let (_, theirs) = h.get("/v1/vault/items", Some(&bob.token)).await;
    assert!(theirs["items"].as_array().unwrap().is_empty());
    let (status, _) = h.get(&format!("{path}/versions/12"), Some(&bob.token)).await;
    assert_eq!(status, 404);

    // Trash, restore, destroy.
    let (status, _) = h.json("DELETE", path, t, json!({})).await;
    assert_eq!(status, 200);
    let (_, trashed) = h.get(&format!("/v1/vault/items?since={rev}"), t).await;
    assert_eq!(trashed["items"][0]["deleted"], true);
    assert_eq!(trashed["items"][0]["data"], b64(b"v12"));
    let (status, _) = h.json("POST", &format!("{path}/undelete"), t, json!({})).await;
    assert_eq!(status, 200);
    let (status, _) = h.json("POST", &format!("{path}/destroy"), t, json!({})).await;
    assert_eq!(status, 200);
    let (_, gone) = h.get("/v1/vault/items", t).await;
    assert_eq!(gone["items"][0]["destroyed"], true);
    assert_eq!(gone["items"][0]["data"], Value::Null);
    let (status, body) = h.json("PUT", path, t, json!({ "cas": 12, "data": b64(b"z") })).await;
    assert_eq!(status, 409);
    assert_eq!(body["error"], "destroyed");
}

#[tokio::test]
async fn files_upload_in_any_order_and_download_by_capability() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice").await;
    let bob = register(&h, "bob").await;
    let t = Some(alice.token.as_str());
    let cap = random_bytes::<32>();

    let (status, created) = h
        .json(
            "POST",
            "/v1/files",
            t,
            json!({
                "meta": b64(b"encrypted manifest"),
                "wrapped_key": b64(b"wrapped"),
                "cap_hash": hex::encode(sha256(&cap)),
            }),
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let id = created["id"].as_str().unwrap().to_string();
    let chunk = |n: u32| format!("/v1/files/{id}/chunks/{n}");
    let put = |n: u32, token: &str, data: Vec<u8>| {
        Harness::request("PUT", &chunk(n), Some(token))
            .body(Body::from(data))
            .unwrap()
    };

    // Chunks arrive out of order; the upload is not complete until all are there.
    let second = vec![2u8; 3000];
    let first = vec![1u8; 5000];
    assert_eq!(h.send(put(1, &alice.token, second.clone())).await.0, 200);
    let (_, st) = h.get(&format!("/v1/files/{id}/status"), t).await;
    assert_eq!(st["present"], json!([1]));
    let (status, missing) = h
        .json("POST", &format!("/v1/files/{id}/complete"), t, json!({ "chunks": 2 }))
        .await;
    assert_eq!(status, 409);
    assert_eq!(missing["detail"]["present"], json!([1]));
    // Nobody else can add chunks to it.
    assert_eq!(h.send(put(0, &bob.token, first.clone())).await.0, 404);
    // Nor download it before it is complete.
    assert_eq!(h.send(Harness::request("GET", &chunk(1), t).body(Body::empty()).unwrap()).await.0, 404);

    assert_eq!(h.send(put(0, &alice.token, first.clone())).await.0, 200);
    // Re-sending a chunk is harmless.
    assert_eq!(h.send(put(0, &alice.token, first.clone())).await.0, 200);
    let (status, done) = h
        .json("POST", &format!("/v1/files/{id}/complete"), t, json!({ "chunks": 2 }))
        .await;
    assert_eq!(status, 200, "{done}");
    assert_eq!(done["state"], "ready");
    assert_eq!(done["stored"], 8000);
    assert_eq!(h.send(put(2, &alice.token, vec![0u8; 10])).await.0, 409);

    // The owner reads without a capability.
    let (status, got) = h
        .send(Harness::request("GET", &chunk(0), t).body(Body::empty()).unwrap())
        .await;
    assert_eq!((status, got), (StatusCode::OK, first.clone()));

    // Someone else needs the capability; a wrong one looks like a missing file.
    let as_bob = |cap: Option<&[u8]>| {
        let mut b = Harness::request("GET", &chunk(1), Some(&bob.token));
        if let Some(c) = cap {
            b = b.header("x-astronote-cap", b64(c));
        }
        b.body(Body::empty()).unwrap()
    };
    assert_eq!(h.send(as_bob(None)).await.0, 404);
    assert_eq!(h.send(as_bob(Some(&[0u8; 32]))).await.0, 404);
    let (status, got) = h.send(as_bob(Some(&cap))).await;
    assert_eq!((status, got), (StatusCode::OK, second.clone()));
    // And without signing in at all, nothing.
    let anon = |cap: &[u8]| {
        Harness::request("GET", &chunk(1), None)
            .header("x-astronote-cap", b64(cap))
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(h.send(anon(&cap)).await.0, 401);

    // Link sharing: once the owner switches it on, the capability is enough.
    let link = format!("/v1/files/{id}/link");
    assert_eq!(h.json("POST", &link, Some(&bob.token), json!({ "enabled": true })).await.0, 404);
    let (status, linked) = h.json("POST", &link, t, json!({ "enabled": true })).await;
    assert_eq!((status, linked["link"].as_bool()), (StatusCode::OK, Some(true)));
    let (status, got) = h.send(anon(&cap)).await;
    assert_eq!((status, got), (StatusCode::OK, second.clone()));
    assert_eq!(h.send(anon(&[0u8; 32])).await.0, 401);
    let meta_req = Harness::request("GET", &format!("/v1/files/{id}"), None)
        .header("x-astronote-cap", b64(cap))
        .body(Body::empty())
        .unwrap();
    let (status, raw) = h.send(meta_req).await;
    let meta: Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(status, 200);
    // A stranger never receives the owner's wrapped key.
    assert_eq!(meta["wrapped_key"], "");
    assert_eq!(meta["chunks"], 2);
    // Switching it off works at once.
    assert_eq!(h.json("POST", &link, t, json!({ "enabled": false })).await.0, 200);
    assert_eq!(h.send(anon(&cap)).await.0, 401);

    // Listing shows only the owner's files.
    let (_, mine) = h.get("/v1/files", t).await;
    assert_eq!(mine["files"].as_array().unwrap().len(), 1);
    let (_, theirs) = h.get("/v1/files", Some(&bob.token)).await;
    assert!(theirs["files"].as_array().unwrap().is_empty());

    // A transfer expires. Afterwards it is gone for everyone and swept from disk.
    let (_, sent) = h
        .json(
            "POST",
            "/v1/files",
            t,
            json!({ "meta": "", "cap_hash": hex::encode(sha256(&cap)), "scope": "transfer", "link": true }),
        )
        .await;
    let sent_id = sent["id"].as_str().unwrap().to_string();
    let sent_chunk = format!("/v1/files/{sent_id}/chunks/0");
    let req = Harness::request("PUT", &sent_chunk, t).body(Body::from(vec![9u8; 64])).unwrap();
    assert_eq!(h.send(req).await.0, 200);
    let (_, done) = h
        .json("POST", &format!("/v1/files/{sent_id}/complete"), t, json!({ "chunks": 1 }))
        .await;
    assert!(done["expires"].as_u64().unwrap() > crate::util::now_ms());
    let anon_sent = || {
        Harness::request("GET", &sent_chunk, None)
            .header("x-astronote-cap", b64(cap))
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(h.send(anon_sent()).await.0, 200);
    let (_, mine) = h.get("/v1/files", t).await;
    assert_eq!(mine["files"].as_array().unwrap().len(), 2);
    h.st.tx(|tx| {
        let path = format!("file/{}/{sent_id}", alice.uid);
        let mut rec: crate::files::FileRec = tx.get_json(&path)?.unwrap();
        rec.expires = 1;
        tx.put_json(&path, &rec)
    })
    .unwrap();
    assert_eq!(h.send(anon_sent()).await.0, 401);
    assert_eq!(h.send(Harness::request("GET", &sent_chunk, t).body(Body::empty()).unwrap()).await.0, 404);
    let (_, mine) = h.get("/v1/files", t).await;
    assert_eq!(mine["files"].as_array().unwrap().len(), 1);
    assert_eq!(crate::files::sweep_stale_uploads(&h.st).await.unwrap(), 1);
    assert!(!h.st.blobs.dir(&sent_id).exists());

    // Limits and odd ids.
    let (_, big) = h
        .json("POST", "/v1/files", t, json!({ "meta": "", "cap_hash": hex::encode(sha256(&cap)) }))
        .await;
    let big_id = big["id"].as_str().unwrap();
    let req = Harness::request("PUT", &format!("/v1/files/{big_id}/chunks/0"), t)
        .body(Body::from(vec![0u8; 1024 * 1024 + 1]))
        .unwrap();
    assert_eq!(h.send(req).await.0, 413);
    assert_eq!(h.get("/v1/files/..%2F..%2Fetc/status", t).await.0, 404);

    // Only the owner deletes; afterwards the chunks are gone from disk.
    assert_eq!(h.json("DELETE", &format!("/v1/files/{id}"), Some(&bob.token), json!({})).await.0, 404);
    assert_eq!(h.json("DELETE", &format!("/v1/files/{id}"), t, json!({})).await.0, 200);
    assert_eq!(h.send(as_bob(Some(&cap))).await.0, 404);
    assert!(!h.st.blobs.dir(&id).exists());
}

#[tokio::test]
async fn messages_need_every_device_and_wait_in_the_queue() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice").await;
    let bob = register(&h, "bob").await;

    // Bob signs in on a second browser and registers it as a device.
    let (_, signed) = sign_in(&h, "bob", &bob.auth, "passphrase", None).await;
    let unbound = signed["token"].as_str().unwrap().to_string();
    let bob2 = device_id();
    // A certificate from someone else's account key is refused.
    let (status, _) = h
        .json("POST", "/v1/devices", Some(&unbound), json!({ "device": device_req(&alice.account, &bob2) }))
        .await;
    assert_eq!(status, 400);
    let (status, added) = h
        .json("POST", "/v1/devices", Some(&unbound), json!({ "device": device_req(&bob.account, &bob2) }))
        .await;
    assert_eq!(status, 200, "{added}");
    let bob2_token = added["token"].as_str().unwrap().to_string();
    // The token used before registering is replaced.
    assert_eq!(h.get("/v1/me", Some(&unbound)).await.0, 401);

    let send = |recipients: Value| {
        h.json(
            "POST",
            "/v1/messages",
            Some(&alice.token),
            json!({ "peer": bob.uid, "recipients": recipients }),
        )
    };

    // Leaving out a device is refused, and the reply names it.
    let (status, body) = send(json!({ &bob.uid: { &bob.did: "Y3Q" } })).await;
    assert_eq!(status, 412);
    assert_eq!(body["detail"]["missing"][&bob.uid], json!([bob2]));
    // So is addressing a device that does not exist.
    let (status, body) = send(json!({ &bob.uid: { &bob.did: "Y3Q", &bob2: "Y3Q", "ghost-device": "Y3Q" } })).await;
    assert_eq!(status, 412);
    assert_eq!(body["detail"]["deleted"][&bob.uid], json!(["ghost-device"]));

    let (status, sent) = send(json!({ &bob.uid: { &bob.did: "Y3QtMQ", &bob2: "Y3QtMg" } })).await;
    assert_eq!(status, 200, "{sent}");
    let id = sent["id"].as_str().unwrap();
    let queued = |did: &str| {
        h.st.tx(|tx| tx.get_json::<crate::messaging::Envelope>(&format!("mq/{did}/{id}")))
            .unwrap()
    };
    assert_eq!(queued(&bob.did).unwrap().ct, "Y3QtMQ");
    let second = queued(&bob2).unwrap();
    assert_eq!(second.ct, "Y3QtMg");
    assert_eq!(second.from_user, alice.uid);
    assert_eq!(second.from_device, alice.did);

    // Prekey bundles: one one-time key per device per request, then none.
    let bundles_path = format!("/v1/users/{}/bundles", bob.uid);
    let fetch = || h.json("POST", &bundles_path, Some(&alice.token), json!({}));
    let (_, b1) = fetch().await;
    assert_eq!(b1["bundles"].as_array().unwrap().len(), 2);
    assert!(b1["bundles"][0]["opk"]["key"].is_string());
    let _ = fetch().await;
    let (_, b3) = fetch().await;
    assert_eq!(b3["bundles"][0]["opk"], Value::Null);
    assert!(b3["bundles"][0]["spk"]["key"].is_string());

    // Bob revokes the second browser: its token, keys and queue go.
    let (status, _) = h
        .json("DELETE", &format!("/v1/devices/{bob2}"), Some(&bob.token), json!({}))
        .await;
    assert_eq!(status, 200);
    assert_eq!(h.get("/v1/me", Some(&bob2_token)).await.0, 401);
    assert!(queued(&bob2).is_none());
    assert!(queued(&bob.did).is_some());
    let (status, body) = send(json!({ &bob.uid: { &bob.did: "Y3Q", &bob2: "Y3Q" } })).await;
    assert_eq!(status, 412);
    assert_eq!(body["detail"]["deleted"][&bob.uid], json!([bob2]));

    // Alice cannot revoke Bob's device.
    let (status, _) = h
        .json("DELETE", &format!("/v1/devices/{}", bob.did), Some(&alice.token), json!({}))
        .await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn forge_handoff_is_single_use_and_follows_wodge_revocation() {
    use crate::{
        auth,
        config::{Config, ForgeConfig},
        sys,
    };

    let dir = tempfile::tempdir().unwrap();
    let mut cfg = Config::for_tests(dir.path());
    cfg.forge = Some(ForgeConfig {
        app_origin: "https://app.example.com".into(),
        origin: "https://forge.example.com".into(),
        upstream: "127.0.0.1:3000".parse().unwrap(),
        token_file: dir.path().join("forge-token"),
    });
    let st = AppState::new(cfg).unwrap();
    let init = sys::initialize(&st, 1, 1, false).unwrap();
    let uid = "0123456789abcdef0123456789abcdef";
    let (token, _) = st
        .tx(|tx| auth::issue(tx, uid, Some("test-device"), false, "test", 60_000))
        .unwrap();
    let h = Harness {
        app: crate::app(st.clone()),
        st,
        _dir: dir,
    };

    let page = h
        .app
        .clone()
        .oneshot(
            Harness::request("GET", "/", None)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let csp = page.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    assert!(csp.contains("frame-ancestors 'none'"));
    assert!(csp.contains("frame-src https://forge.example.com"));

    let (status, _) = h
        .json(
            "POST",
            "/v1/forge/launch",
            init["operator_token"].as_str(),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = h
        .json("POST", "/v1/forge/launch", Some(&token), json!({}))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, room) = h
        .json("POST", "/v1/forge/rooms", Some(&token), json!({"repository": "review"}))
        .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let id = room["id"].as_str().unwrap();
    let (status, _) = h
        .json("POST", "/v1/forge/launch", Some(&token), json!({}))
        .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    crate::forge_rooms::acknowledge_for_test(&h.st, id);
    let (status, launch) = h
        .json("POST", "/v1/forge/launch", Some(&token), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(launch["origin"], "https://forge.example.com");
    let code = launch["code"].as_str().unwrap();

    let exchange = |origin: &str| {
        Harness::request("POST", "/v1/forge/gateway/exchange", None)
            .header(header::ORIGIN, origin)
            .header(header::HOST, "forge.example.com")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(Body::from(format!("code={code}")))
            .unwrap()
    };
    let check = |host: &str, cookie: &str| {
        Harness::request("GET", "/v1/forge/gateway/check", None)
            .header(header::HOST, host)
            .header(header::COOKIE, cookie)
            .header("X-WebAuth-User", "someone-else")
            .body(Body::empty())
            .unwrap()
    };

    let (status, _) = h.send(exchange("https://another.example.com")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let exchange_response = h
        .app
        .clone()
        .oneshot(exchange("https://app.example.com"))
        .await
        .unwrap();
    assert_eq!(exchange_response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        exchange_response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://app.example.com"
    );
    let cookie_header = exchange_response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap();
    assert!(cookie_header.contains("Secure; HttpOnly; SameSite=Strict; Path=/"));
    let cookie = cookie_header.split(';').next().unwrap();
    assert!(cookie.starts_with("__Host-wodge-forge="));
    assert!(!cookie.contains(code));
    assert!(!cookie.contains(&token));
    assert_eq!(
        h.send(exchange("https://app.example.com")).await.0,
        StatusCode::UNAUTHORIZED
    );

    let accepted = h
        .app
        .clone()
        .oneshot(check("forge.example.com", cookie))
        .await
        .unwrap();
    assert_eq!(accepted.status(), StatusCode::OK);
    assert_eq!(accepted.headers()["x-webauth-user"], format!("wroom-{uid}"));
    assert_eq!(
        h.send(check("forge.example.com", "")).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        h.send(check("app.example.com", cookie)).await.0,
        StatusCode::NOT_FOUND
    );

    let member = register(&h, "forge-member").await;
    let stranger = register(&h, "forge-stranger").await;
    let member_path = format!("/v1/forge/rooms/{id}/members/{}", member.uid);
    assert_eq!(
        h.json("PUT", &member_path, Some(&stranger.token), json!({})).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        h.json("PUT", &member_path, Some(&token), json!({})).await.0,
        StatusCode::OK
    );
    assert_eq!(
        h.json("POST", "/v1/forge/launch", Some(&member.token), json!({})).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    crate::forge_rooms::acknowledge_for_test(&h.st, id);
    let (status, member_launch) = h
        .json("POST", "/v1/forge/launch", Some(&member.token), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        h.json("DELETE", &member_path, Some(&token), json!({})).await.0,
        StatusCode::OK
    );
    let unclaimed_exchange = Harness::request("POST", "/v1/forge/gateway/exchange", None)
        .header(header::ORIGIN, "https://app.example.com")
        .header(header::HOST, "forge.example.com")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from(format!("code={}", member_launch["code"].as_str().unwrap())))
        .unwrap();
    assert_eq!(h.send(unclaimed_exchange).await.0, StatusCode::SERVICE_UNAVAILABLE);
    crate::forge_rooms::acknowledge_for_test(&h.st, id);
    assert_eq!(
        h.json("POST", "/v1/forge/launch", Some(&member.token), json!({})).await.0,
        StatusCode::FORBIDDEN
    );

    let (status, _) = h
        .json("POST", "/v1/auth/logout", Some(&token), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        h.send(check("forge.example.com", cookie)).await.0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn stored_records_are_ciphertext_and_the_audit_chain_verifies() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice-in-chains").await;
    let secret = b"correct horse battery staple";
    h.json(
        "PUT",
        "/v1/vault/items/item-0001",
        Some(&alice.token),
        json!({ "cas": 0, "data": b64(secret) }),
    )
    .await;

    // Look at the database the way someone holding a copy of the disk would.
    let contains = |haystack: &[u8], needle: &[u8]| haystack.windows(needle.len()).any(|w| w == needle);
    {
        let conn = h.st.store.lock();
        let mut stmt = conn.prepare("SELECT path, value FROM kv").unwrap();
        let rows: Vec<(String, Vec<u8>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert!(rows.len() > 8);
        for (path, value) in &rows {
            for needle in [&b"alice-in-chains"[..], &b"ALICE-IN-CHAINS"[..], secret, alice.token.as_bytes()] {
                assert!(!contains(path.as_bytes(), needle), "plaintext in path {path}");
                assert!(!contains(value, needle), "plaintext in value at {path}");
            }
        }
    }

    // The account's audit chain: each entry commits to the one before.
    let (_, log) = h.get("/v1/audit", Some(&alice.token)).await;
    let entries = log["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    let mut prev = log["genesis"].as_str().unwrap().to_string();
    for e in entries {
        let body = e["body"].as_str().unwrap();
        assert_eq!(e["prev"], prev);
        let hash = hex::encode(sha256(format!("{prev}\n{body}").as_bytes()));
        assert_eq!(e["hash"], hash);
        prev = hash;
    }
    assert_eq!(log["head"], prev);
    let first: Value = serde_json::from_str(entries[0]["body"].as_str().unwrap()).unwrap();
    assert_eq!(first["kind"], "account_created");

    // Lookups find people by exact name only.
    let (status, found) = h
        .json("POST", "/v1/users/lookup", Some(&alice.token), json!({ "username": "Alice-In-Chains" }))
        .await;
    assert_eq!(status, 200);
    assert_eq!(found["id"], alice.uid);
    assert!(found.get("wrapped_ak").is_none());
    assert_eq!(unb64(found["account_pub"].as_str().unwrap()).unwrap().len(), 32);
    let (status, _) = h
        .json("POST", "/v1/users/lookup", Some(&alice.token), json!({ "username": "alice" }))
        .await;
    assert_eq!(status, 404);
}
