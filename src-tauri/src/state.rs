//! Shared app state: the one `matrix-sdk` `Client`, behind an async lock, that
//! every command reads. `require_client` is the most-reused helper — the native
//! equivalent of the web layer's `requireClient`: it returns the signed-in client
//! or a `NotAuthenticated` error, so commands start with `let client =
//! state.require_client().await?;` and never hand-check.

use crate::error::AppError;
use matrix_sdk::ruma::{OwnedRoomId, RoomId};
use matrix_sdk::Client;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{oneshot, Mutex};
use tokio::task::JoinHandle;

/// An SSO sign-in awaiting its loopback callback. `login_sso_start` stashes this; `login_sso_complete`
/// takes it and awaits `rx` for the `(state, loginToken)` the loopback listener captured.
pub struct PendingSso {
    pub state: String,
    pub server: String,
    pub rx: oneshot::Receiver<(String, String)>,
}

#[derive(Default)]
pub struct AppState {
    /// `None` until `login_password` establishes a session; cleared by `logout`.
    /// `Client` is cheaply cloneable (an `Arc` inside), so callers clone it out of
    /// the lock and release the lock immediately.
    pub client: Mutex<Option<Client>>,
    /// The background sync-forwarder task, so logout can abort it (the `/sync`
    /// loop is authenticated and would otherwise outlive the session).
    pub sync_task: Mutex<Option<JoinHandle<()>>>,
    /// The `(server, username)` this run's per-account store was built with — the EXACT key,
    /// captured at login/restore. Authoritative for the logout purge because it's independent of
    /// the best-effort session persist: if `save_session` failed, `load_session` is empty and the
    /// canonical localpart can miss the store for 3pid/case-different login ids (P2/P3).
    pub active_account: Mutex<Option<(String, String)>>,
    /// An in-flight SSO sign-in (loopback listener + CSRF state), between `login_sso_start` and
    /// `login_sso_complete`. At most one at a time — a new start replaces any stale attempt.
    pub pending_sso: Mutex<Option<PendingSso>>,
    /// True while a background stay-signed-in restore is in flight. `current_session` returns the
    /// identity from the persisted session IMMEDIATELY (so the shell renders) and finishes building
    /// the client (which eagerly loads every room — slow for a big account) off the critical path.
    /// `require_client` waits for it instead of erroring as "signed out", so the room list + other
    /// queries just stream in once the client lands.
    pub restoring: AtomicBool,
    /// Bumped on every logout AND every new login. The background restore captures its value when
    /// it starts and `commit_restore` refuses to install its client if the value changed since — so
    /// a restore that finishes AFTER a logout / a newer login can't resurrect or overwrite the live
    /// session (audit-5 P1).
    pub restore_generation: AtomicU64,
    /// Handle to the in-flight background restore task, so logout / a new login can abort it early
    /// (belt-and-braces with the generation check).
    pub restore_task: Mutex<Option<JoinHandle<()>>>,
    /// Serializes lifecycle transitions that bump/check `restore_generation` with the restore task /
    /// pending-store slots. Without this, a stale login can pass a generation check and then have a
    /// logout/newer login interleave before it records its task/key.
    pub restore_lifecycle: Mutex<()>,
    /// Per-room live-timeline subscription tasks. `get_timeline` starts one the first time a room's
    /// timeline is read; it holds a subscribed matrix-sdk-ui Timeline and emits `timeline.event` as
    /// reactions / edits / messages aggregate, so the open room updates live. Aborted on logout.
    pub timeline_tasks: Mutex<HashMap<OwnedRoomId, JoinHandle<()>>>,
    /// `(server, username)` of a store a background LOGIN has opened but not yet committed. During
    /// that pre-install window there is no active account or installed client, so a logout / a
    /// different-account login couldn't otherwise find the freshly-created encrypted store to purge.
    /// Cleared once the login installs (the store becomes the live `active_account`) — audit-6 P2.
    pub pending_store: Mutex<Option<(String, String)>>,
    /// True while the post-install cross-signing setup is still running (it happens AFTER
    /// `commit_restore` so a slow SSO-UIA step-up can't hold the whole session install hostage —
    /// audit-7 P2). `bootstrap_encryption` waits on this before enabling the passphrase-derived
    /// recovery (Codex P0 #2), so the passphrase-enable re-encrypts cross-signing secrets that
    /// actually exist. Cleared by the setup task, and by any supersede (logout / newer login) since
    /// they abort that task.
    pub encryption_setup_pending: AtomicBool,
    /// How the LIVE session authenticated (`"password"` / `"sso"`), installed by `commit_restore`
    /// alongside the client. The authoritative source for `current_session`'s fast path — the
    /// persisted copy is best-effort (a keychain save can fail, or a stale session can linger), so
    /// reading it for a live client could misreport an SSO session as password and break the
    /// devices dialog's IdP re-auth affordance (audit-7 P2). Persisted auth type is used only for
    /// the relaunch restore, where it's the ONLY source. Cleared on teardown.
    pub active_auth_type: Mutex<Option<String>>,
    /// Board comment windows this session holds, per room.
    ///
    /// Above the per-room stores the board layer rebuilds on every remount: a
    /// cache inside one of those would be discarded by the first re-render and
    /// walk the room's history again from scratch. Cleared on logout, and a
    /// room is dropped when the user leaves it.
    pub comment_cache: Mutex<CommentCache>,
    /// Per-room typing state (`m.typing`), the REPLACE-semantics user list plus
    /// when it was last observed (epoch ms). The SDK keeps no current typing
    /// state — the sync bridge's typing handler maintains this as events
    /// arrive; `get_typing` reads it. Cleared on logout.
    pub typing: Mutex<HashMap<OwnedRoomId, (Vec<String>, i64)>>,
}

/// Every room's comment state, under ONE lock.
///
/// Windows and removals together rather than in two mutexes: a commit has to
/// filter a load's result against what a redaction removed AND write the
/// window, and doing that across two locks is a race with the redaction — the
/// filter reads a set the redaction then adds to before the write lands, and
/// the comment the user just deleted is merged straight back in.
#[derive(Default)]
pub struct CommentCache {
    windows: HashMap<OwnedRoomId, RoomCommentWindow>,
    /// Events a redaction has taken away, per room.
    ///
    /// Deleting from the window alone loses a redaction that lands while a load
    /// is on the wire: that load's response was assembled before the redaction
    /// and still carries the event, so it merges it back the moment it commits.
    /// Every load's result is filtered through this instead.
    ///
    /// Kept ONLY for rooms this cache holds or is loading, by the same rule as
    /// `mark_comments_stale`: redactions arrive for every room the user is in,
    /// and a set per room nobody has opened would grow until logout — while a
    /// room read later crawls the server's own history, which no longer carries
    /// the redacted event at all.
    removed: HashMap<OwnedRoomId, HashSet<String>>,
}

