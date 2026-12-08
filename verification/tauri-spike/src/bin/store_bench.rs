// Isolates the cost that dominates a native login: opening the ENCRYPTED sqlite crypto store, whose
// passphrase key-derivation is what build_client pays on every sign-in. Times a create + several
// reopens so we can compare DEBUG (tauri dev) vs RELEASE — the question being whether the ~8s a dev
// build showed is just unoptimized crypto that a real (release) build makes negligible.
//
//   cargo run --bin store-bench            # debug (what tauri dev runs)
//   cargo run --release --bin store-bench  # release (what a shipped build runs)
use anyhow::Result;
use matrix_sdk::Client;
use std::time::Instant;

#[tokio::main]
async fn main() -> Result<()> {
    let profile = if cfg!(debug_assertions) { "DEBUG" } else { "RELEASE" };
    let dir = std::env::temp_dir().join(format!("store-bench-{}", std::process::id()));
    // A passphrase like the real store's (its length doesn't change the KDF cost; the iteration
    // count does, and that's fixed in matrix-sdk).
    let pass = "store-bench-passphrase-0123456789abcdef";

    let t = Instant::now();
    let client = Client::builder()
        .homeserver_url("http://localhost:8008")
        .sqlite_store(&dir, Some(pass))
        .build()
        .await?;
    println!("[{profile}] create + first open: {}ms", t.elapsed().as_millis());
    drop(client);

    // Reopens — the exact cost build_client pays on each login (re-derive the key, open the store).
    for i in 1..=3 {
        let t = Instant::now();
        let client = Client::builder()
            .homeserver_url("http://localhost:8008")
            .sqlite_store(&dir, Some(pass))
            .build()
            .await?;
        println!("[{profile}] reopen #{i}: {}ms", t.elapsed().as_millis());
        drop(client);
    }

    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}
