// `#[ignore]` integration tests against the live M2 SSH test container
// (docs/E2E_M2.md environment step: OpenSSH on 127.0.0.1:2222, user `e2e`).
// Run manually with `cargo test -- --ignored` from `backend/` while the
// container is up.
//
// Everything authenticates with the ed25519 key: the container's sshd runs
// unprivileged and cannot read /etc/shadow, so key auth is the lane the
// fixture supports (the provisioning defect behind the unused password.txt
// is recorded in the M2 U2 report). Credentials live in files created by
// the container provisioning step and are read at test runtime; they are
// never hardcoded, logged, or echoed into assertion messages. Each test
// works inside its own `/tmp/e2e-m2/u2-<unique>/` directory created through
// SFTP and removes it again at the end.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use tempfile::TempDir;

use super::client::SftpClient;
use crate::model::ConnectionProfile;
use crate::sessions::manager::SessionManager;

const CONTAINER_HOST: &str = "127.0.0.1";
const CONTAINER_PORT: u16 = 2222;
const CONTAINER_USER: &str = "e2e";
const KEY_FILE: &str = r"C:\Users\mukhsin\AppData\Local\Temp\e2e-m2\creds\e2e_key";
const CONNECTION_ID: &str = "e2e-conn";

/// Keeps the host-key verifier away from the developer's real `~/.ssh`
/// (same isolation the M1 session tests use): a tempdir HOME makes the
/// system store path missing.
struct HomeIsolation {
    previous: Option<std::ffi::OsString>,
}

impl Default for HomeIsolation {
    fn default() -> Self {
        let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let previous = std::env::var_os(var);
        std::env::set_var(var, std::env::temp_dir());
        Self { previous }
    }
}

impl Drop for HomeIsolation {
    fn drop(&mut self) {
        let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        match &self.previous {
            Some(value) => std::env::set_var(var, value),
            None => std::env::remove_var(var),
        }
    }
}

fn credential_file(path: &str, what: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|error| {
        format!(
            "cannot read the {what} at {path}: {error}; start the M2 test \
             container (docs/E2E_M2.md environment step) before running the \
             ignored SFTP tests"
        )
    })
}

struct TestEnv {
    _home: HomeIsolation,
    _store: TempDir,
    sessions: SessionManager,
    client: SftpClient,
}

async fn connected_env(auth_json: serde_json::Value) -> Result<TestEnv, String> {
    let _home = HomeIsolation::default();
    let store = tempfile::tempdir().map_err(|error| format!("temp store: {error}"))?;
    let sessions = SessionManager::new(store.path().to_path_buf());
    let profile = ConnectionProfile::from_lifecycle_params(&auth_json)
        .map_err(|error| format!("container profile: {error}"))?;
    sessions
        .store_profile(profile)
        .map_err(|error| format!("store profile: {error}"))?;
    sessions
        .connect(CONNECTION_ID)
        .await
        .map_err(|error| format!("connect to the M2 test container: {error}"))?;
    Ok(TestEnv {
        _home,
        _store: store,
        sessions,
        client: SftpClient::new(),
    })
}

async fn env_with_key() -> Result<TestEnv, String> {
    connected_env(json!({
        "connection": {
            "id": CONNECTION_ID,
            "name": "M2 test container",
            "host": CONTAINER_HOST,
            "port": CONTAINER_PORT,
            "username": CONTAINER_USER,
            "external_config": {
                "auth_method": "key",
                "strict_host_key_checking": false,
                "connect_timeout_secs": 10,
            },
            "connection_secrets": {
                "key_content": credential_file(KEY_FILE, "container private key")?,
            },
        }
    }))
    .await
}

async fn mkdirs(env: &TestEnv, path: &str) -> Result<(), String> {
    let mut current = String::new();
    for segment in path.split('/').filter(|segment| !segment.is_empty()) {
        current = format!("{current}/{segment}");
        // Pre-existing levels fail mkdir; the final stat below catches a
        // level that neither existed nor could be created.
        let _ = env.client.mkdir(&env.sessions, CONNECTION_ID, &current).await;
    }
    let stat = env.client.stat(&env.sessions, CONNECTION_ID, path).await?;
    if stat["kind"] != "directory" {
        return Err(format!("work directory {path} did not become a directory"));
    }
    Ok(())
}

fn unique_work_root() -> String {
    // Tests run as threads of one process, so the pid plus a process-wide
    // counter (not the clock: two tests can start in the same millisecond)
    // keeps every scratch tree exclusive.
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or_default();
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("/tmp/e2e-m2/u2-{}-{millis}-{seq}", std::process::id())
}

/// Best-effort teardown: a failed assertion before this point leaks one
/// unique scratch tree on the container, which is harmless.
async fn cleanup(env: &TestEnv, root: &str) {
    let _ = env
        .client
        .delete(&env.sessions, CONNECTION_ID, root, true)
        .await;
}