/// A live window's identity, unique for the life of the process.
///
/// Minted rather than counted per room. A load holds one of these across an
/// unlocked network request, and the room it started in can be dropped and read
/// again before it comes back; a value that a later window could also hold —
/// even one that room had never used — would let the abandoned load commit into
/// the window that replaced its own.
///
/// Minting IS what constructing one means, so a window cannot be built without
/// a fresh identity and there is no default value two of them could share.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct WindowToken(u64);

impl Default for WindowToken {
    fn default() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self(NEXT.fetch_add(1, Ordering::Relaxed))
    }
}

/// One room's board comments, and how far back they reach.
#[derive(Default)]
pub struct RoomCommentWindow {
    /// This window's identity, which a load captures before going to the
    /// network and `commit_comment_load` compares against on the way back.
    ///
    /// ON THE WINDOW rather than in a map beside it, so that dropping the
    /// window drops everything the cache knows about the room. A per-room
    /// counter has to outlive the window it describes — it is the thing being
    /// compared — so a session accumulates a room id per leave and per account
    /// change and never gives one back.
    pub token: WindowToken,
    /// By event id, so a re-read overlapping what is held merges rather than
    /// duplicates.
    pub by_id: HashMap<String, crate::dto::BoardCommentEventDto>,
    /// Where the next window back begins, or `None` at the room's start.
    pub next: Option<String>,
    /// Whether a load walked back until the server had nothing older to offer.
    /// The only thing that licenses reporting the history as whole.
    pub complete: bool,
    /// Whether a window load has ever completed for this room.
    pub loaded: bool,
    /// Every comment signal this room has received since it was first touched.
    ///
    /// A COUNT, not a flag. A load that clears a flag it did not cover loses
    /// the comment that set it: the signal arrives while the request is on the
    /// wire, the response cannot contain it, and clearing on completion reports
    /// the room current without it.
    pub signals: u64,
    /// The `signals` value the last recent-end load actually covered.
    pub fetched: u64,
    /// How many windows back this history reaches.
    pub walked: usize,
    /// Room-key arrivals this room has seen since it was first touched.
    ///
    /// A COUNT for the same reason `signals` is one: a batch arriving while a
    /// rebuild is on the wire is not covered by that rebuild's response, and a
    /// flag cleared on completion loses it. What that batch made readable sits
    /// in an older window, which a top-up never revisits.
    pub keys: u64,
    /// The `keys` value the last rebuilding load actually covered.
    pub rebuilt: u64,
    /// Bumped by every load that moved the far end.
    ///
    /// Two loads can walk backwards at once — an older-window request and a
    /// key-triggered rebuild — and they plan from different depths. Whichever
    /// commits second would otherwise overwrite the other's continuation and
    /// depth with its own, which is a REGRESSION when the loser planned from
    /// the shallower history: the next key arrival then rebuilds too little
    /// and misses the deeper window again.
    pub far_end: u64,
}

impl RoomCommentWindow {
    /// Whether a comment has arrived that no load has fetched.
    pub fn stale(&self) -> bool {
        self.signals != self.fetched
    }

    /// Whether keys have arrived that no walk has revisited the history for.
    pub fn needs_rebuild(&self) -> bool {
        self.keys != self.rebuilt
    }
}

/// Which end of the history a load fetched — and so what it may report.
///
/// The same three intents the web cache uses, for the same reason: the three
/// combinations that exist are not the four two booleans permit.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CommentLoadKind {
    /// A walk from the newest end covering `windows` windows' worth of pages.
    ///
    /// Carries its depth because a REBUILD is one of these: it re-walks as far
    /// as the reader had paged, in one crawl. A `Window` that assumed depth one
    /// would file that walk as a single window, and the next key arrival would
    /// rewind one window into a history several deep — missing again exactly
    /// what the rebuild existed to recover.
    Window { windows: usize },
    /// One window further back: moves the far end, looks at nothing recent.
    Older,
    /// A re-read of the newest end: covers it, says nothing about the far end.
    Recent,
}

fn dropped_while_loading() -> AppError {
    AppError::of(
        "NotFound",
        "This room's comments were dropped while loading",
    )
}

/// A load's claim on a room, taken before it goes to the network.
pub struct CommentLoad {
    token: WindowToken,
    signals: u64,
    keys: u64,
    far_end: u64,
}

/// What a read of a room's comments should do.
pub enum CommentReadPlan {
    /// Nothing held: fetch the newest window.
    FirstWindow,
    /// Held, and nothing has arrived since: answer from memory.
    Held,
    /// Held, but a comment has arrived that no load covered.
    TopUp,
    /// Held, but keys arrived — walk this many windows again from the newest
    /// end, because what was skipped is not at the recent one.
    Rebuild(usize),
}

impl AppState {
    /// Marks a room's held comments as no longer current.
    ///
    /// ONLY a room this cache is holding OR loading. Comment signals arrive for
    /// every room the user is in, and counting the rest would grow an entry per
    /// room until logout — while a room nobody has opened re-walks from the
    /// server anyway the first time it is read. A load creates its entry before
    /// going to the network, precisely so a signal arriving while it runs is
    /// counted rather than dropped for want of one.
    pub async fn mark_comments_stale(&self, room_id: &RoomId) {
        let mut cache = self.comment_cache.lock().await;
        if let Some(window) = cache.windows.get_mut(room_id) {
            window.signals += 1;
        }
    }

    /// Marks a room's held comments as needing to be walked again from scratch.
    ///
    /// For room keys arriving. What is held was parsed from events this client
    /// could read at the time, and an event it could NOT read was skipped — on
    /// any page of any window already walked. Re-reading the newest page never
    /// revisits those: the continuation moved past them, and the comment stays
    /// missing for as long as the session lasts.
    pub async fn mark_comments_for_rebuild(&self, room_id: &RoomId) {
        let mut cache = self.comment_cache.lock().await;
        if let Some(window) = cache.windows.get_mut(room_id) {
            // Both: what became readable is older history, and the room is also
            // not current until something fetches it.
            window.signals += 1;
            window.keys += 1;
        }
    }

    /// Claims a room for a load about to go to the network.
    pub async fn begin_comment_load(&self, room_id: &RoomId) -> CommentLoad {
        let mut cache = self.comment_cache.lock().await;
        let window = cache.windows.entry(room_id.to_owned()).or_default();
        CommentLoad {
            token: window.token,
            signals: window.signals,
            keys: window.keys,
            far_end: window.far_end,
        }
    }

