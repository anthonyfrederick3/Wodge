//! API tests. They drive the real router in-process with a real barrier, an
//! temporary database and chunk directory.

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
        Self::configured(|_| {})
    }

    fn configured(configure: impl FnOnce(&mut crate::config::Config)) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = crate::config::Config::for_tests(dir.path());
        configure(&mut cfg);
        let st = AppState::new(cfg).unwrap();
        Harness {
            app: crate::app(st.clone()),
            st,
            _dir: dir,
        }
    }

    async fn init(&self) -> Value {
        let (status, init) = self
            .json(
                "POST",
                "/v1/sys/init",
                None,
                json!({ "shares": 3, "threshold": 2 }),
            )
            .await;
        assert_eq!(status, 200, "{init}");
        init
    }

    async fn ready() -> (Self, Value) {
        let h = Self::sealed();
        let init = h.init().await;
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
        let req = Self::request("GET", path, token)
            .body(Body::empty())
            .unwrap();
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

fn box_sig(account: &SigningKey) -> String {
    let mut msg = b"airlock-box-v1".to_vec();
    msg.extend(account.verifying_key().to_bytes());
    msg.extend([5u8; 32]);
    b64(account.sign(&msg).to_bytes())
}

async fn register(h: &Harness, name: &str) -> TestUser {
    enroll(h, name, None).await
}

async fn enroll(h: &Harness, name: &str, code: Option<&str>) -> TestUser {
    let (auth, recovery, account) = (key(), key(), key());
    let did = device_id();
    let (status, out) = h
        .json(
            "POST",
            "/v1/auth/register",
            None,
            json!({
                "enrollment_code": code,
                "box_pub": b64([5u8; 32]),
                "box_sig": box_sig(&account),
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
        .json(
            "POST",
            "/v1/auth/start",
            None,
            json!({ "username": "alice" }),
        )
        .await;
    assert_eq!(status, 503);
    assert_eq!(body["error"], "sealed");

    let (_, init) = h
        .json(
            "POST",
            "/v1/sys/init",
            None,
            json!({ "shares": 3, "threshold": 2 }),
        )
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
    let (status, _) = h
        .json("POST", "/v1/sys/seal", Some(&alice.token), json!({}))
        .await;
    assert_eq!(status, 403);
    let (status, _) = h
        .json("POST", "/v1/sys/seal", Some(operator), json!({}))
        .await;
    assert_eq!(status, 200);

    // Sealed: a valid token gets nothing, and the token cache is gone.
    let (status, body) = h.get("/v1/me", Some(&alice.token)).await;
    assert_eq!(status, 503, "{body}");

    let (_, step) = h
        .json(
            "POST",
            "/v1/sys/unseal",
            None,
            json!({ "share": shares[2] }),
        )
        .await;
    assert_eq!(step["sealed"], true);
    assert_eq!(step["progress"], 1);
    let (_, step) = h
        .json(
            "POST",
            "/v1/sys/unseal",
            None,
            json!({ "share": shares[0] }),
        )
        .await;
    assert_eq!(step["sealed"], false);

    // The same token works again: it was stored behind the barrier.
    let (status, me) = h.get("/v1/me", Some(&alice.token)).await;
    assert_eq!(status, 200);
    assert_eq!(me["user"]["username"], "alice");

    // Rotation adds a term and keeps old records readable.
    let (status, rotated) = h
        .json("POST", "/v1/sys/rotate", Some(operator), json!({}))
        .await;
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
    assert_eq!(
        kinds,
        ["initialized", "sealed", "unsealed", "keyring_rotated"]
    );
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
                "box_pub": b64([5u8; 32]), "box_sig": box_sig(&alice.account),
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
        .json(
            "POST",
            "/v1/auth/start",
            None,
            json!({ "username": "alice" }),
        )
        .await;
    let challenge = start["challenge"].as_str().unwrap();
    let msg = format!("airlock-auth-v1\npassphrase\nalice\n{challenge}");
    let finish = json!({
        "username": "alice",
        "challenge": challenge,
        "signature": b64(alice.auth.sign(msg.as_bytes()).to_bytes()),
    });
    let (first, _) = h
        .json("POST", "/v1/auth/finish", None, finish.clone())
        .await;
    let (second, _) = h.json("POST", "/v1/auth/finish", None, finish).await;
    assert_eq!((first, second), (StatusCode::OK, StatusCode::UNAUTHORIZED));

    // An unknown name gets the same kind of answer, with a stable decoy salt.
    let (s1, a) = h
        .json(
            "POST",
            "/v1/auth/start",
            None,
            json!({ "username": "nobody" }),
        )
        .await;
    let (_, b) = h
        .json(
            "POST",
            "/v1/auth/start",
            None,
            json!({ "username": "nobody" }),
        )
        .await;
    assert_eq!(s1, 200);
    assert_eq!(a["kdf"]["salt"], b["kdf"]["salt"]);
    assert_eq!(a["kdf"]["alg"], "argon2id");

    // Signing out ends the token.
    let token = ok["token"].as_str().unwrap();
    let (status, _) = h
        .json("POST", "/v1/auth/logout", Some(token), json!({}))
        .await;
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
            "/v1/rooms",
            Some(fresh),
            json!({ "id": "0".repeat(32), "kind": "room", "visibility": "private", "invite": "members", "meta": "", "boards": true, "grants": { &alice.uid: "g" } }),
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
    h.st.tx(|tx| {
        let path = format!("auth/token/{hash}");
        let mut session: crate::auth::Session = tx.get_json(&path)?.unwrap();
        session.issued -= crate::auth::FRESH_MS + 1;
        tx.put_json(&path, &session)
    })
    .unwrap();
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

    let (status, v1) = h
        .json("PUT", path, t, json!({ "cas": 0, "data": b64(b"first") }))
        .await;
    assert_eq!(status, 200, "{v1}");
    assert_eq!(v1["version"], 1);

    // A second "create" loses instead of overwriting.
    let (status, conflict) = h
        .json("PUT", path, t, json!({ "cas": 0, "data": b64(b"x") }))
        .await;
    assert_eq!(status, 409);
    assert_eq!(conflict["error"], "version_conflict");
    assert_eq!(conflict["detail"]["current"], 1);

    let (_, v2) = h
        .json("PUT", path, t, json!({ "cas": 1, "data": b64(b"second") }))
        .await;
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
            .json(
                "PUT",
                path,
                t,
                json!({ "cas": v, "data": b64(format!("v{}", v + 1)) }),
            )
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
    let (status, _) = h
        .get(&format!("{path}/versions/12"), Some(&bob.token))
        .await;
    assert_eq!(status, 404);

    // Trash, restore, destroy.
    let (status, _) = h.json("DELETE", path, t, json!({})).await;
    assert_eq!(status, 200);
    let (_, trashed) = h.get(&format!("/v1/vault/items?since={rev}"), t).await;
    assert_eq!(trashed["items"][0]["deleted"], true);
    assert_eq!(trashed["items"][0]["data"], b64(b"v12"));
    let (status, _) = h
        .json("POST", &format!("{path}/undelete"), t, json!({}))
        .await;
    assert_eq!(status, 200);
    let (status, _) = h
        .json("POST", &format!("{path}/destroy"), t, json!({}))
        .await;
    assert_eq!(status, 200);
    let (_, gone) = h.get("/v1/vault/items", t).await;
    assert_eq!(gone["items"][0]["destroyed"], true);
    assert_eq!(gone["items"][0]["data"], Value::Null);
    let (status, body) = h
        .json("PUT", path, t, json!({ "cas": 12, "data": b64(b"z") }))
        .await;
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
        .json(
            "POST",
            &format!("/v1/files/{id}/complete"),
            t,
            json!({ "chunks": 2 }),
        )
        .await;
    assert_eq!(status, 409);
    assert_eq!(missing["detail"]["present"], json!([1]));
    // Nobody else can add chunks to it.
    assert_eq!(h.send(put(0, &bob.token, first.clone())).await.0, 404);
    // Nor download it before it is complete.
    assert_eq!(
        h.send(
            Harness::request("GET", &chunk(1), t)
                .body(Body::empty())
                .unwrap()
        )
        .await
        .0,
        404
    );

    assert_eq!(h.send(put(0, &alice.token, first.clone())).await.0, 200);
    // Re-sending a chunk is harmless.
    assert_eq!(h.send(put(0, &alice.token, first.clone())).await.0, 200);
    let (status, done) = h
        .json(
            "POST",
            &format!("/v1/files/{id}/complete"),
            t,
            json!({ "chunks": 2 }),
        )
        .await;
    assert_eq!(status, 200, "{done}");
    assert_eq!(done["state"], "ready");
    assert_eq!(done["stored"], 8000);
    assert_eq!(h.send(put(2, &alice.token, vec![0u8; 10])).await.0, 409);

    // The owner reads without a capability.
    let (status, got) = h
        .send(
            Harness::request("GET", &chunk(0), t)
                .body(Body::empty())
                .unwrap(),
        )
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
    assert_eq!(
        h.json("POST", &link, Some(&bob.token), json!({ "enabled": true }))
            .await
            .0,
        404
    );
    let (status, linked) = h.json("POST", &link, t, json!({ "enabled": true })).await;
    assert_eq!(
        (status, linked["link"].as_bool()),
        (StatusCode::OK, Some(true))
    );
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
    assert_eq!(
        h.json("POST", &link, t, json!({ "enabled": false }))
            .await
            .0,
        200
    );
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
    let req = Harness::request("PUT", &sent_chunk, t)
        .body(Body::from(vec![9u8; 64]))
        .unwrap();
    assert_eq!(h.send(req).await.0, 200);
    let (_, done) = h
        .json(
            "POST",
            &format!("/v1/files/{sent_id}/complete"),
            t,
            json!({ "chunks": 1 }),
        )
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
    assert_eq!(
        h.send(
            Harness::request("GET", &sent_chunk, t)
                .body(Body::empty())
                .unwrap()
        )
        .await
        .0,
        404
    );
    let (_, mine) = h.get("/v1/files", t).await;
    assert_eq!(mine["files"].as_array().unwrap().len(), 1);
    assert_eq!(crate::files::sweep_stale_uploads(&h.st).await.unwrap(), 1);
    assert!(!h.st.blobs.dir(&sent_id).exists());

    // Limits and odd ids.
    let (_, big) = h
        .json(
            "POST",
            "/v1/files",
            t,
            json!({ "meta": "", "cap_hash": hex::encode(sha256(&cap)) }),
        )
        .await;
    let big_id = big["id"].as_str().unwrap();
    let req = Harness::request("PUT", &format!("/v1/files/{big_id}/chunks/0"), t)
        .body(Body::from(vec![0u8; 1024 * 1024 + 1]))
        .unwrap();
    assert_eq!(h.send(req).await.0, 413);
    assert_eq!(h.get("/v1/files/..%2F..%2Fetc/status", t).await.0, 404);

    // Only the owner deletes; afterwards the chunks are gone from disk.
    assert_eq!(
        h.json(
            "DELETE",
            &format!("/v1/files/{id}"),
            Some(&bob.token),
            json!({})
        )
        .await
        .0,
        404
    );
    assert_eq!(
        h.json("DELETE", &format!("/v1/files/{id}"), t, json!({}))
            .await
            .0,
        200
    );
    assert_eq!(h.send(as_bob(Some(&cap))).await.0, 404);
    assert!(!h.st.blobs.dir(&id).exists());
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
    let contains =
        |haystack: &[u8], needle: &[u8]| haystack.windows(needle.len()).any(|w| w == needle);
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
            for needle in [
                &b"alice-in-chains"[..],
                &b"ALICE-IN-CHAINS"[..],
                secret,
                alice.token.as_bytes(),
            ] {
                assert!(
                    !contains(path.as_bytes(), needle),
                    "plaintext in path {path}"
                );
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
        .json(
            "POST",
            "/v1/users/lookup",
            Some(&alice.token),
            json!({ "username": "Alice-In-Chains" }),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(found["id"], alice.uid);
    assert!(found.get("wrapped_ak").is_none());
    assert_eq!(
        unb64(found["account_pub"].as_str().unwrap()).unwrap().len(),
        32
    );
    let (status, _) = h
        .json(
            "POST",
            "/v1/users/lookup",
            Some(&alice.token),
            json!({ "username": "alice" }),
        )
        .await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn runtime_config_is_public_uncached_and_available_while_sealed() {
    let harness = Harness::sealed();
    let response = harness
        .app
        .oneshot(
            Request::builder()
                .uri("/config.json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({
            "signInMethods": ["passphrase"],
            "features": {"boards": null, "design": null, "git": null}
        })
    );
}

#[tokio::test]
async fn reprovision_requires_named_admin_and_replaces_the_identity_once() {
    let admin_key = key();
    let uid = "deployment-admin";
    let admin_pub = b64(admin_key.verifying_key().to_bytes());
    let h = Harness::configured(|cfg| cfg.admin_keys = vec![format!("{uid}:{admin_pub}")]);
    let init = h.init().await;
    let before = register(&h, "resettable").await;
    let example_admin = register(&h, "owner").await;
    let actor =
        h.st.tx(|tx| {
            let mut owner = crate::identity::load_user(tx, &example_admin.uid)?.unwrap();
            owner.id = uid.into();
            owner.account_pub = admin_pub.clone();
            tx.put_json(&format!("id/user/{uid}"), &owner)?;
            crate::auth::issue(
                tx,
                uid,
                Some(&example_admin.did),
                false,
                "passphrase",
                60_000,
            )
        })
        .unwrap()
        .0;

    let route = "/v1/admin/reprovision";
    for unauthorized in [&before.token, init["operator_token"].as_str().unwrap()] {
        let (status, _) = h
            .json(
                "POST",
                route,
                Some(unauthorized),
                json!({ "username": before.name }),
            )
            .await;
        assert_eq!(status, 403);
    }
    let (status, out) = h
        .json(
            "POST",
            route,
            Some(&actor),
            json!({ "username": before.name }),
        )
        .await;
    assert_eq!(status, 200, "{out}");
    assert_eq!(h.get("/v1/me", Some(&before.token)).await.0, 401);
    assert_eq!(
        sign_in(&h, &before.name, &before.recovery, "recovery", None)
            .await
            .0,
        401
    );
    assert!(
        h.st.tx(|tx| crate::identity::device_ids(tx, &before.uid))
            .unwrap()
            .is_empty()
    );

    let (auth, recovery, account) = (key(), key(), key());
    let mut registration = json!({
        "username": before.name,
        "display_name": "Ignored during replacement",
        "box_pub": b64([5u8; 32]),
        "box_sig": box_sig(&account),
        "kdf": kdf(),
        "auth_pub": b64(auth.verifying_key().to_bytes()),
        "wrapped_ak": b64([27u8; 72]),
        "recovery_auth_pub": b64(recovery.verifying_key().to_bytes()),
        "recovery_wrapped_ak": b64([28u8; 72]),
        "account_pub": b64(account.verifying_key().to_bytes()),
        "device": device_req(&account, &device_id()),
        "enrollment_code": "wrong",
    });
    assert_eq!(
        h.json("POST", "/v1/auth/register", None, registration.clone())
            .await
            .0,
        401
    );
    registration["enrollment_code"] = out["enrollment_code"].clone();
    let (status, replacement) = h
        .json("POST", "/v1/auth/register", None, registration.clone())
        .await;
    assert_eq!(status, 200, "{replacement}");
    assert_eq!(replacement["user"]["id"], before.uid);
    assert_ne!(
        replacement["user"]["account_pub"],
        b64(before.account.verifying_key().to_bytes())
    );
    assert_eq!(
        h.json("POST", "/v1/auth/register", None, registration)
            .await
            .0,
        401
    );
    assert_eq!(
        sign_in(&h, &before.name, &before.auth, "passphrase", None)
            .await
            .0,
        401
    );
    assert_eq!(
        sign_in(&h, &before.name, &auth, "passphrase", None).await.0,
        200
    );

    let (_, audit) = h.get("/v1/audit", Some(&actor)).await;
    let entries = audit["entries"].as_array().unwrap();
    assert!(entries.iter().any(|e| {
        let body = e["body"].as_str().unwrap();
        body.contains("account_reprovision_requested")
            && body.contains(&before.uid)
            && !body.contains(out["enrollment_code"].as_str().unwrap())
    }));
}

#[tokio::test]
async fn oidc_only_uses_a_browser_bound_grant_and_local_key_proof() {
    use axum::{
        Form, Json,
        routing::{get, post},
    };
    use hmac::{Hmac, KeyInit, Mac};
    use openidconnect::{ClientId, ClientSecret, IssuerUrl, RedirectUrl, url::Url};
    use sha2::Sha256;
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    const SECRET: &str = "0123456789abcdef0123456789abcdef";
    let provider = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let issuer = format!("http://{}", provider.local_addr().unwrap());
    let expected_pkce = Arc::new(Mutex::new(String::new()));
    let token_pkce = Arc::clone(&expected_pkce);
    let metadata = json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/authorize"),
        "token_endpoint": format!("{issuer}/token"),
        "jwks_uri": format!("{issuer}/jwks"),
        "response_types_supported": ["code"],
        "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["HS256"],
    });
    let mock = Router::new()
        .route("/.well-known/openid-configuration", get(move || async move { Json(metadata) }))
        .route("/jwks", get(|| async { Json(json!({"keys": []})) }))
        .route("/token", post(move |Form(values): Form<HashMap<String, String>>| async move {
            assert_eq!(b64(sha256(values["code_verifier"].as_bytes())), *token_pkce.lock().unwrap());
            Json(json!({ "access_token": "unused", "token_type": "Bearer", "id_token": values["code"] }))
        }));
    let provider_task = tokio::spawn(async move { axum::serve(provider, mock).await.unwrap() });
    let h = Harness::configured(|cfg| {
        cfg.passphrase = false;
        cfg.runtime.sign_in_methods = vec!["oidc"];
        cfg.oidc = Some(crate::oidc::Settings {
            issuer: IssuerUrl::new(issuer.clone()).unwrap(),
            client_id: ClientId::new("astro-test".into()),
            secret: ClientSecret::new(SECRET.into()),
            redirect: RedirectUrl::new("https://astro.test/v1/auth/oidc/callback".into()).unwrap(),
        });
    });
    h.init().await;
    assert_eq!(
        h.get("/config.json", None).await.1["signInMethods"],
        json!(["oidc"])
    );
    for method in ["passphrase", "recovery"] {
        assert_eq!(
            h.json(
                "POST",
                "/v1/auth/start",
                None,
                json!({ "username": "sso-user", "method": method })
            )
            .await
            .0,
            403
        );
    }

    let provider_login = |subject: &'static str, actor: Option<String>| {
        let issuer = issuer.clone();
        let expected_pkce = &expected_pkce;
        let h = &h;
        async move {
            let start = Harness::request("POST", "/v1/auth/oidc/start", actor.as_deref())
                .body(Body::empty())
                .unwrap();
            let response = h.app.clone().oneshot(start).await.unwrap();
            assert_eq!(response.status(), 200);
            let cookie = response.headers()[header::SET_COOKIE]
                .to_str()
                .unwrap()
                .split(';')
                .next()
                .unwrap()
                .to_owned();
            let start: Value =
                serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                    .unwrap();
            let url = Url::parse(start["url"].as_str().unwrap()).unwrap();
            let query: HashMap<_, _> = url.query_pairs().into_owned().collect();
            assert_eq!(query["code_challenge_method"], "S256");
            *expected_pkce.lock().unwrap() = query["code_challenge"].clone();

            let now = crate::util::now_ms() / 1000;
            let claims = json!({
                "iss": issuer, "sub": subject, "aud": "astro-test",
                "iat": now, "exp": now + 300, "nonce": query["nonce"],
            });
            let unsigned = format!("{}.{}", b64(br#"{"alg":"HS256"}"#), b64(claims.to_string()));
            let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(SECRET.as_bytes()).unwrap();
            mac.update(unsigned.as_bytes());
            let jwt = format!("{unsigned}.{}", b64(mac.finalize().into_bytes()));
            let callback = format!("/v1/auth/oidc/callback?state={}&code={jwt}", query["state"]);
            assert_eq!(h.get(&callback, None).await.0, 401);
            let bound_request = || {
                Harness::request("GET", &callback, None)
                    .header(header::COOKIE, &cookie)
                    .body(Body::empty())
                    .unwrap()
            };
            let (status, raw) = h.send(bound_request()).await;
            assert_eq!(status, 200, "{}", String::from_utf8_lossy(&raw));
            assert_eq!(h.send(bound_request()).await.0, 401);
            start["grant"].as_str().unwrap().to_owned()
        }
    };

    let grant = provider_login("provider-user", None).await;
    let (account, recovery) = (key(), key());
    let did = device_id();
    let registration = json!({
        "username": "sso-user",
        "display_name": "SSO user",
        "box_pub": b64([5u8; 32]),
        "box_sig": box_sig(&account),
        "oidc_grant": grant,
        "recovery_auth_pub": b64(recovery.verifying_key().to_bytes()),
        "recovery_wrapped_ak": b64([8u8; 72]),
        "account_pub": b64(account.verifying_key().to_bytes()),
        "device": device_req(&account, &did),
    });
    let (status, user) = h
        .json("POST", "/v1/auth/register", None, registration.clone())
        .await;
    assert_eq!(status, 200, "{user}");
    assert_eq!(
        h.json("POST", "/v1/auth/register", None, registration)
            .await
            .0,
        401
    );

    let prove = |grant: String, signer: SigningKey| {
        let h = &h;
        let did = did.clone();
        async move {
            let (_, start) = h
                .json(
                    "POST",
                    "/v1/auth/start",
                    None,
                    json!({"username": "sso-user", "method": "oidc", "oidc_grant": grant}),
                )
                .await;
            let challenge = start["challenge"].as_str().unwrap();
            let message = format!("airlock-auth-v1\noidc\nsso-user\n{challenge}");
            h.json("POST", "/v1/auth/finish", None, json!({
                "username": "sso-user", "method": "oidc", "challenge": challenge,
                "oidc_grant": grant, "device_id": did, "signature": b64(signer.sign(message.as_bytes()).to_bytes())
            })).await
        }
    };
    assert_eq!(
        prove(provider_login("other-user", None).await, recovery.clone())
            .await
            .0,
        401
    );
    assert_eq!(
        prove(provider_login("provider-user", None).await, key())
            .await
            .0,
        401
    );
    let grant = provider_login("provider-user", None).await;
    let (status, signed_in) = prove(grant.clone(), recovery.clone()).await;
    assert_eq!(status, 200, "{signed_in}");
    assert_eq!(signed_in["device_id"], did);
    assert_eq!(signed_in["wrapped_ak"], b64([8u8; 72]));
    assert_eq!(prove(grant, recovery).await.0, 401);
    let actor = signed_in["token"].as_str().unwrap();
    let link = provider_login("provider-user", Some(actor.to_owned())).await;
    assert_eq!(
        h.json(
            "POST",
            "/v1/auth/oidc/link",
            Some(actor),
            json!({"grant": link})
        )
        .await
        .0,
        200
    );
    let other = provider_login("other-user", Some(actor.to_owned())).await;
    assert_eq!(
        h.json(
            "POST",
            "/v1/auth/oidc/link",
            Some(actor),
            json!({"grant": other})
        )
        .await
        .0,
        409
    );
    provider_task.abort();
}

#[tokio::test]
async fn upgrading_invalidates_sessions_that_could_have_been_cached() {
    let (h, init) = Harness::ready().await;
    let user = register(&h, "legacy-web").await;
    let operator = init["operator_token"].as_str().unwrap();
    for token in [&user.token, operator] {
        let hash = crate::auth::token_hash(token);
        h.st.tx(|tx| {
            let path = format!("auth/token/{hash}");
            let mut stored = tx.get_json::<Value>(&path)?.unwrap();
            stored.as_object_mut().unwrap().remove("web_policy");
            tx.put_json(&path, &stored)
        })
        .unwrap();
    }
    assert_eq!(h.get("/v1/me", Some(&user.token)).await.0, 401);
    assert_eq!(h.get("/v1/sys/status", Some(operator)).await.0, 200);
    assert_eq!(
        sign_in(&h, &user.name, &user.auth, "passphrase", Some(&user.did))
            .await
            .0,
        200
    );
}

async fn ok(h: &Harness, method: &str, path: &str, token: &str, body: Value) -> Value {
    let (status, out) = h.json(method, path, Some(token), body).await;
    assert_eq!(status, 200, "{method} {path}: {out}");
    out
}

async fn code(h: &Harness, method: &str, path: &str, token: &str, body: Value) -> (u16, String) {
    let (status, out) = h.json(method, path, Some(token), body).await;
    (
        status.as_u16(),
        out["error"].as_str().unwrap_or_default().into(),
    )
}

async fn new_room(h: &Harness, owner: &TestUser, kind: &str, people: &[&TestUser]) -> String {
    let id = crate::util::random_id();
    let mut grants = json!({ &owner.uid: "grant" });
    for p in people {
        grants[&p.uid] = json!("grant");
    }
    let out = ok(
        h,
        "POST",
        "/v1/rooms",
        &owner.token,
        json!({ "id": id, "kind": kind, "visibility": "private", "invite": "members", "meta": "m", "boards": true, "grants": grants }),
    )
    .await;
    out["id"].as_str().unwrap().into()
}

async fn view(h: &Harness, room: &str, who: &TestUser) -> Value {
    let (status, out) = h.get(&format!("/v1/rooms/{room}"), Some(&who.token)).await;
    assert_eq!(status, 200, "{out}");
    out["rooms"][0].clone()
}

#[tokio::test]
async fn room_messages_need_every_device_and_wait_in_the_queue() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice").await;
    let bob = register(&h, "bob").await;
    let eve = register(&h, "eve").await;
    let (_, signed) = sign_in(&h, "bob", &bob.auth, "passphrase", None).await;
    let unbound = signed["token"].as_str().unwrap().to_string();
    let bob2 = device_id();
    let foreign = json!({ "device": device_req(&alice.account, &bob2) });
    assert_eq!(
        code(&h, "POST", "/v1/devices", &unbound, foreign).await.0,
        400
    );
    let added = ok(
        &h,
        "POST",
        "/v1/devices",
        &unbound,
        json!({ "device": device_req(&bob.account, &bob2) }),
    )
    .await;
    let bob2_token = added["token"].as_str().unwrap().to_string();
    assert_eq!(h.get("/v1/me", Some(&unbound)).await.0, 401);

    let room = new_room(&h, &alice, "room", &[&bob]).await;
    let path = format!("/v1/rooms/{room}/messages");
    let send = |rev: u64, mid: &str, recipients: Value| {
        h.json("POST", &path, Some(&alice.token), json!({ "rev": rev, "mid": mid, "body": "Ym9keQ", "aux": false, "recipients": recipients, "key": "own" }))
    };
    let (status, sent) = send(1, "message-0", json!({})).await;
    assert_eq!(status, 200, "invited people receive nothing yet: {sent}");
    ok(
        &h,
        "POST",
        &format!("/v1/rooms/{room}/join"),
        &bob.token,
        json!({}),
    )
    .await;
    let (status, body) = send(1, "message-1", json!({})).await;
    assert_eq!(
        (status.as_u16(), body["error"].as_str()),
        (409, Some("stale_roster"))
    );
    let (status, body) = send(2, "message-1", json!({ &bob.uid: { &bob.did: "Y3Q" } })).await;
    assert_eq!(status, 412);
    assert_eq!(body["detail"]["missing"][&bob.uid], json!([bob2]));
    let (status, body) = send(
        2,
        "message-1",
        json!({ &bob.uid: { &bob.did: "Y3Q", &bob2: "Y3Q", "ghost-device": "Y3Q" } }),
    )
    .await;
    assert_eq!(status, 412);
    assert_eq!(body["detail"]["deleted"][&bob.uid], json!(["ghost-device"]));
    let both = json!({ &bob.uid: { &bob.did: "Y3QtMQ", &bob2: "Y3QtMg" } });
    let (status, sent) = send(2, "message-1", both.clone()).await;
    assert_eq!(status, 200, "{sent}");
    let (_, again) = send(2, "message-1", both).await;
    assert_eq!(again["id"], sent["id"], "a retry cannot arrive twice");
    let id = sent["id"].as_str().unwrap();
    let queued = |did: &str| {
        h.st.tx(|tx| tx.get_json::<crate::messaging::Envelope>(&format!("mq/{did}/{id}")))
            .unwrap()
    };
    assert_eq!(queued(&bob.did).unwrap().ct, "Y3QtMQ");
    assert_eq!(queued(&bob2).unwrap().from_device, alice.did);

    assert_eq!(h.get(&path, Some(&eve.token)).await.0, 404);
    let (_, history) = h.get(&path, Some(&bob.token)).await;
    let messages: Vec<&Value> = history["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["kind"] == "message")
        .collect();
    assert_eq!(messages.len(), 1, "nothing from before Bob joined");
    assert_eq!(messages[0]["body"], "Ym9keQ");
    assert!(history["keys"].as_object().unwrap().is_empty());
    ok(
        &h,
        "POST",
        &format!("{path}/keys"),
        &bob.token,
        json!({ "keys": { id: "wrapped" } }),
    )
    .await;
    let (_, history) = h.get(&format!("{path}?limit=1"), Some(&bob.token)).await;
    assert_eq!(history["keys"][id], "wrapped");
    assert_eq!(history["more"], true);
    assert_eq!(view(&h, &room, &bob).await["unread"], 1);
    ok(
        &h,
        "POST",
        &format!("/v1/rooms/{room}/read"),
        &bob.token,
        json!({ "id": id, "private": true }),
    )
    .await;
    let seen = view(&h, &room, &bob).await;
    assert_eq!(
        (seen["unread"].as_u64(), seen["marker"].as_str()),
        (Some(0), Some(id))
    );
    assert!(
        view(&h, &room, &alice).await["read"]
            .as_object()
            .unwrap()
            .is_empty()
    );
    ok(
        &h,
        "POST",
        &format!("/v1/rooms/{room}/read"),
        &alice.token,
        json!({ "id": id, "private": false }),
    )
    .await;
    assert_eq!(view(&h, &room, &bob).await["read"][&alice.uid], id);

    let redact = json!({ "id": id });
    assert_eq!(
        code(
            &h,
            "POST",
            &format!("{path}/redact"),
            &bob.token,
            redact.clone()
        )
        .await
        .0,
        403
    );
    ok(&h, "POST", &format!("{path}/redact"), &alice.token, redact).await;
    let (_, history) = h.get(&format!("{path}?limit=1"), Some(&bob.token)).await;
    assert_eq!(history["items"][0]["body"], Value::Null);
    assert_eq!(history["items"][0]["removed_by"], alice.uid);
    assert!(history["keys"].as_object().unwrap().is_empty());

    ok(
        &h,
        "DELETE",
        &format!("/v1/devices/{bob2}"),
        &bob.token,
        json!({}),
    )
    .await;
    assert_eq!(h.get("/v1/me", Some(&bob2_token)).await.0, 401);
    assert!(queued(&bob2).is_none() && queued(&bob.did).is_some());
    assert_eq!(
        code(
            &h,
            "DELETE",
            &format!("/v1/devices/{}", bob.did),
            &alice.token,
            json!({})
        )
        .await
        .0,
        404
    );

    let bundles = format!("/v1/users/{}/bundles", bob.uid);
    assert!(
        ok(&h, "POST", &bundles, &alice.token, json!({})).await["bundles"][0]["opk"]["key"]
            .is_string()
    );
    ok(&h, "POST", &bundles, &alice.token, json!({})).await;
    assert_eq!(
        ok(&h, "POST", &bundles, &alice.token, json!({})).await["bundles"][0]["opk"],
        Value::Null
    );
}

#[tokio::test]
async fn roles_bans_keys_spaces_and_direct_messages() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice").await;
    let bob = register(&h, "bob").await;
    let carol = register(&h, "carol").await;
    let room = new_room(&h, &alice, "room", &[&bob, &carol]).await;
    let at = |tail: &str| format!("/v1/rooms/{room}{tail}");
    for p in [&bob, &carol] {
        ok(&h, "POST", &at("/join"), &p.token, json!({})).await;
    }
    let member = |uid: &str, action: &str| json!({ "uid": uid, "action": action });
    assert_eq!(
        code(
            &h,
            "POST",
            &at("/members"),
            &bob.token,
            member(&carol.uid, "kick")
        )
        .await
        .0,
        403
    );
    ok(
        &h,
        "POST",
        &at("/members"),
        &alice.token,
        json!({ "uid": bob.uid, "action": "level", "level": 50 }),
    )
    .await;
    assert_eq!(
        code(
            &h,
            "POST",
            &at("/members"),
            &bob.token,
            member(&alice.uid, "kick")
        )
        .await
        .0,
        403
    );
    assert_eq!(
        code(
            &h,
            "POST",
            &at(""),
            &bob.token,
            json!({ "visibility": "public", "label": "x" })
        )
        .await
        .0,
        403
    );
    ok(
        &h,
        "POST",
        &at("/members"),
        &bob.token,
        member(&carol.uid, "ban"),
    )
    .await;
    assert_eq!(h.get(&at(""), Some(&carol.token)).await.0, 404);
    assert_eq!(
        code(&h, "POST", &at("/join"), &carol.token, json!({}))
            .await
            .0,
        404
    );

    assert_eq!(
        code(&h, "POST", &at(""), &alice.token, json!({ "meta": "m2" }))
            .await
            .1,
        "rekey_needed"
    );
    let rekey =
        |grants: Value| json!({ "epoch": 2, "grants": grants, "prev": "sealed-old", "meta": "m2" });
    assert_eq!(
        code(
            &h,
            "POST",
            &at("/keys"),
            &alice.token,
            rekey(json!({ &alice.uid: "a2" }))
        )
        .await
        .1,
        "roster_changed"
    );
    ok(
        &h,
        "POST",
        &at("/keys"),
        &alice.token,
        rekey(json!({ &alice.uid: "a2", &bob.uid: "b2", &carol.uid: "c2" })),
    )
    .await;
    let seen = view(&h, &room, &bob).await;
    assert_eq!(
        seen["key"],
        json!({ "epoch": 2, "from": alice.uid, "sealed": "b2" })
    );
    assert_eq!(seen["chain"], json!(["sealed-old"]));
    assert_eq!(
        (&seen["room"]["stale"], &seen["keyless"]),
        (&json!(false), &json!([]))
    );

    ok(
        &h,
        "POST",
        &at("/members"),
        &bob.token,
        member(&carol.uid, "unban"),
    )
    .await;
    ok(
        &h,
        "POST",
        &at(""),
        &alice.token,
        json!({ "visibility": "public", "label": "Lobby" }),
    )
    .await;
    let (_, found) = h.get("/v1/rooms/directory", Some(&carol.token)).await;
    assert_eq!(found["rooms"][0]["label"], "Lobby");
    ok(&h, "POST", &at("/join"), &carol.token, json!({})).await;
    assert_eq!(view(&h, &room, &bob).await["keyless"], json!([carol.uid]));
    ok(
        &h,
        "POST",
        &at("/keys"),
        &bob.token,
        json!({ "epoch": 2, "grants": { &carol.uid: "c2" } }),
    )
    .await;
    assert_eq!(view(&h, &room, &carol).await["key"]["sealed"], "c2");

    assert_eq!(
        code(&h, "POST", &at("/leave"), &alice.token, json!({}))
            .await
            .1,
        "last_owner"
    );
    ok(
        &h,
        "POST",
        &at("/members"),
        &alice.token,
        member(&bob.uid, "transfer"),
    )
    .await;
    ok(&h, "POST", &at("/leave"), &alice.token, json!({})).await;

    let space = new_room(&h, &bob, "space", &[]).await;
    let inner = new_room(&h, &bob, "space", &[]).await;
    ok(
        &h,
        "POST",
        &format!("/v1/rooms/{inner}"),
        &bob.token,
        json!({ "parent": space }),
    )
    .await;
    assert_eq!(
        code(
            &h,
            "POST",
            &format!("/v1/rooms/{space}"),
            &bob.token,
            json!({ "parent": inner })
        )
        .await
        .0,
        400
    );
    ok(
        &h,
        "POST",
        &at(""),
        &bob.token,
        json!({ "parent": space, "visibility": "space", "label": "Inner" }),
    )
    .await;
    let (_, hidden) = h.get("/v1/rooms/directory", Some(&alice.token)).await;
    assert_eq!(hidden["rooms"], json!([]));
    ok(
        &h,
        "DELETE",
        &format!("/v1/rooms/{space}"),
        &bob.token,
        json!({}),
    )
    .await;
    assert_eq!(view(&h, &room, &bob).await["room"]["parent"], Value::Null);

    let dm = new_room(&h, &alice, "dm", &[&bob]).await;
    assert_eq!(
        new_room(&h, &bob, "dm", &[&alice]).await,
        dm,
        "one conversation per pair"
    );
    let (status, _) = h
        .json("POST", &format!("/v1/rooms/{dm}/messages"), Some(&alice.token), json!({ "rev": 1, "mid": "message-1", "body": "x", "aux": false, "key": "k", "recipients": { &bob.uid: { &bob.did: "ct" }, &alice.uid: {} } }))
        .await;
    assert_eq!(
        status, 200,
        "a direct message reaches someone before they accept"
    );

    ok(
        &h,
        "PUT",
        "/v1/private/draft.one",
        &alice.token,
        json!({ "data": "sealed" }),
    )
    .await;
    assert_eq!(
        h.get("/v1/private", Some(&alice.token)).await.1["records"],
        json!({ "draft.one": "sealed" })
    );
    assert_eq!(
        h.get("/v1/private", Some(&bob.token)).await.1["records"],
        json!({})
    );
    ok(&h, "PUT", "/v1/private/draft.one", &alice.token, json!({})).await;
    assert_eq!(
        h.get("/v1/private", Some(&alice.token)).await.1["records"],
        json!({})
    );
}

#[tokio::test]
async fn documents_follow_room_access_and_purge_after_thirty_days() {
    let (h, _) = Harness::ready().await;
    let alice = register(&h, "alice").await;
    let bob = register(&h, "bob").await;
    let room = new_room(&h, &alice, "room", &[&bob]).await;
    ok(
        &h,
        "POST",
        &format!("/v1/rooms/{room}/join"),
        &bob.token,
        json!({}),
    )
    .await;
    let base = format!("/v1/rooms/{room}/docs");
    let make = |kind: &str| json!({ "id": crate::util::random_id(), "kind": kind, "epoch": 1, "meta": "name", "ct": "start" });
    let board = ok(&h, "POST", &base, &bob.token, make("board")).await;
    let id = board["id"].as_str().unwrap().to_string();
    let doc = format!("{base}/{id}");
    for n in 1..=3 {
        let out = ok(
            &h,
            "POST",
            &format!("{doc}/updates"),
            &alice.token,
            json!({ "epoch": 1, "ct": format!("u{n}") }),
        )
        .await;
        assert_eq!(out["seq"], n);
    }
    ok(
        &h,
        "POST",
        &format!("{doc}/snapshot"),
        &bob.token,
        json!({ "seq": 2, "epoch": 1, "ct": "snap" }),
    )
    .await;
    let (_, state) = h.get(&doc, Some(&bob.token)).await;
    assert_eq!(state["snapshot"]["ct"], "snap");
    assert_eq!(state["updates"].as_array().unwrap().len(), 1);
    assert_eq!(
        code(
            &h,
            "POST",
            &format!("{doc}/updates"),
            &bob.token,
            json!({ "epoch": 9, "ct": "x" })
        )
        .await
        .1,
        "epoch_taken"
    );

    ok(
        &h,
        "POST",
        &format!("/v1/rooms/{room}"),
        &alice.token,
        json!({ "edit_level": 50 }),
    )
    .await;
    let edit = json!({ "epoch": 1, "ct": "x" });
    assert_eq!(
        code(
            &h,
            "POST",
            &format!("{doc}/updates"),
            &bob.token,
            edit.clone()
        )
        .await
        .0,
        403
    );
    assert_eq!(h.get(&doc, Some(&bob.token)).await.0, 200);
    ok(
        &h,
        "POST",
        &format!("/v1/rooms/{room}"),
        &alice.token,
        json!({ "edit_level": 0 }),
    )
    .await;

    let retro = ok(&h, "POST", &base, &alice.token, make("retro")).await;
    assert_eq!(
        code(&h, "POST", &base, &bob.token, make("retro")).await.1,
        "retro_live"
    );
    let retro_path = format!("{base}/{}", retro["id"].as_str().unwrap());
    assert_eq!(
        code(
            &h,
            "POST",
            &retro_path,
            &bob.token,
            json!({ "action": "close" })
        )
        .await
        .0,
        403
    );
    ok(
        &h,
        "POST",
        &retro_path,
        &alice.token,
        json!({ "action": "close" }),
    )
    .await;
    assert_eq!(
        code(
            &h,
            "POST",
            &format!("{retro_path}/updates"),
            &alice.token,
            edit.clone()
        )
        .await
        .1,
        "frozen"
    );
    ok(&h, "POST", &base, &bob.token, make("retro")).await;

    ok(&h, "POST", &doc, &bob.token, json!({ "action": "delete" })).await;
    assert_eq!(
        code(
            &h,
            "POST",
            &format!("{doc}/updates"),
            &bob.token,
            edit.clone()
        )
        .await
        .1,
        "frozen"
    );
    ok(&h, "POST", &doc, &bob.token, json!({ "action": "restore" })).await;
    ok(&h, "POST", &doc, &bob.token, json!({ "action": "delete" })).await;
    assert_eq!(crate::docs::sweep(&h.st).unwrap(), 0);
    h.st.tx(|tx| {
        let path = format!("dc/d/{room}/{id}");
        let mut d: crate::docs::Doc = tx.get_json(&path)?.unwrap();
        d.deleted = Some(1);
        tx.put_json(&path, &d)
    })
    .unwrap();
    assert_eq!(crate::docs::sweep(&h.st).unwrap(), 1);
    assert_eq!(h.get(&doc, Some(&bob.token)).await.0, 404);
    let log =
        h.st.tx(|tx| crate::audit::tail(tx, crate::audit::SYSTEM, 50))
            .unwrap();
    assert!(serde_json::to_string(&log).unwrap().contains("doc_purged"));

    ok(
        &h,
        "POST",
        &format!("/v1/rooms/{room}/members"),
        &alice.token,
        json!({ "uid": bob.uid, "action": "kick" }),
    )
    .await;
    assert_eq!(h.get(&base, Some(&bob.token)).await.0, 404);
    assert_eq!(
        code(&h, "POST", &base, &alice.token, make("board")).await.1,
        "rekey_needed"
    );
}

#[tokio::test]
async fn admins_invite_disable_record_and_destroy() {
    let h = Harness::configured(|cfg| cfg.open_registration = false);
    let init = h.init().await;
    let operator = init["operator_token"].as_str().unwrap();
    let boot = ok(
        &h,
        "POST",
        "/v1/sys/admin",
        operator,
        json!({ "username": "root-admin" }),
    )
    .await;
    let admin = enroll(&h, "root-admin", boot["enrollment_code"].as_str()).await;
    assert_eq!(
        code(
            &h,
            "POST",
            "/v1/sys/admin",
            operator,
            json!({ "username": "second" })
        )
        .await
        .1,
        "admin_exists"
    );
    assert_eq!(
        h.get("/v1/me", Some(&admin.token)).await.1["is_admin"],
        true
    );
    let invite = |name: &str, service: bool| json!({ "username": name, "display_name": name, "service": service, "admin": false });
    let (status, _) = h
        .json("POST", "/v1/auth/register", None, json!({
            "username": "walk-in", "display_name": "x", "kdf": kdf(), "auth_pub": b64([1u8; 32]), "wrapped_ak": b64([7u8; 72]),
            "recovery_auth_pub": b64([1u8; 32]), "recovery_wrapped_ak": b64([8u8; 72]),
            "account_pub": b64(admin.account.verifying_key().to_bytes()), "box_pub": b64([5u8; 32]), "box_sig": box_sig(&admin.account),
            "device": device_req(&admin.account, &device_id()),
        }))
        .await;
    assert_eq!(status, 403);
    let out = ok(
        &h,
        "POST",
        "/v1/admin/users",
        &admin.token,
        invite("bob", false),
    )
    .await;
    let bob = enroll(&h, "bob", out["enrollment_code"].as_str()).await;
    let out = ok(
        &h,
        "POST",
        "/v1/admin/users",
        &admin.token,
        invite("archive", true),
    )
    .await;
    let archive = enroll(&h, "archive", out["enrollment_code"].as_str()).await;
    for path in ["/v1/admin", "/v1/admin/audit"] {
        assert_eq!(h.get(path, Some(&bob.token)).await.0, 403);
    }

    let room = new_room(&h, &bob, "room", &[]).await;
    let dm = new_room(&h, &bob, "dm", &[&admin]).await;
    let policy = |record: &str, archive: Value| json!({ "registration": "invite", "record": record, "archive": archive });
    assert_eq!(
        code(
            &h,
            "POST",
            "/v1/admin/policy",
            &admin.token,
            policy("all", Value::Null)
        )
        .await
        .0,
        400
    );
    ok(
        &h,
        "POST",
        "/v1/admin/policy",
        &admin.token,
        policy("all", json!(archive.uid)),
    )
    .await;
    let seen = view(&h, &room, &bob).await;
    assert_eq!(seen["room"]["recorded"], true);
    assert!(
        seen["members"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["uid"] == archive.uid)
    );
    assert_eq!(view(&h, &dm, &bob).await["room"]["recorded"], false);
    let later = new_room(&h, &bob, "room", &[]).await;
    assert_eq!(view(&h, &later, &bob).await["room"]["recorded"], true);
    assert_eq!(
        code(
            &h,
            "POST",
            &format!("/v1/rooms/{room}/members"),
            &bob.token,
            json!({ "uid": archive.uid, "action": "kick" })
        )
        .await
        .0,
        403
    );
    ok(
        &h,
        "POST",
        "/v1/admin/policy",
        &admin.token,
        policy("none", Value::Null),
    )
    .await;
    assert_eq!(view(&h, &room, &bob).await["room"]["recorded"], false);

    let (_, all) = h.get("/v1/admin", Some(&admin.token)).await;
    assert_eq!(all["users"].as_array().unwrap().len(), 3);
    assert_eq!(
        all["rooms"].as_array().unwrap().len(),
        2,
        "direct messages are not listed"
    );
    ok(
        &h,
        "POST",
        &format!("/v1/admin/rooms/{later}"),
        &admin.token,
        json!({ "action": "destroy" }),
    )
    .await;
    assert_eq!(
        h.get(&format!("/v1/rooms/{later}"), Some(&bob.token))
            .await
            .0,
        404
    );
    ok(
        &h,
        "POST",
        &format!("/v1/admin/users/{}", bob.uid),
        &admin.token,
        json!({ "action": "disable" }),
    )
    .await;
    assert_eq!(h.get("/v1/me", Some(&bob.token)).await.0, 401);
    assert_eq!(
        sign_in(&h, "bob", &bob.auth, "passphrase", None).await.0,
        401
    );
    ok(
        &h,
        "POST",
        &format!("/v1/admin/users/{}", bob.uid),
        &admin.token,
        json!({ "action": "enable" }),
    )
    .await;
    assert_eq!(
        sign_in(&h, "bob", &bob.auth, "passphrase", None).await.0,
        200
    );
    let (_, log) = h.get("/v1/admin/audit", Some(&admin.token)).await;
    let text = log.to_string();
    for kind in [
        "admin_bootstrapped",
        "user_invited",
        "policy_changed",
        "room_destroyed",
        "user_disabled",
    ] {
        assert!(text.contains(kind), "{kind}");
    }
}