#[tokio::test]
#[ignore]
async fn home_reports_the_remote_home_directory() {
    let env = env_with_key().await.expect("container env");
    let home = env
        .client
        .home(&env.sessions, CONNECTION_ID)
        .await
        .expect("sftp home");
    assert!(home.starts_with('/'), "home must be absolute: {home}");
}

#[tokio::test]
#[ignore]
async fn list_sorts_directories_before_files() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root();
    mkdirs(&env, &root).await.expect("work root");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}/zeta"))
        .await
        .expect("mkdir zeta");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}/alpha"))
        .await
        .expect("mkdir alpha");
    env.client
        .write(&env.sessions, CONNECTION_ID, &format!("{root}/README.md"), b"r")
        .await
        .expect("write README");
    env.client
        .write(&env.sessions, CONNECTION_ID, &format!("{root}/data.bin"), b"d")
        .await
        .expect("write data");

    let entries = env
        .client
        .list(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("list");

    let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["alpha", "zeta", "data.bin", "README.md"],
        "directories first (case-insensitive), then files"
    );
    assert_eq!(entries[0].kind, "directory");
    assert_eq!(entries[3].kind, "file");
    assert_eq!(entries[3].content_type.as_deref(), Some("text/plain"));
    assert!(entries.iter().all(|entry| entry.uri.starts_with("sftp:/")));
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn stat_reports_files_directories_and_missing_paths() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root();
    mkdirs(&env, &root).await.expect("work root");
    let file = format!("{root}/payload.txt");
    let payload = b"stat me".repeat(64);
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, &payload)
        .await
        .expect("write payload");

    let stat = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &file)
        .await
        .expect("stat file");
    assert_eq!(stat["kind"], "file");
    assert_eq!(stat["size"], payload.len() as u64);
    assert_eq!(stat["path"], file);
    assert!(stat["mode"].as_str().is_some_and(|mode| mode.ends_with("44") || mode.ends_with("00")));

    let dir = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("stat dir");
    assert_eq!(dir["kind"], "directory");

    let missing = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &format!("{root}/no-such-file"))
        .await;
    assert!(missing.is_err(), "stat of a missing path must fail");
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn mkdir_creates_a_directory_and_rejects_bad_paths() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root();
    mkdirs(&env, &root).await.expect("work root");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}/created"))
        .await
        .expect("mkdir created");
    let stat = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &format!("{root}/created"))
        .await
        .expect("stat created");
    assert_eq!(stat["kind"], "directory");

    // Boundary guards: relative and traversal-shaped paths are rejected by
    // the U1 normalizer before any SFTP traffic happens.
    let relative = env
        .client
        .mkdir(&env.sessions, CONNECTION_ID, "relative/dir")
        .await;
    assert!(relative.is_err());
    let traversal = env
        .client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}/../escape"))
        .await;
    assert!(traversal.is_err());
    let backslash = env
        .client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}\\bad"))
        .await;
    assert!(backslash.is_err());
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn rename_moves_a_file_and_fails_on_missing_sources() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root();
    mkdirs(&env, &root).await.expect("work root");
    let source = format!("{root}/before.txt");
    let target = format!("{root}/after.log");
    env.client
        .write(&env.sessions, CONNECTION_ID, &source, b"rename me")
        .await
        .expect("write source");
    env.client
        .rename(&env.sessions, CONNECTION_ID, &source, &target)
        .await
        .expect("rename");
    assert!(
        env.client.stat(&env.sessions, CONNECTION_ID, &source).await.is_err(),
        "source must be gone"
    );
    let stat = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &target)
        .await
        .expect("stat target");
    assert_eq!(stat["kind"], "file");

    let missing = env
        .client
        .rename(
            &env.sessions,
            CONNECTION_ID,
            &format!("{root}/no-such"),
            &target,
        )
        .await;
    assert!(missing.is_err(), "renaming a missing source must fail");
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn delete_removes_files_empty_dirs_and_trees_but_never_root() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root();
    mkdirs(&env, &root).await.expect("work root");

    // A plain file.
    let file = format!("{root}/gone.txt");
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, b"bye")
        .await
        .expect("write");
    env.client
        .delete(&env.sessions, CONNECTION_ID, &file, false)
        .await
        .expect("delete file");
    assert!(env.client.stat(&env.sessions, CONNECTION_ID, &file).await.is_err());

    // An empty directory without the recursive flag.
    let empty = format!("{root}/empty-dir");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &empty)
        .await
        .expect("mkdir empty");
    env.client
        .delete(&env.sessions, CONNECTION_ID, &empty, false)
        .await
        .expect("delete empty dir");

    // A non-empty directory refuses the non-recursive delete, a recursive
    // one removes the whole tree.
    let tree = format!("{root}/tree");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &tree)
        .await
        .expect("mkdir tree");
    let nested = format!("{tree}/inner");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &nested)
        .await
        .expect("mkdir nested");
    env.client
        .write(&env.sessions, CONNECTION_ID, &format!("{nested}/leaf.bin"), b"leaf")
        .await
        .expect("write leaf");
    assert!(
        env.client
            .delete(&env.sessions, CONNECTION_ID, &tree, false)
            .await
            .is_err(),
        "non-recursive delete of a non-empty directory must fail"
    );
    env.client
        .delete(&env.sessions, CONNECTION_ID, &tree, true)
        .await
        .expect("recursive tree delete");
    assert!(
        env.client.stat(&env.sessions, CONNECTION_ID, &tree).await.is_err(),
        "tree must be gone"
    );

    // The filesystem root is refused by the operation layer itself, with
    // the reference's top-level message regardless of the recursive flag
    // (the recursive variant inside the tree walk stays defense in depth).
    let root_refusal = env
        .client
        .delete(&env.sessions, CONNECTION_ID, "/", false)
        .await
        .expect_err("root delete must be refused");
    assert!(
        root_refusal.contains("Refusing to delete the filesystem root"),
        "{root_refusal}"
    );
    let recursive_refusal = env
        .client
        .delete(&env.sessions, CONNECTION_ID, "///", true)
        .await
        .expect_err("normalized root delete must be refused too");
    assert!(
        recursive_refusal.contains("Refusing to delete the filesystem root"),
        "{recursive_refusal}"
    );
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn read_returns_whole_small_payloads_and_truncates_exact_bytes() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root();
    mkdirs(&env, &root).await.expect("work root");
    let file = format!("{root}/pattern.bin");
    let payload: Vec<u8> = (0..1024u32).map(|byte| (byte % 251) as u8).collect();
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, &payload)
        .await
        .expect("write pattern");

    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 256 * 1024)
        .await
        .expect("full read");
    assert_eq!(data, payload);
    assert!(!truncated);

    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 16)
        .await
        .expect("truncated read");
    assert_eq!(data, payload[..16]);
    assert!(truncated);

    // Offset semantics: the read starts at the offset; bytes exist past the
    // window, so the truncated flag is set even though the window itself is
    // full (take(max+1) sees one byte beyond the cap).
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 10, 8)
        .await
        .expect("offset read");
    assert_eq!(data, payload[10..18]);
    assert!(truncated);

    // The last window of the file reports no truncation: offset at
    // len - max means nothing survives past the cap.
    let last_offset = (payload.len() - 8) as u64;
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, last_offset, 8)
        .await
        .expect("tail read");
    assert_eq!(data, payload[payload.len() - 8..]);
    assert!(!truncated);

    // Past EOF: empty read, no truncation.
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 10_000, 16)
        .await
        .expect("eof read");
    assert!(data.is_empty());
    assert!(!truncated);
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn write_round_trips_atomically_overwrites_and_enforces_the_cap() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root();
    mkdirs(&env, &root).await.expect("work root");
    let file = format!("{root}/round-trip.bin");

    let first: Vec<u8> = b"first-payload".repeat(512);
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, &first)
        .await
        .expect("first write");
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 256 * 1024)
        .await
        .expect("read back");
    assert_eq!(data, first);
    assert!(!truncated);

    // Overwrite: the commit moves the old target aside and renames the
    // staged file into place, so the reader sees only the new content.
    let second: Vec<u8> = b"second-payload!".repeat(1024);
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, &second)
        .await
        .expect("overwrite");
    let (data, _) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 256 * 1024)
        .await
        .expect("read back overwrite");
    assert_eq!(data, second);

    // The base64 entry shape decodes, then hits the same cap.
    env.client
        .write_base64(&env.sessions, CONNECTION_ID, &file, "aGVsbG8=")
        .await
        .expect("base64 write");
    let (data, _) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 256 * 1024)
        .await
        .expect("read back base64");
    assert_eq!(data, b"hello");

    let cap = env
        .client
        .write(
            &env.sessions,
            CONNECTION_ID,
            &file,
            &vec![0u8; 1024 * 1024 + 1],
        )
        .await
        .expect_err("over-cap write must be rejected");
    assert!(cap.contains("1 MiB"), "{cap}");
    assert!(cap.contains("streaming transfer API"), "{cap}");
    let bad_base64 = env
        .client
        .write_base64(&env.sessions, CONNECTION_ID, &file, "not-base64!!")
        .await;
    assert!(bad_base64.is_err());

    // No staging leftovers beside the target after all of that.
    let leftovers = env
        .client
        .list(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("list root");
    assert!(
        leftovers.iter().all(|entry| !entry.name.contains(".dbx-upload-")),
        "staging files must be cleaned up: {:?}",
        leftovers.iter().map(|entry| &entry.name).collect::<Vec<_>>()
    );
    cleanup(&env, &root).await;
}