    /// Folds a load's result in, or refuses if the room was dropped meanwhile.
    ///
    /// The token comparison, the redaction filter and the write all happen
    /// under the SAME lock acquisition. Splitting them lets a leave and a
    /// re-join land in between — the abandoned crawl then commits into the room
    /// that replaced the one it started in — or a redaction land between the
    /// filter and the merge, putting back the comment it just took away.
    pub async fn commit_comment_load(
        &self,
        room_id: &RoomId,
        load: CommentLoad,
        kind: CommentLoadKind,
        found: Vec<crate::dto::BoardCommentEventDto>,
        next: Option<String>,
    ) -> Result<(), AppError> {
        let mut guard = self.comment_cache.lock().await;
        let cache = &mut *guard;
        // The room was left, or the session ended, while this was on the wire.
        // Committing would put back what the user or the logout removed.
        let Some(window) = cache.windows.get_mut(room_id) else {
            return Err(dropped_while_loading());
        };
        // A DIFFERENT window stands where this load began: the room was dropped
        // and something has since read it again. Tokens are never reused, so a
        // window created after this load started can never answer to its claim.
        if window.token != load.token {
            return Err(dropped_while_loading());
        }
        let gone = cache.removed.get(room_id);
        for comment in found {
            // Filtered on the way IN. A redaction that landed while this was on
            // the wire is not reflected in a response the server assembled
            // before it, and merging that response would undo a removal the
            // user has already watched take effect.
            if gone.is_some_and(|gone| gone.contains(&comment.event_id)) {
                continue;
            }
            window.by_id.insert(comment.event_id.clone(), comment);
        }
        // SUPERSEDED: another backwards walk committed while this one was on
        // the wire. Its comments are still real and are merged above — a load
        // never fetches anything that should not be held — but its view of how
        // far back the history reaches is older than what is already recorded,
        // and writing it would undo the other load's progress.
        let superseded = kind != CommentLoadKind::Recent && load.far_end != window.far_end;
        if kind != CommentLoadKind::Recent && !superseded {
            // Only a load that walked backwards moves the far end.
            window.complete = next.is_none();
            window.next = next;
            window.loaded = true;
            window.far_end += 1;
            match kind {
                CommentLoadKind::Older => window.walked += 1,
                CommentLoadKind::Window { windows } => {
                    // A walk from the newest end IS the history's depth — as
                    // deep as it actually went, which for a rebuild is as deep
                    // as the reader had paged.
                    window.walked = windows.max(1);
                    // Advanced to what this walk COVERED. Keys arriving while
                    // it ran made something readable in a window it had already
                    // passed, so the room still needs rebuilding.
                    window.rebuilt = load.keys;
                }
                CommentLoadKind::Recent => {}
            }
        }
        if kind != CommentLoadKind::Older {
            // Advanced to what this load COVERED, not to now. A signal that
            // arrived while it ran is not in the response, so the room stays
            // stale and the next read fetches it.
            window.fetched = load.signals;
        }
        Ok(())
    }

    /// What a read of this room should do.
    pub async fn comment_read_plan(&self, room_id: &RoomId) -> CommentReadPlan {
        let cache = self.comment_cache.lock().await;
        match cache.windows.get(room_id) {
            Some(window) if window.loaded && window.needs_rebuild() => {
                CommentReadPlan::Rebuild(window.walked)
            }
            Some(window) if window.loaded && window.stale() => CommentReadPlan::TopUp,
            Some(window) if window.loaded => CommentReadPlan::Held,
            _ => CommentReadPlan::FirstWindow,
        }
    }

    /// A room's held comments, or `None` if it holds none.
    pub async fn comment_window<T>(
        &self,
        room_id: &RoomId,
        read: impl FnOnce(&RoomCommentWindow) -> T,
    ) -> Option<T> {
        Some(read(self.comment_cache.lock().await.windows.get(room_id)?))
    }

    /// Drops comments a redaction has taken away.
    ///
    /// ONLY a room this cache is holding OR loading, for the reason
    /// `mark_comments_stale` gives: redactions arrive for every room the user
    /// is in, and remembering them for rooms nobody has opened grows an entry
    /// per room until logout — while a room read later crawls the server's own
    /// history, which no longer carries the redacted event.
    pub async fn drop_redacted_comments(&self, room_id: &RoomId, event_ids: &[String]) -> bool {
        let mut guard = self.comment_cache.lock().await;
        let cache = &mut *guard;
        let Some(window) = cache.windows.get_mut(room_id) else {
            return false;
        };
        let mut removed_a_comment = false;
        for event_id in event_ids {
            // Whether any of these was a COMMENT, which only this cache can
            // answer: a redaction event says what it removes, not what that
            // was. Reported back so the sync loop can tell a deleted comment
            // from the far commoner deleted message — one has to reach the
            // board surface, and the other must not make it re-read.
            removed_a_comment |= window.by_id.remove(event_id).is_some();
        }
        // REMEMBERED as well as removed, and remembered even when the window
        // holds nothing yet. A load claimed this room before going to the
        // network and is carrying a response the server assembled before this
        // redaction; without a record here it merges the event back in on
        // commit, and the comment reappears after the user watched it go.
        let gone = cache.removed.entry(room_id.to_owned()).or_default();
        for event_id in event_ids {
            gone.insert(event_id.clone());
        }
        removed_a_comment
    }

    /// Drops a room's comments: a leave, a tombstone.
    pub async fn forget_comments(&self, room_id: &RoomId) {
        let mut cache = self.comment_cache.lock().await;
        // Removing the window is what strands a crawl already on the wire: its
        // claim names a token that no longer exists, and the next window for
        // this room is minted a fresh one that claim can never match. Nothing
        // is kept behind to remember the room by.
        cache.windows.remove(room_id);
        // What a redaction removed goes with the history it described. A
        // re-join reads a fresh history from the server, which does not carry
        // those events either.
        cache.removed.remove(room_id);
    }

    /// Drops every room's: logout, or a different account.
    pub async fn clear_comments(&self) {
        let mut cache = self.comment_cache.lock().await;
        cache.windows.clear();
        cache.removed.clear();
    }

    /// Record a room's typing set (REPLACE semantics), stamping the observation time.
    pub async fn set_typing(&self, room_id: OwnedRoomId, user_ids: Vec<String>) {
        let now_ms: i64 = matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().0.into();
        self.typing.lock().await.insert(room_id, (user_ids, now_ms));
    }

    /// A room's typing set and when it was observed — empty/0 when never seen.
    pub async fn typing_for(&self, room_id: &RoomId) -> (Vec<String>, i64) {
        self.typing
            .lock()
            .await
            .get(room_id)
            .cloned()
            .unwrap_or_default()
    }

    /// Drops every room's typing state: logout, or a different account.
    pub async fn clear_typing(&self) {
        self.typing.lock().await.clear();
    }

