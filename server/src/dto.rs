//! What the server sends: one type per response body and per live event.
//!
//! Request bodies sit next to the handlers that read them. Both directions are
//! listed in `contract/wire.json`, which the parity test at the end of this
//! file checks against these types and `web/tests/wire.test.ts` checks against
//! the TypeScript ones. Change a field in one place and a test names the other.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use crate::audit::Entry;
use crate::identity::{Kdf, OneTimeKey, SignedPrekey};
use crate::messaging::Envelope;
use crate::vault::Version;

#[derive(Serialize, Deserialize)]
pub struct Done {
    pub ok: bool,
}

pub const DONE: Done = Done { ok: true };

// ---------------------------------------------------------------- identity

#[derive(Serialize, Deserialize)]
pub struct PublicUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub account_pub: String,
}

#[derive(Serialize, Deserialize)]
pub struct UserWithDevices {
    #[serde(flatten)]
    pub user: PublicUser,
    pub devices: Vec<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Registered {
    pub token: String,
    pub expires: u64,
    pub user: PublicUser,
    pub device_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct AuthStarted {
    pub kdf: Kdf,
    pub challenge: String,
}

#[derive(Serialize, Deserialize)]
pub struct AuthFinished {
    pub token: String,
    pub expires: u64,
    pub user: PublicUser,
    pub wrapped_ak: String,
    pub device_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct PassphraseChanged {
    pub ok: bool,
    /// How many other sessions this ended.
    pub signed_out: usize,
}

#[derive(Serialize, Deserialize)]
pub struct OwnUser {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub account_pub: String,
    pub kdf: Kdf,
    pub created: u64,
}

#[derive(Serialize, Deserialize)]
pub struct OwnDevice {
    pub id: String,
    pub label: String,
    pub created: u64,
    pub last_seen: u64,
    pub ik_sign: String,
    pub current: bool,
}

#[derive(Serialize, Deserialize)]
pub struct Me {
    pub is_admin: bool,
    pub user: OwnUser,
    pub device_id: Option<String>,
    pub devices: Vec<OwnDevice>,
    pub prekeys: u64,
    pub expires: u64,
}

/// The grant is this browser's handle on the sign-in happening in the pop-up.
#[derive(Serialize, Deserialize)]
pub struct OidcStarted {
    pub url: String,
    pub grant: String,
}

#[derive(Serialize, Deserialize)]
pub struct OidcStatus {
    pub ready: bool,
    /// The linked account, once verified; null for someone new.
    pub username: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Reprovisioned {
    pub enrollment_code: String,
    pub expires: u64,
}

#[derive(Serialize, Deserialize)]
pub struct DeviceAdded {
    pub token: String,
    pub expires: u64,
    pub device_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct PrekeyCount {
    pub prekeys: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Bundle {
    pub device_id: String,
    pub ik_sign: String,
    pub ik_dh: String,
    pub cert: String,
    pub spk: SignedPrekey,
    pub opk: Option<OneTimeKey>,
}

#[derive(Serialize, Deserialize)]
pub struct Bundles {
    pub user: PublicUser,
    pub bundles: Vec<Bundle>,
}

#[derive(Serialize, Deserialize)]
pub struct AuditLog {
    pub genesis: String,
    pub head: String,
    pub count: u64,
    pub entries: Vec<Entry>,
}

// ------------------------------------------------------------------- vault

#[derive(Serialize, Deserialize)]
pub struct VaultItem {
    pub id: String,
    pub version: u32,
    pub created: u64,
    pub updated: u64,
    pub deleted: bool,
    pub destroyed: bool,
    pub data: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct VaultChanges {
    pub rev: u64,
    pub items: Vec<VaultItem>,
}

#[derive(Serialize, Deserialize)]
pub struct VaultSaved {
    pub version: u32,
    pub rev: u64,
    pub created: u64,
    pub updated: u64,
}

#[derive(Serialize, Deserialize)]
pub struct VaultRev {
    pub rev: u64,
}

#[derive(Serialize, Deserialize)]
pub struct VaultHistory {
    pub current: u32,
    pub versions: Vec<Version>,
}

#[derive(Serialize, Deserialize)]
pub struct VaultVersion {
    pub version: u32,
    pub data: String,
}

// ------------------------------------------------------------------- files

#[derive(Serialize, Deserialize)]
pub struct File {
    pub id: String,
    pub state: String,
    pub scope: String,
    pub chunks: u32,
    pub stored: u64,
    pub created: u64,
    pub expires: u64,
    pub link: bool,
    pub meta: String,
    pub wrapped_key: String,
}

#[derive(Serialize, Deserialize)]
pub struct FileList {
    pub files: Vec<File>,
}

#[derive(Serialize, Deserialize)]
pub struct FileCreated {
    pub id: String,
}

#[derive(Serialize, Deserialize)]
pub struct ChunkStored {
    pub n: u32,
    pub size: u64,
}

#[derive(Serialize, Deserialize)]
pub struct UploadStatus {
    pub state: String,
    pub present: Vec<u32>,
}

// --------------------------------------------------------------- messaging

#[derive(Serialize, Deserialize)]
pub struct Sent {
    pub id: String,
    pub ts: u64,
}

/// `detail` of a `device_mismatch` error: user id -> device ids.
#[derive(Serialize, Deserialize, Default)]
pub struct DeviceMismatch {
    pub missing: BTreeMap<String, Vec<String>>,
    pub deleted: BTreeMap<String, Vec<String>>,
}

#[derive(Serialize, Deserialize)]
pub struct ErrorBody {
    pub error: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

/// Every frame the server sends over the WebSocket.
#[derive(Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum ServerMsg {
    Ready {
        device: String,
        time: u64,
        prekeys: u64,
    },
    /// Queued envelopes, oldest first.
    Batch {
        items: Vec<Envelope>,
    },
    /// The queue has been sent.
    Synced,
    Msg {
        env: Envelope,
    },
    Sent {
        rid: u64,
        #[serde(flatten)]
        sent: Sent,
    },
    Failed {
        rid: u64,
        #[serde(flatten)]
        error: ErrorBody,
    },
    Pong {
        n: u64,
        time: u64,
    },
    /// Another connection of the same device took over.
    Replaced,
    /// Another device of this account changed something.
    Vault {
        rev: u64,
    },
    Files,
    Devices,
    Error {
        #[serde(flatten)]
        error: ErrorBody,
    },
    Invalid {
        message: String,
    },
}

impl ServerMsg {
    pub fn text(&self) -> String {
        serde_json::to_string(self).expect("live events serialise")
    }
}

// ------------------------------------------------------------------ server

#[derive(Serialize, Deserialize)]
pub struct SealInfo {
    pub r#type: String,
    pub shares: u8,
    pub threshold: u8,
    pub progress: u8,
}

#[derive(Serialize, Deserialize)]
pub struct Health {
    pub initialized: bool,
    pub sealed: bool,
    pub version: String,
    pub time: u64,
    pub dev: bool,
    pub seal: Option<SealInfo>,
    /// Unknown while sealed.
    pub term: Option<u32>,
}

#[derive(Serialize, Deserialize)]
pub struct Initialized {
    pub shares: Vec<String>,
    pub threshold: u8,
    pub operator_token: String,
}

#[derive(Serialize, Deserialize)]
pub struct Sealed {
    pub sealed: bool,
}

#[derive(Serialize, Deserialize)]
pub struct Rotated {
    pub term: u32,
}

#[derive(Serialize, Deserialize)]
pub struct Term {
    pub term: u32,
    pub created: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Counts {
    pub users: u64,
    pub devices: u64,
    pub vault_items: u64,
    pub files: u64,
    pub queued_messages: u64,
    pub tokens: u64,
}

#[derive(Serialize, Deserialize)]
pub struct ServerStatus {
    pub term: u32,
    pub terms: Vec<Term>,
    pub encryptions_since_unseal: u64,
    pub uptime_s: u64,
    pub connections: usize,
    pub db_bytes: u64,
    pub counts: Counts,
}

#[cfg(test)]
mod parity {
    use super::*;
    use crate::{barrier, files, identity, messaging, sys, vault};
    use serde::de::DeserializeOwned;
    use serde_json::{Map, json};
    use std::collections::BTreeSet;

    struct Schema {
        types: Map<String, Value>,
        seen: BTreeSet<String>,
    }

    impl Schema {
        fn load() -> Self {
            let types = serde_json::from_str(include_str!("../../contract/wire.json")).unwrap();
            Schema {
                types,
                seen: BTreeSet::new(),
            }
        }

        /// An example value of a type expression. The grammar is described in
        /// `web/src/client/wire.ts`.
        fn value(&self, ty: &str) -> Value {
            if let Some(inner) = ty.strip_suffix("|null") {
                return self.value(inner);
            }
            if let Some(inner) = ty.strip_prefix("{}") {
                return json!({ "key": self.value(inner) });
            }
            if let Some(inner) = ty.strip_suffix("[]") {
                return json!([self.value(inner)]);
            }
            if let Some(rest) = ty.strip_prefix('\'') {
                return json!(rest.split('\'').next().unwrap());
            }
            match ty {
                "string" => json!("text"),
                "number" => json!(1),
                "boolean" => json!(true),
                "json" => json!({ "any": 1 }),
                name => self.object(name),
            }
        }

        fn fields(&self, name: &str) -> Vec<(String, String, bool)> {
            let fields = self
                .types
                .get(name)
                .unwrap_or_else(|| panic!("{name} is not in wire.json"));
            let fields = fields.as_object().unwrap().iter();
            fields
                .map(|(k, ty)| {
                    let key = k.trim_end_matches('?').to_string();
                    (key, ty.as_str().unwrap().to_string(), k.ends_with('?'))
                })
                .collect()
        }

        fn object(&self, name: &str) -> Value {
            let fields = self.fields(name).into_iter();
            Value::Object(fields.map(|(k, ty, _)| (k, self.value(&ty))).collect())
        }

        /// A full example must survive a trip through the Rust type unchanged:
        /// a missing, extra, renamed or retyped field on either side shows.
        fn check<T: Serialize + DeserializeOwned>(&mut self, name: &str) -> T {
            let trip = |v: &Value| {
                let typed: T = serde_json::from_value(v.clone())
                    .unwrap_or_else(|e| panic!("{name}: {e}\n{v}"));
                assert_eq!(&serde_json::to_value(&typed).unwrap(), v, "{name}");
                typed
            };
            let full = self.object(name);
            for (key, ty, optional) in self.fields(name) {
                let mut other = full.clone();
                let fields = other.as_object_mut().unwrap();
                if ty.ends_with("|null") {
                    fields.insert(key.clone(), Value::Null);
                    trip(&other);
                }
                let fields = other.as_object_mut().unwrap();
                fields.remove(&key);
                if optional {
                    let absent = serde_json::from_value::<T>(other);
                    assert!(absent.is_ok(), "{name}.{key} must be optional");
                }
            }
            self.seen.insert(name.to_string());
            trip(&full)
        }
    }

    /// No wildcard: a new live event does not compile until it is listed here.
    fn event_name(m: &ServerMsg) -> &'static str {
        match m {
            ServerMsg::Ready { .. } => "ready",
            ServerMsg::Batch { .. } => "batch",
            ServerMsg::Synced => "synced",
            ServerMsg::Msg { .. } => "msg",
            ServerMsg::Sent { .. } => "sent",
            ServerMsg::Failed { .. } => "failed",
            ServerMsg::Pong { .. } => "pong",
            ServerMsg::Replaced => "replaced",
            ServerMsg::Vault { .. } => "vault",
            ServerMsg::Files => "files",
            ServerMsg::Devices => "devices",
            ServerMsg::Error { .. } => "error",
            ServerMsg::Invalid { .. } => "invalid",
        }
    }

    #[test]
    fn rust_types_match_the_wire_schema() {
        let mut s = Schema::load();
        macro_rules! check {
            ($($name:literal: $ty:ty),* $(,)?) => { $( s.check::<$ty>($name); )* };
        }
        check! {
            "Done": Done,
            "Kdf": Kdf,
            "SignedPrekey": SignedPrekey,
            "OneTimeKey": OneTimeKey,
            "DeviceReq": identity::DeviceReq,
            "RegisterReq": identity::RegisterReq,
            "StartReq": identity::StartReq,
            "FinishReq": identity::FinishReq,
            "PassphraseReq": identity::PassphraseReq,
            "RecoveryReq": identity::RecoveryReq,
            "AddDeviceReq": identity::AddDeviceReq,
            "PrekeyReq": identity::PrekeyReq,
            "LookupReq": identity::LookupReq,
            "BundleReq": identity::BundleReq,
            "PublicUser": PublicUser,
            "UserWithDevices": UserWithDevices,
            "Registered": Registered,
            "AuthStarted": AuthStarted,
            "AuthFinished": AuthFinished,
            "PassphraseChanged": PassphraseChanged,
            "OwnUser": OwnUser,
            "OwnDevice": OwnDevice,
            "Me": Me,
            "OidcPollReq": crate::oidc::Poll,
            "OidcStarted": OidcStarted,
            "OidcStatus": OidcStatus,
            "ReprovisionReq": identity::ResetReq,
            "Reprovisioned": Reprovisioned,
            "DeviceAdded": DeviceAdded,
            "PrekeyCount": PrekeyCount,
            "Bundle": Bundle,
            "Bundles": Bundles,
            "AuditEntry": Entry,
            "AuditLog": AuditLog,
            "VaultPutReq": vault::PutReq,
            "VaultItem": VaultItem,
            "VaultChanges": VaultChanges,
            "VaultSaved": VaultSaved,
            "VaultRev": VaultRev,
            "Version": Version,
            "VaultHistory": VaultHistory,
            "VaultVersion": VaultVersion,
            "FileCreateReq": files::CreateReq,
            "FileCompleteReq": files::CompleteReq,
            "FileLinkReq": files::LinkReq,
            "File": File,
            "FileList": FileList,
            "FileCreated": FileCreated,
            "ChunkStored": ChunkStored,
            "UploadStatus": UploadStatus,
            "Envelope": Envelope,
            "SendReq": messaging::SendReq,
            "Sent": Sent,
            "DeviceMismatch": DeviceMismatch,
            "ErrorBody": ErrorBody,
            "SealInfo": SealInfo,
            "Health": Health,
            "InitReq": sys::InitReq,
            "Initialized": Initialized,
            "UnsealReq": sys::UnsealReq,
            "UnsealStatus": barrier::UnsealStatus,
            "Sealed": Sealed,
            "Rotated": Rotated,
            "Term": Term,
            "Counts": Counts,
            "ServerStatus": ServerStatus,
            "ClientMsg.auth": messaging::ClientMsg,
            "ClientMsg.ack": messaging::ClientMsg,
            "ClientMsg.send": messaging::ClientMsg,
            "ClientMsg.ping": messaging::ClientMsg,
        }
        for t in [
            "ready", "batch", "synced", "msg", "sent", "failed", "pong", "replaced", "vault",
            "files", "devices", "error", "invalid",
        ] {
            let msg: ServerMsg = s.check(&format!("ServerMsg.{t}"));
            assert_eq!(event_name(&msg), t);
        }
        let listed: BTreeSet<String> = s.types.keys().cloned().collect();
        assert_eq!(listed, s.seen, "every type in wire.json is checked");
    }
}
