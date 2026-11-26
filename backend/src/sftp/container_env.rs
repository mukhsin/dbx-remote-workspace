// Test-only harness for the live M2 SSH test container (docs/E2E_M2.md
// environment step: OpenSSH on 127.0.0.1:2222, user `e2e`), shared by the
// U2 operation tests and the U3 transfer tests. Credentials live in files
// created by the container provisioning step and are read at test runtime;
// they are never hardcoded, logged, or echoed into assertion messages.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use tempfile::TempDir;

use super::client::SftpClient;
use crate::model::ConnectionProfile;
use crate::sessions::manager::SessionManager;

pub(crate) const CONTAINER_HOST: &str = "127.0.0.1";
pub(crate) const CONTAINER_PORT: u16 = 2222;
pub(crate) const CONTAINER_USER: &str = "e2e";
pub(crate) const CONTAINER_NAME: &str = "openssh-e2e";
pub(crate) const KEY_FILE: &str = r"C:\Users\mukhsin\AppData\Local\Temp\e2e-m2\creds\e2e_key";
pub(crate) const CONNECTION_ID: &str = "e2e-conn";

/// Keeps the host-key verifier away from the developer's real `~/.ssh`
/// (same isolation the M1 session tests use): a tempdir HOME makes the
/// system store path missing.
pub(crate) struct HomeIsolation {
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

pub(crate) fn credential_file(path: &str, what: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|error| {
        format!(
            "cannot read the {what} at {path}: {error}; start the M2 test \
             container (docs/E2E_M2.md environment step) before running the \
             ignored SFTP tests"
        )
    })
}

pub(crate) struct TestEnv {
    _home: HomeIsolation,
    _store: TempDir,
    pub(crate) sessions: Arc<SessionManager>,
    pub(crate) client: SftpClient,
}

pub(crate) async fn connected_env(auth_json: serde_json::Value) -> Result<TestEnv, String> {
    let _home = HomeIsolation::default();
    let store = tempfile::tempdir().map_err(|error| format!("temp store: {error}"))?;
    let sessions = Arc::new(SessionManager::new(store.path().to_path_buf()));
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

pub(crate) async fn env_with_key() -> Result<TestEnv, String> {
    connected_env(key_profile_json(None)?).await
}

/// Same container env with the U6 name-encoding policy pinned, so tests can
/// drive the latin-1 raw byte lanes against real non-UTF-8 names.
pub(crate) async fn env_with_key_and_name_encoding(encoding: &str) -> Result<TestEnv, String> {
    connected_env(key_profile_json(Some(encoding))?).await
}

/// The key-auth container profile; `encoding` rides
/// `external_config.sftp_name_encoding` when the test pins a policy.
fn key_profile_json(encoding: Option<&str>) -> Result<serde_json::Value, String> {
    let mut external_config = json!({
        "auth_method": "key",
        "strict_host_key_checking": false,
        "connect_timeout_secs": 10,
    });
    if let Some(encoding) = encoding {
        external_config["sftp_name_encoding"] = json!(encoding);
    }
    Ok(json!({
        "connection": {
            "id": CONNECTION_ID,
            "name": "M2 test container",
            "host": CONTAINER_HOST,
            "port": CONTAINER_PORT,
            "username": CONTAINER_USER,
            "external_config": external_config,
            "connection_secrets": {
                "key_content": credential_file(KEY_FILE, "container private key")?,
            },
        }
    }))
}

pub(crate) async fn mkdirs(env: &TestEnv, path: &str) -> Result<(), String> {
    let mut current = String::new();
    for segment in path.split('/').filter(|segment| !segment.is_empty()) {
        current = format!("{current}/{segment}");
        // Pre-existing levels fail mkdir; the final stat below catches a
        // level that neither existed nor could be created.
        let _ = env
            .client
            .mkdir(&env.sessions, CONNECTION_ID, &current)
            .await;
    }
    let stat = env.client.stat(&env.sessions, CONNECTION_ID, path).await?;
    if stat["kind"] != "directory" {
        return Err(format!("work directory {path} did not become a directory"));
    }
    Ok(())
}

pub(crate) fn unique_work_root(prefix: &str) -> String {
    // Tests run as threads of one process, so the pid plus a process-wide
    // counter (not the clock: two tests can start in the same millisecond)
    // keeps every scratch tree exclusive.
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or_default();
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("/tmp/e2e-m2/{prefix}-{}-{millis}-{seq}", std::process::id())
}

/// Best-effort teardown: a failed assertion before this point leaks one
/// unique scratch tree on the container, which is harmless.
pub(crate) async fn cleanup(env: &TestEnv, root: &str) {
    let _ = env
        .client
        .delete(&env.sessions, CONNECTION_ID, root, true)
        .await;
}