    pub async fn require_client(&self) -> Result<Client, AppError> {
        // Fast path: signed in.
        if let Some(client) = self.client.lock().await.clone() {
            return Ok(client);
        }
        // A background restore OR a fresh login's first sync may be finishing (both return the
        // session before the client is installed). Wait rather than erroring — the caller (room
        // list, etc.) then resolves once the client lands instead of flashing "signed out". Bounded
        // (~30s) so a stuck restore can't hang a command forever, but generous enough to cover a
        // FRESH login's full initial sync of a big account; the flag is always cleared when it ends.
        if self.restoring.load(Ordering::Relaxed) {
            for _ in 0..300 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                if let Some(client) = self.client.lock().await.clone() {
                    return Ok(client);
                }
                if !self.restoring.load(Ordering::Relaxed) {
                    break;
                }
            }
        }
        self.client
            .lock()
            .await
            .clone()
            .ok_or_else(|| AppError::of("NotAuthenticated", "Not signed in"))
    }

    /// Mark a background restore as in-flight (true) or finished (false).
    pub fn set_restoring(&self, value: bool) {
        self.restoring.store(value, Ordering::Relaxed);
    }

    /// Mark the post-install E2EE bootstrap as in-flight (true) or settled (false).
    pub fn set_encryption_setup_pending(&self, value: bool) {
        self.encryption_setup_pending
            .store(value, Ordering::Relaxed);
    }

    /// Wait (bounded) for the post-install cross-signing setup to settle, returning whether it
    /// SETTLED in time. `bootstrap_encryption` fails CLOSED on a `false` (timeout) result (Codex
    /// #3): it must not enable recovery while cross-signing might still be in flight. The bound
    /// covers the SSO-UIA step-up's ~2-minute browser poll with headroom; the flag is cleared on
    /// every exit path (setup done/failed, or a supersede aborting it), so this can't hang
    /// indefinitely. NB: `true` means "no longer in flight", NOT "succeeded" — the caller then
    /// confirms the actual cross-signing status via the SDK before enabling recovery.
    pub async fn wait_encryption_setup(&self) -> bool {
        for _ in 0..1800 {
            if !self.encryption_setup_pending.load(Ordering::Relaxed) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    /// Claim the restore slot: returns true if THIS caller should start the background restore
    /// (the flag was previously false), false if one is already in flight.
    pub fn claim_restore(&self) -> bool {
        !self.restoring.swap(true, Ordering::AcqRel)
    }

    /// The current restore generation (captured by a background restore when it starts).
    pub fn restore_generation(&self) -> u64 {
        self.restore_generation.load(Ordering::Acquire)
    }

    /// Invalidate any in-flight restore/login (called by a NEW login — password OR SSO — before it
    /// installs its own client), so a stale `commit_restore` sees the bumped generation and refuses
    /// to install. Aborts AND AWAITS the restore/login task (so it can no longer write to a store),
    /// then TAKES and RETURNS the pending store it may have opened so the superseding caller can
    /// purge that now-orphaned store — the SSO path installs its own active account, so without this
    /// a superseded password login's store would be preferred-away and left on disk (audit-6 P2).
    /// (Logout uses `teardown_session`, which does this AND the client teardown atomically.)
    pub async fn invalidate_restore(&self) -> Option<(String, String)> {
        let _lifecycle = self.restore_lifecycle.lock().await;
        self.restore_generation.fetch_add(1, Ordering::AcqRel);
        self.restoring.store(false, Ordering::Relaxed);
        // The aborted task below can no longer clear this itself — the superseder owns it now.
        self.encryption_setup_pending
            .store(false, Ordering::Relaxed);
        if let Some(handle) = self.restore_task.lock().await.take() {
            handle.abort();
            // Await the cancellation so the old task can no longer WRITE to (recreate) the store we
            // are about to purge/reuse. Safe: an aborted task unwinds at its next await without
            // acquiring any lock, so this can't deadlock.
            let _ = handle.await;
        }
        self.pending_store.lock().await.take()
    }

    /// Tear down the live session for logout ATOMICALLY w.r.t. `commit_restore`: both hold the
    /// client lock for their whole critical section, so an in-flight background restore either sees
    /// the bumped generation (under this same lock) and installs nothing, or has fully completed
    /// before we tear it down. Without this, logout could clear the client but miss a sync task the
    /// restore writes a moment later — leaving an authenticated /sync loop running after logout
    /// (audit-5 P2). Returns `(active_account, client, pending_store)`: the account key + client for
    /// the caller's purge / server-side sign-out, plus the pending store of a login torn down before
    /// it installed (no client / active account exists to derive its key — audit-6 P2).
    #[allow(clippy::type_complexity)]
    pub async fn teardown_session(
        &self,
    ) -> (
        Option<(String, String)>,
        Option<Client>,
        Option<(String, String)>,
    ) {
        let _lifecycle = self.restore_lifecycle.lock().await;
        let mut client_slot = self.client.lock().await;
        self.restore_generation.fetch_add(1, Ordering::AcqRel);
        self.restoring.store(false, Ordering::Relaxed);
        // The aborted task below can no longer clear this itself — logout owns it now.
        self.encryption_setup_pending
            .store(false, Ordering::Relaxed);
        if let Some(handle) = self.restore_task.lock().await.take() {
            handle.abort();
            // Await the cancellation BEFORE we take the pending store below, so a login task caught
            // mid-store-write is fully stopped and can't recreate the store after the caller purges
            // it. Safe under the held client lock: an aborted task unwinds at its next await without
            // acquiring that lock (it's being cancelled, not running commit_restore), so no deadlock.
            let _ = handle.await;
        }
        if let Some(handle) = self.sync_task.lock().await.take() {
            handle.abort();
        }
        self.abort_timeline_tasks().await; // stop live-timeline subscriptions on the outgoing client
        let active = self.active_account.lock().await.take();
        *self.active_auth_type.lock().await = None; // no live session → no live auth type
        let pending = self.pending_store.lock().await.take();
        (active, client_slot.take(), pending)
    }

    /// Whether a live-timeline subscription task is already running for this room.
    pub async fn has_timeline_task(&self, room_id: &RoomId) -> bool {
        self.timeline_tasks.lock().await.contains_key(room_id)
    }

    /// Register a room's live-timeline subscription task, aborting any prior one (a raced duplicate).
    pub async fn set_timeline_task(&self, room_id: OwnedRoomId, handle: JoinHandle<()>) {
        if let Some(previous) = self.timeline_tasks.lock().await.insert(room_id, handle) {
            previous.abort();
        }
    }

    /// Atomically claim the lifecycle slot for a background persisted-session restore. The caller
    /// already set `restoring` via `claim_restore`; this verifies no logout/new login landed before
    /// the task handle was recorded. If stale, the task is aborted and no shared slot is mutated; the
    /// superseding lifecycle owns the restoring flag from that point.
    pub async fn claim_restore_task(&self, generation: u64, handle: JoinHandle<()>) -> bool {
        let _lifecycle = self.restore_lifecycle.lock().await;
        if self.restore_generation.load(Ordering::Acquire) != generation {
            handle.abort();
            return false;
        }
        if let Some(previous) = self.restore_task.lock().await.replace(handle) {
            previous.abort();
        }
        true
    }

    /// Atomically claim the lifecycle slot for a fresh login install. This couples the generation
    /// check with `pending_store`, `restoring`, and `restore_task` updates, so logout / a newer login
    /// cannot interleave between "still current" and recording the key/task it must later clean up.
    /// `pre_store` runs UNDER the same lifecycle lock once the claim succeeds — it's the login's
    /// device-continuity disk work (mismatch purge + device remembers), which must never execute for
    /// a superseded login (it could delete the newer login's store) nor race a superseder's own
    /// reads/writes (audit-7 P1).
    pub async fn claim_session_install(
        &self,
        generation: u64,
        account: (String, String),
        handle: JoinHandle<()>,
        pre_store: impl FnOnce() + Send,
    ) -> bool {
        let _lifecycle = self.restore_lifecycle.lock().await;
        if self.restore_generation.load(Ordering::Acquire) != generation {
            handle.abort();
            return false;
        }
        *self.pending_store.lock().await = Some(account);
        self.restoring.store(true, Ordering::Relaxed);
        if let Some(previous) = self.restore_task.lock().await.replace(handle) {
            previous.abort();
        }
        pre_store();
        true
    }

    /// Atomically install a completed background restore — the client + its sync task + the account
    /// key + how it authenticated — but ONLY if the generation still matches (no logout / newer
    /// login since it started). Holding the client lock for the whole install serializes it against
    /// logout/login teardown, so an aborted-but-raced restore can't resurrect the session. Returns
    /// false (and aborts the passed sync task) when superseded.
    ///
    /// `mark_encryption_setup_pending` sets the post-install cross-signing-setup flag UNDER the
    /// client lock, BEFORE the client is published (Codex race #2). `require_client` reads the client
    /// through the SAME lock, so a concurrent `bootstrap_encryption` can never observe a published
    /// client with the flag still false and skip its fail-closed wait. Only the FRESH-LOGIN path
    /// passes true; a relaunch restore of an already-set-up account runs no cross-signing setup and
    /// must NOT strand the flag true (nothing would clear it).
    pub async fn commit_restore(
        &self,
        generation: u64,
        account: (String, String),
        auth_type: &str,
        client: Client,
        sync: JoinHandle<()>,
        mark_encryption_setup_pending: bool,
    ) -> bool {
        let mut client_slot = self.client.lock().await;
        if self.restore_generation.load(Ordering::Acquire) != generation {
            sync.abort(); // superseded — don't leak the sync we spawned
            return false;
        }
        *self.active_account.lock().await = Some(account);
        *self.active_auth_type.lock().await = Some(auth_type.to_string());
        if let Some(previous) = self.sync_task.lock().await.replace(sync) {
            previous.abort();
        }
        self.abort_timeline_tasks().await; // a restored client also replaces any prior subscriptions

        // Set the setup-pending flag before publishing the client, still under the client lock, so a
        // racing bootstrap_encryption always sees it and fail-closed-waits (Codex race #2).
        if mark_encryption_setup_pending {
            self.encryption_setup_pending.store(true, Ordering::Relaxed);
        }
        *client_slot = Some(client);
        true
    }

    /// How the LIVE session authenticated, or None when signed out (see `active_auth_type`).
    pub async fn live_auth_type(&self) -> Option<String> {
        self.active_auth_type.lock().await.clone()
    }

    /// Abort + clear all per-room live-timeline subscription tasks (logout OR a new session).
    pub async fn abort_timeline_tasks(&self) {
        for (_, handle) in self.timeline_tasks.lock().await.drain() {
            handle.abort();
        }
    }

    /// Record `(server, username)` as the store a background login is opening but hasn't committed,
    /// set BEFORE the task opens the store so a teardown / superseding login always has the key to
    /// purge it. Any prior pending store is consumed by `invalidate_restore` first (every login path
    /// calls it before this), so this simply overwrites.
    #[cfg(test)]
    pub async fn set_pending_store(&self, server: &str, username: &str) {
        *self.pending_store.lock().await = Some((server.to_string(), username.to_string()));
    }

    /// Clear the pending store — the background login installed, so its store is now the live account
    /// (tracked by `active_account`) rather than an uncommitted orphan candidate.
    pub async fn clear_pending_store(&self) {
        *self.pending_store.lock().await = None;
    }

    /// Stash an in-flight SSO attempt, replacing (and thereby cancelling) any prior one.
    pub async fn set_pending_sso(&self, pending: PendingSso) {
        *self.pending_sso.lock().await = Some(pending);
    }

    /// Take the in-flight SSO attempt out (for `login_sso_complete`).
    pub async fn take_pending_sso(&self) -> Option<PendingSso> {
        self.pending_sso.lock().await.take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a_comment(event_id: &str) -> crate::dto::BoardCommentEventDto {
        crate::dto::BoardCommentEventDto {
            event_id: event_id.to_owned(),
            sender: "@alice:example.org".to_owned(),
            ts: 1000,
            content: crate::dto::BoardCommentContentDto {
                board_id: "b1".to_owned(),
                node_id: "n1".to_owned(),
                body: event_id.to_owned(),
                point: None,
                parent_id: None,
                resolves: None,
            },
        }
    }

    fn a_room() -> OwnedRoomId {
        RoomId::parse("!r:example.org").unwrap()
    }

    #[tokio::test]
    async fn a_load_cannot_commit_into_a_room_the_user_left() {
        let state = AppState::default();
        let room = a_room();
        let claim = state.begin_comment_load(&room).await;

        // The user leaves while the crawl is on the wire.
        state.forget_comments(&room).await;

        let refused = state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$a")],
                None,
            )
            .await;

        // Committing here recreates the room this just dropped, holding
        // comments the user may no longer be entitled to read.
        assert!(refused.is_err());
        assert!(state.comment_cache.lock().await.windows.is_empty());
    }

    #[tokio::test]
    async fn a_load_cannot_commit_into_the_room_that_replaced_the_one_it_started_in() {
        let state = AppState::default();
        let room = a_room();
        let abandoned = state.begin_comment_load(&room).await;

        // The user leaves and re-joins, and a read of the new room starts —
        // which creates an entry again. The abandoned crawl now has somewhere
        // to land, and only the lifetime tells it apart from its own.
        state.forget_comments(&room).await;
        let current = state.begin_comment_load(&room).await;

        let refused = state
            .commit_comment_load(
                &room,
                abandoned,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$stale")],
                None,
            )
            .await;

        assert!(refused.is_err());
        // And the live load is untouched by it.
        state
            .commit_comment_load(
                &room,
                current,
                CommentLoadKind::Window { windows: 1 },
                vec![],
                None,
            )
            .await
            .unwrap();
        assert!(state.comment_cache.lock().await.windows[&room]
            .by_id
            .is_empty());
    }

    #[tokio::test]
    async fn a_load_cannot_commit_into_a_session_that_ended() {
        let state = AppState::default();
        let room = a_room();
        let claim = state.begin_comment_load(&room).await;

        state.clear_comments().await;

        let refused = state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$a")],
                None,
            )
            .await;

        // The worse blast radius of the same hazard: a different account's
        // session holding the previous account's discussions.
        assert!(refused.is_err());
        assert!(state.comment_cache.lock().await.windows.is_empty());
    }

    #[tokio::test]
    async fn leaving_a_room_leaves_nothing_behind_for_it() {
        let state = AppState::default();
        let room = a_room();
        let claim = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$a")],
                None,
            )
            .await
            .unwrap();
        state
            .drop_redacted_comments(&room, &["$a".to_owned()])
            .await;

        state.forget_comments(&room).await;

        // NOTHING, not merely no comments. Anything retained to tell an
        // abandoned load apart from a live one accumulates a room id per leave
        // and per account change, for the life of the process, and no leave
        // ever gives one back.
        let cache = state.comment_cache.lock().await;
        assert!(cache.windows.is_empty());
        assert!(cache.removed.is_empty());
    }

    #[tokio::test]
    async fn a_session_ending_leaves_nothing_behind_for_any_room() {
        let state = AppState::default();
        let room = a_room();
        let other = RoomId::parse("!other:example.org").unwrap();
        for id in [&room, &other] {
            let claim = state.begin_comment_load(id).await;
            state
                .commit_comment_load(
                    id,
                    claim,
                    CommentLoadKind::Window { windows: 1 },
                    vec![a_comment("$a")],
                    None,
                )
                .await
                .unwrap();
            state.drop_redacted_comments(id, &["$a".to_owned()]).await;
        }

        state.clear_comments().await;

        let cache = state.comment_cache.lock().await;
        assert!(cache.windows.is_empty());
        assert!(cache.removed.is_empty());
    }

    #[tokio::test]
    async fn a_redaction_takes_the_comment_out_of_the_held_window() {
        let state = AppState::default();
        let room = a_room();
        let claim = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$gone"), a_comment("$kept")],
                None,
            )
            .await
            .unwrap();

        state
            .drop_redacted_comments(&room, &["$gone".to_owned()])
            .await;

        let cache = state.comment_cache.lock().await;
        let window = &cache.windows[&room];
        // Held for the whole session otherwise: the cache answers reads from
        // memory, so a comment the user deleted stays on the board until the
        // room is left or the session ends.
        assert!(!window.by_id.contains_key("$gone"));
        assert!(window.by_id.contains_key("$kept"));
    }

    #[tokio::test]
    async fn a_load_on_the_wire_cannot_bring_back_a_redacted_comment() {
        let state = AppState::default();
        let room = a_room();
        let claim = state.begin_comment_load(&room).await;

        // The redaction lands while the load is on the wire. The response was
        // assembled before it and still carries the event.
        state
            .drop_redacted_comments(&room, &["$gone".to_owned()])
            .await;

        state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$gone"), a_comment("$kept")],
                None,
            )
            .await
            .unwrap();

        let cache = state.comment_cache.lock().await;
        let window = &cache.windows[&room];
        // Deleting from the window alone loses here — there was nothing to
        // delete from yet, and the merge would undo a removal the user has
        // already watched take effect.
        assert!(!window.by_id.contains_key("$gone"));
        assert!(window.by_id.contains_key("$kept"));
    }

    #[tokio::test]
    async fn a_redaction_reports_whether_it_took_a_comment() {
        let state = AppState::default();
        let room = a_room();
        let claim = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$c")],
                None,
            )
            .await
            .unwrap();

        // A deleted MESSAGE. The room is full of these and none of them is a
        // board comment; announcing them as comment changes would re-read a
        // board on every deletion the room ever sees.
        assert!(
            !state
                .drop_redacted_comments(&room, &["$other".to_owned()])
                .await
        );

        // A deleted COMMENT, which only this cache can recognise: a redaction
        // event says what it removes, not what that was. Unreported, the board
        // surface never learns and the comment stays on screen.
        assert!(
            state
                .drop_redacted_comments(&room, &["$c".to_owned()])
                .await
        );
    }

    #[tokio::test]
    async fn a_redaction_leaves_the_room_current() {
        let state = AppState::default();
        let room = a_room();
        let claim = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$c")],
                None,
            )
            .await
            .unwrap();

        state
            .drop_redacted_comments(&room, &["$c".to_owned()])
            .await;

        // The removal already happened, here, with a tombstone behind it. There
        // is nothing for a fetch to discover — a read sent to the network would
        // come back and confirm that a comment this cache has already dropped
        // is still gone.
        assert!(matches!(
            state.comment_read_plan(&room).await,
            CommentReadPlan::Held
        ));
    }

    #[tokio::test]
    async fn a_redaction_for_a_room_the_cache_does_not_hold_is_not_remembered() {
        let state = AppState::default();

        state
            .drop_redacted_comments(&a_room(), &["$gone".to_owned()])
            .await;

        // Redactions arrive for every room the user is in. Remembering them all
        // grows an entry per room until logout — and a room read later crawls
        // the server's own history, which no longer carries the event anyway.
        let cache = state.comment_cache.lock().await;
        assert!(cache.removed.is_empty());
        assert!(cache.windows.is_empty());
    }

    #[tokio::test]
    async fn a_signal_during_the_first_window_is_not_lost() {
        let state = AppState::default();
        let room = a_room();
        let claim = state.begin_comment_load(&room).await;

        // A comment arrives while the first window is still in flight. The load
        // creates the room's entry before going to the network precisely so
        // that this is counted rather than dropped for want of one.
        state.mark_comments_stale(&room).await;

        state
            .commit_comment_load(
                &room,
                claim,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$a")],
                None,
            )
            .await
            .unwrap();

        // The response cannot contain a comment that arrived after the request
        // went out, so the room is not current and the next read tops it up.
        assert!(matches!(
            state.comment_read_plan(&room).await,
            CommentReadPlan::TopUp
        ));
    }

    #[tokio::test]
    async fn a_signal_during_a_top_up_is_not_cleared_by_it() {
        let state = AppState::default();
        let room = a_room();
        let first = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                first,
                CommentLoadKind::Window { windows: 1 },
                vec![],
                None,
            )
            .await
            .unwrap();

        state.mark_comments_stale(&room).await;
        let top_up = state.begin_comment_load(&room).await;
        // A second comment lands while the top-up is on the wire.
        state.mark_comments_stale(&room).await;
        state
            .commit_comment_load(&room, top_up, CommentLoadKind::Recent, vec![], None)
            .await
            .unwrap();

        // Clearing on completion reports the room current without the comment
        // that arrived during the request.
        assert!(matches!(
            state.comment_read_plan(&room).await,
            CommentReadPlan::TopUp
        ));
    }

    #[tokio::test]
    async fn a_top_up_that_covered_everything_leaves_the_room_current() {
        let state = AppState::default();
        let room = a_room();
        let first = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                first,
                CommentLoadKind::Window { windows: 1 },
                vec![],
                None,
            )
            .await
            .unwrap();
        state.mark_comments_stale(&room).await;

        let top_up = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(&room, top_up, CommentLoadKind::Recent, vec![], None)
            .await
            .unwrap();

        // The guard is about signals a load did not cover, not about topping up
        // at all — otherwise every read fetches forever.
        assert!(matches!(
            state.comment_read_plan(&room).await,
            CommentReadPlan::Held
        ));
    }

    #[tokio::test]
    async fn an_older_load_does_not_clear_a_pending_signal() {
        let state = AppState::default();
        let room = a_room();
        let first = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                first,
                CommentLoadKind::Window { windows: 1 },
                vec![],
                Some("t1".to_owned()),
            )
            .await
            .unwrap();
        state.mark_comments_stale(&room).await;

        // The reader presses "load older" instead of reading again.
        let older = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(&room, older, CommentLoadKind::Older, vec![], None)
            .await
            .unwrap();

        // Walking BACKWARDS never looks at the recent end, so clearing the
        // signal there leaves the new comment missing until something else
        // happens to the room.
        assert!(matches!(
            state.comment_read_plan(&room).await,
            CommentReadPlan::TopUp
        ));
    }

    /// Loads `windows` deep, as a reader pressing "load older" that many times.
    async fn paged_back(state: &AppState, room: &RoomId, windows: usize) {
        let first = state.begin_comment_load(room).await;
        state
            .commit_comment_load(
                room,
                first,
                CommentLoadKind::Window { windows: 1 },
                vec![],
                Some("t1".to_owned()),
            )
            .await
            .unwrap();
        for step in 1..windows {
            let older = state.begin_comment_load(room).await;
            state
                .commit_comment_load(
                    room,
                    older,
                    CommentLoadKind::Older,
                    vec![],
                    Some(format!("t{}", step + 1)),
                )
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn keys_arriving_rebuild_every_window_that_was_walked() {
        let state = AppState::default();
        let room = a_room();
        paged_back(&state, &room, 3).await;

        state.mark_comments_for_rebuild(&room).await;

        // A top-up re-reads the newest page only. An event this client could
        // not decrypt was SKIPPED wherever it was — page four of window two,
        // say — and the continuation moved past it long ago, so topping up
        // never revisits it and the comment stays missing for the session.
        match state.comment_read_plan(&room).await {
            CommentReadPlan::Rebuild(windows) => assert_eq!(windows, 3),
            _ => panic!("keys arriving must rebuild, not top up"),
        }
    }

    #[tokio::test]
    async fn a_rebuild_walk_restores_the_depth_it_replaced() {
        let state = AppState::default();
        let room = a_room();
        paged_back(&state, &room, 2).await;
        state.mark_comments_for_rebuild(&room).await;

        // The rebuild walks from the newest end to the same depth, and commits
        // as one window load.
        let walk = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                walk,
                CommentLoadKind::Window { windows: 1 },
                vec![a_comment("$recovered")],
                Some("t2".to_owned()),
            )
            .await
            .unwrap();

        // Current again, and holding what the keys made readable.
        assert!(matches!(
            state.comment_read_plan(&room).await,
            CommentReadPlan::Held
        ));
        assert!(state.comment_cache.lock().await.windows[&room]
            .by_id
            .contains_key("$recovered"));
    }

    #[tokio::test]
    async fn a_rebuild_keeps_the_depth_it_rebuilt() {
        let state = AppState::default();
        let room = a_room();
        paged_back(&state, &room, 3).await;
        state.mark_comments_for_rebuild(&room).await;

        // The rebuild walks all three windows in ONE crawl, and says so.
        let walk = state.begin_comment_load(&room).await;
        state
            .commit_comment_load(
                &room,
                walk,
                CommentLoadKind::Window { windows: 3 },
                vec![],
                Some("t3".to_owned()),
            )
            .await
            .unwrap();

        state.mark_comments_for_rebuild(&room).await;

        // Filing that walk as a single window would rewind one window into a
        // history three deep, and the next key arrival misses again exactly
        // what the rebuild existed to recover.
        match state.comment_read_plan(&room).await {
            CommentReadPlan::Rebuild(windows) => assert_eq!(windows, 3),
            _ => panic!("a second key arrival must rebuild the full depth"),
        }
    }

    #[tokio::test]
    async fn keys_arriving_during_a_rebuild_are_not_swallowed_by_it() {
        let state = AppState::default();
        let room = a_room();
        paged_back(&state, &room, 2).await;
        state.mark_comments_for_rebuild(&room).await;

        let walk = state.begin_comment_load(&room).await;
        // A second key batch lands while the rebuild is on the wire. What it
        // made readable is in a window this walk has already passed.
        state.mark_comments_for_rebuild(&room).await;
        state
            .commit_comment_load(
                &room,
                walk,
                CommentLoadKind::Window { windows: 2 },
                vec![],
                Some("t2".to_owned()),
            )
            .await
            .unwrap();

        // Clearing on completion downgrades this to a top-up, which re-reads
        // the newest page and never revisits the older windows.
        match state.comment_read_plan(&room).await {
            CommentReadPlan::Rebuild(windows) => assert_eq!(windows, 2),
            _ => panic!("keys arriving during a rebuild must still rebuild"),
        }
    }

    #[tokio::test]
    async fn a_superseded_rebuild_does_not_walk_the_history_back() {
        let state = AppState::default();
        let room = a_room();
        paged_back(&state, &room, 2).await;
        state.mark_comments_for_rebuild(&room).await;

        // Both plan from a two-window history and go out together: the reader
        // presses "load older" while a key-triggered rebuild is in flight.
        let rebuild = state.begin_comment_load(&room).await;
        let older = state.begin_comment_load(&room).await;

        // The older walk lands first and takes the history to three.
        state
            .commit_comment_load(
                &room,
                older,
                CommentLoadKind::Older,
                vec![a_comment("$deep")],
                Some("t3".to_owned()),
            )
            .await
            .unwrap();

        state
            .commit_comment_load(
                &room,
                rebuild,
                CommentLoadKind::Window { windows: 2 },
                vec![a_comment("$recovered")],
                Some("t2".to_owned()),
            )
            .await
            .unwrap();

        let cache = state.comment_cache.lock().await;
        let window = &cache.windows[&room];
        // Both loads' comments are held: what they fetched is real either way.
        assert!(window.by_id.contains_key("$deep"));
        assert!(window.by_id.contains_key("$recovered"));
        // But the depth and continuation are the DEEPER load's. Taking the
        // rebuild's would rewind the history, and the next key arrival would
        // rebuild two windows into a history three deep.
        assert_eq!(window.walked, 3);
        assert_eq!(window.next.as_deref(), Some("t3"));
        // And the keys it was rebuilding for are still outstanding, so the next
        // read rebuilds — at the depth that is now recorded.
        drop(cache);
        match state.comment_read_plan(&room).await {
            CommentReadPlan::Rebuild(windows) => assert_eq!(windows, 3),
            _ => panic!("a superseded rebuild must be replanned, not forgotten"),
        }
    }

    #[tokio::test]
    async fn an_ordinary_comment_signal_does_not_force_a_rebuild() {
        let state = AppState::default();
        let room = a_room();
        paged_back(&state, &room, 3).await;

        state.mark_comments_stale(&room).await;

        // A comment ARRIVING is at the recent end by definition. Re-walking
        // every window for it would turn one message into a walk through the
        // room's history, on every message.
        assert!(matches!(
            state.comment_read_plan(&room).await,
            CommentReadPlan::TopUp
        ));
    }

    #[tokio::test]
    async fn require_client_errors_when_signed_out() {
        let err = AppState::default().require_client().await.unwrap_err();
        assert_eq!(err.code, "NotAuthenticated");
    }

    #[tokio::test]
    async fn teardown_session_is_empty_before_login() {
        let (active, client, pending) = AppState::default().teardown_session().await;
        assert!(active.is_none());
        assert!(client.is_none());
        assert!(pending.is_none());
    }

    #[tokio::test]
    async fn teardown_session_returns_then_clears_the_active_account() {
        let state = AppState::default();
        // commit_restore installs the active account (under the client lock); seed it directly here.
        *state.active_account.lock().await =
            Some(("https://hs.gov".to_string(), "Alice".to_string()));
        assert_eq!(
            state.teardown_session().await.0,
            Some(("https://hs.gov".to_string(), "Alice".to_string()))
        );
        // A second teardown is empty — logout consumes it, so a stray later purge can't reuse it.
        assert!(state.teardown_session().await.0.is_none());
    }

    #[tokio::test]
    async fn teardown_and_login_invalidate_bump_the_restore_generation() {
        let state = AppState::default();
        let g0 = state.restore_generation();
        state.teardown_session().await; // logout path
        let g1 = state.restore_generation();
        state.invalidate_restore().await; // login path
        let g2 = state.restore_generation();
        assert!(
            g1 > g0 && g2 > g1,
            "each bump must strictly advance the generation"
        );
    }

    #[tokio::test]
    async fn teardown_returns_the_pending_store_of_a_login_torn_down_before_install() {
        let state = AppState::default();
        // A background login recorded the store it opened, but no client / active account installed.
        state.set_pending_store("https://hs.gov", "Alice").await;
        let (active, client, pending) = state.teardown_session().await;
        assert!(active.is_none());
        assert!(client.is_none());
        assert_eq!(
            pending,
            Some(("https://hs.gov".to_string(), "Alice".to_string())),
            "logout must be able to derive the orphaned store's key from the pending store"
        );
        // Consumed — a second teardown has nothing to re-purge.
        assert!(state.teardown_session().await.2.is_none());
    }

    #[tokio::test]
    async fn invalidate_restore_takes_and_returns_the_pending_store_for_the_superseder_to_purge() {
        let state = AppState::default();
        // A password login recorded its pending store; a NEW login (password or SSO) then supersedes.
        state.set_pending_store("https://a.gov", "Alice").await;
        assert_eq!(
            state.invalidate_restore().await,
            Some(("https://a.gov".to_string(), "Alice".to_string())),
            "the superseding login must receive the orphaned pending store so it can purge it"
        );
        // Consumed — teardown + a second invalidate see nothing left behind.
        assert!(state.invalidate_restore().await.is_none());
        assert!(state.teardown_session().await.2.is_none());
    }

    #[tokio::test]
    async fn claim_session_install_records_pending_store_and_restoring_atomically() {
        let state = AppState::default();
        let generation = state.restore_generation();
        let handle = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(60)).await;
        });

        let ran = std::sync::Arc::new(AtomicBool::new(false));
        let ran_in = ran.clone();
        assert!(
            state
                .claim_session_install(
                    generation,
                    ("https://a.gov".to_string(), "Alice".to_string()),
                    handle,
                    move || ran_in.store(true, Ordering::Relaxed),
                )
                .await,
            "current generation should claim the install slot"
        );
        assert!(
            ran.load(Ordering::Relaxed),
            "a successful claim must run the login's pre_store disk work"
        );
        assert!(state.restoring.load(Ordering::Relaxed));
        assert_eq!(
            state.invalidate_restore().await,
            Some(("https://a.gov".to_string(), "Alice".to_string())),
            "a superseder must receive the pending store key the claim recorded"
        );
    }

    #[tokio::test]
    async fn stale_session_install_claim_touches_no_shared_state() {
        let state = AppState::default();
        let stale_generation = state.restore_generation();
        state.invalidate_restore().await;
        let handle = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(60)).await;
        });

        let ran = std::sync::Arc::new(AtomicBool::new(false));
        let ran_in = ran.clone();
        assert!(
            !state
                .claim_session_install(
                    stale_generation,
                    ("https://stale.gov".to_string(), "Mallory".to_string()),
                    handle,
                    move || ran_in.store(true, Ordering::Relaxed),
                )
                .await,
            "stale generation must not claim the install slot"
        );
        assert!(
            !ran.load(Ordering::Relaxed),
            "a stale claim must NOT run pre_store — it could purge the newer login's store"
        );
        assert!(!state.restoring.load(Ordering::Relaxed));
        assert!(
            state.teardown_session().await.2.is_none(),
            "stale claim must not leave a pending store for logout to purge"
        );
    }

    #[tokio::test]
    async fn stale_restore_task_claim_does_not_clear_newer_restoring_flag() {
        let state = AppState::default();
        let stale_generation = state.restore_generation();
        state.invalidate_restore().await;
        state.set_restoring(true); // simulate the superseding login now owning the restore flag
        let handle = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(60)).await;
        });

        assert!(
            !state.claim_restore_task(stale_generation, handle).await,
            "stale restore task must not claim the handle slot"
        );
        assert!(
            state.restoring.load(Ordering::Relaxed),
            "a stale restore task must not clear a newer login's restoring flag"
        );
    }

    #[tokio::test]
    async fn clear_pending_store_empties_it() {
        let state = AppState::default();
        state.set_pending_store("https://b.gov", "Bob").await;
        state.clear_pending_store().await;
        assert!(state.teardown_session().await.2.is_none());
    }
}
