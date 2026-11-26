// DBX Remote Workspace sidecar, M1 foundation: SSH connection manager with
// strict host-key verification.
//
// The data-dir resolution is extracted from jinpy666/dbx-plugin-ssh
// backend/src/main.rs (MIT, Copyright (c) 2026 jinpy.he). Modified from
// original: the plugin-id suffix and the write-probe name are ours, and the
// MCP/local-shell/telnet/serial/vnc/rdp boot branches are cut.

mod logs;
mod model;
mod security;
mod sessions;
mod sftp;
mod ssh;

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use dbx_plugin_sdk::{
    PluginEmitter, PluginError, PluginHandler, PluginMetadata, PluginServer, PluginTransport,
    RequestContext,
};
use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::model::ConnectionProfile;
use crate::sessions::lifecycle;
use crate::sessions::manager::SessionManager;
use crate::sftp::{SftpClient, TransferEngine, TransferEvents};

/// M1 dispatch: one arm per RPC method. The manifest declares the
/// connection provider's capabilities test/connect/disconnect, and the
/// workbench drives the live session through ssh/connect, ssh/disconnect,
/// ssh/status (REQUIREMENTS.md section 6.1); every unknown method falls
/// through to method_not_found so the manifest and the dispatch can never
/// drift silently. M2 adds the sftp/* file-manager surface (REQUIREMENTS.md
/// section 9) and its chunked transfer lanes.
struct Plugin {
    runtime: Runtime,
    sessions: Arc<SessionManager>,
    /// SFTP session cache shared by the sftp/* methods and the transfer
    /// engine, so a connection holds one SFTP channel, not parallel ones.
    sftp: Arc<SftpClient>,
    /// Spool/meta directory of the transfer engine under the data dir.
    transfer_dir: PathBuf,
    /// Built on first use: the SDK hands the event emitter per request, so
    /// the engine (which owns its event sink for background tasks) is
    /// constructed from the first request's emitter clone.
    engine_once: OnceLock<Arc<TransferEngine>>,
}

impl Plugin {
    fn new() -> Result<Self, String> {
        let data_dir = plugin_data_dir();
        let runtime =
            Runtime::new().map_err(|error| format!("Failed to create async runtime: {error}"))?;
        let sessions = Arc::new(SessionManager::new(data_dir.clone()));
        Ok(Self {
            runtime,
            sessions,
            sftp: Arc::new(SftpClient::new()),
            transfer_dir: data_dir.join("transfers"),
            engine_once: OnceLock::new(),
        })
    }

    fn engine(&self, emitter: &PluginEmitter) -> &Arc<TransferEngine> {
        self.engine_once.get_or_init(|| {
            Arc::new(TransferEngine::new(
                Arc::clone(&self.sessions),
                Arc::clone(&self.sftp),
                self.transfer_dir.clone(),
                Arc::new(emitter.clone()) as Arc<dyn TransferEvents>,
            ))
        })
    }

    fn dispatch(
        &self,
        method: &str,
        params: Value,
        emitter: &PluginEmitter,
    ) -> Result<Value, PluginError> {
        match method {
            "ping" => Ok(json!({
                "plugin": env!("CARGO_PKG_NAME"),
                "version": env!("CARGO_PKG_VERSION"),
                "echo": params,
            })),
            "connection/test" => {
                let profile = ConnectionProfile::from_lifecycle_params(&params)
                    .map_err(to_plugin_error)?;
                self.runtime
                    .block_on(lifecycle::test_connection(&self.sessions, &profile))
                    .map_err(to_plugin_error)?;
                Ok(json!({
                    "success": true,
                    "message": "SSH handshake, host-key verification, and authentication succeeded",
                }))
            }
            "connection/connect" => {
                let profile = ConnectionProfile::from_lifecycle_params(&params)
                    .map_err(to_plugin_error)?;
                self.sessions
                    .store_profile(profile)
                    .map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            "connection/disconnect" => {
                let connection_id = params
                    .get("connection")
                    .and_then(|value| value.get("id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| PluginError::new(-32602, "Missing connection id"))?;
                self.runtime
                    .block_on(self.sessions.drop_connection(connection_id))
                    .map_err(to_plugin_error)?;
                // The connection is gone for good: drop its cached SFTP
                // session so a recycled id never serves a dead channel.
                self.runtime
                    .block_on(self.sftp.invalidate(connection_id));
                Ok(json!({ "success": true }))
            }
            "ssh/connect" => {
                let connection_id = required_string(&params, "connectionId")?;
                self.runtime
                    .block_on(self.sessions.connect(&connection_id))
                    .map_err(to_plugin_error)
            }
            "ssh/disconnect" => {
                let connection_id = required_string(&params, "connectionId")?;
                let result = self
                    .runtime
                    .block_on(self.sessions.disconnect(&connection_id));
                // Free the SFTP slot too; a later reconnect rebuilds it.
                self.runtime.block_on(self.sftp.invalidate(&connection_id));
                result.map_err(to_plugin_error)
            }
            "ssh/status" => {
                let connection_id = params
                    .get("connectionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                Ok(self
                    .runtime
                    .block_on(self.sessions.status(connection_id)))
            }
            // M2 file-manager surface (PLAN_M2.md): every user path goes
            // through the U1 normalizer inside the sftp module, so the arms
            // only parse and shape.
            "sftp/home" => {
                let connection_id = required_string(&params, "connectionId")?;
                let path = self
                    .runtime
                    .block_on(self.sftp.home(&self.sessions, &connection_id))
                    .map_err(to_plugin_error)?;
                Ok(json!({ "path": path }))
            }
            "sftp/list" => {
                let connection_id = required_string(&params, "connectionId")?;
                let path = required_string(&params, "path")?;
                let entries = self
                    .runtime
                    .block_on(self.sftp.list(&self.sessions, &connection_id, &path))
                    .map_err(to_plugin_error)?;
                let entries = serde_json::to_value(entries)
                    .map_err(|error| PluginError::new(-32603, error.to_string()))?;
                Ok(json!({ "entries": entries }))
            }
            "sftp/stat" => {
                let connection_id = required_string(&params, "connectionId")?;
                let path = required_string(&params, "path")?;
                self.runtime
                    .block_on(self.sftp.stat(&self.sessions, &connection_id, &path))
                    .map_err(to_plugin_error)
            }
            "sftp/mkdir" => {
                let connection_id = required_string(&params, "connectionId")?;
                let path = required_string(&params, "path")?;
                self.runtime
                    .block_on(self.sftp.mkdir(&self.sessions, &connection_id, &path))
                    .map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            "sftp/rename" => {
                let connection_id = required_string(&params, "connectionId")?;
                let source = required_string(&params, "sourcePath")?;
                let target = required_string(&params, "targetPath")?;
                self.runtime
                    .block_on(self.sftp.rename(&self.sessions, &connection_id, &source, &target))
                    .map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            "sftp/delete" => {
                let connection_id = required_string(&params, "connectionId")?;
                let path = required_string(&params, "path")?;
                let recursive = params.get("recursive").and_then(Value::as_bool).unwrap_or(false);
                self.runtime
                    .block_on(self.sftp.delete(&self.sessions, &connection_id, &path, recursive))
                    .map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            "sftp/read" => {
                let connection_id = required_string(&params, "connectionId")?;
                let path = required_string(&params, "path")?;
                let offset = optional_u64(&params, "offset", 0);
                let max_bytes = read_max_bytes(&params);
                let (data, truncated) = self
                    .runtime
                    .block_on(
                        self.sftp
                            .read(&self.sessions, &connection_id, &path, offset, max_bytes),
                    )
                    .map_err(to_plugin_error)?;
                Ok(json!({
                    "dataBase64": BASE64_STANDARD.encode(data),
                    "truncated": truncated,
                }))
            }
            "sftp/write" => {
                let connection_id = required_string(&params, "connectionId")?;
                let path = required_string(&params, "path")?;
                let data_base64 = required_string(&params, "dataBase64")?;
                self.runtime
                    .block_on(
                        self.sftp
                            .write_base64(&self.sessions, &connection_id, &path, &data_base64),
                    )
                    .map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            // Chunked transfer lanes (U3 engine). The upload binary frames
            // arrive through handle_binary on the `sftp/upload/<taskId>`
            // channel.
            "sftp/upload/start" => {
                let connection_id = required_string(&params, "connectionId")?;
                let remote_path = required_string(&params, "remotePath")?;
                let size = params
                    .get("size")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| PluginError::new(-32602, "Missing upload size"))?;
                let resume_task_id = params
                    .get("resumeTaskId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string);
                self.runtime
                    .block_on(
                        self.engine(emitter)
                            .start_upload(&connection_id, &remote_path, size, resume_task_id),
                    )
                    .map_err(to_plugin_error)
            }
            "sftp/upload/finish" => {
                let task_id = required_string(&params, "taskId")?;
                self.runtime
                    .block_on(self.engine(emitter).finish_upload(&task_id))
                    .map_err(to_plugin_error)
            }
            "sftp/download/start" => {
                let connection_id = required_string(&params, "connectionId")?;
                let remote_path = required_string(&params, "remotePath")?;
                let offset = optional_u64(&params, "offset", 0);
                self.runtime
                    .block_on(
                        self.engine(emitter)
                            .start_download(&connection_id, &remote_path, offset),
                    )
                    .map_err(to_plugin_error)
            }
            "sftp/download/next" => {
                let task_id = required_string(&params, "taskId")?;
                let offset = optional_u64(&params, "offset", 0);
                self.runtime
                    .block_on(self.engine(emitter).next_chunk(&task_id, offset))
                    .map_err(to_plugin_error)
            }
            "sftp/download/finish" => {
                let task_id = required_string(&params, "taskId")?;
                self.runtime
                    .block_on(self.engine(emitter).complete_download(&task_id))
                    .map_err(to_plugin_error)
            }
            "sftp/transfer/cancel" => {
                // Optional reason slug from the workbench ("user",
                // "ack-timeout", ...) surfaces in the ledger so a cancel can
                // be told apart from a server failure on the next bug report.
                let task_id = required_string(&params, "taskId")?;
                let reason = params
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|value| value.chars().take(120).collect::<String>());
                self.runtime
                    .block_on(self.engine(emitter).cancel_transfer(&task_id, reason.as_deref()))
                    .map_err(to_plugin_error)
            }
            "sftp/transfer/status" => {
                let task_id = required_string(&params, "taskId")?;
                self.engine(emitter)
                    .transfer_status(&task_id)
                    .map_err(to_plugin_error)
            }
            _ => Err(PluginError::method_not_found(method)),
        }
    }
}

impl PluginHandler for Plugin {
    fn handle(
        &self,
        _context: RequestContext,
        method: &str,
        params: Value,
        emitter: &PluginEmitter,
    ) -> Result<Value, PluginError> {
        self.dispatch(method, params, emitter)
    }

    fn handle_binary(
        &self,
        channel: &str,
        data: Vec<u8>,
        emitter: &PluginEmitter,
    ) -> Result<(), PluginError> {
        if let Some(task_id) = channel.strip_prefix("sftp/upload/") {
            // Binary handler failures are only logged by the SDK loop, so
            // the workbench would otherwise learn about a desynced/missing
            // upload only through a 30s ack timeout. Mirror the failure as
            // an event it can react to immediately.
            if let Err(error) = self.engine(emitter).append_upload(task_id, &data) {
                let _ = emitter.event(
                    "sftp/upload/error",
                    json!({ "taskId": task_id, "error": error }),
                );
                return Err(to_plugin_error(error));
            }
            return Ok(());
        }
        Err(PluginError::new(
            -32601,
            format!("Unknown binary channel: {channel}"),
        ))
    }
}

fn to_plugin_error(error: String) -> PluginError {
    PluginError::new(-32000, error)
}

fn required_string(params: &Value, key: &str) -> Result<String, PluginError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| PluginError::new(-32602, format!("Missing {key}")))
}

fn optional_u64(params: &Value, key: &str, default: u64) -> u64 {
    params.get(key).and_then(Value::as_u64).unwrap_or(default)
}

/// `sftp/read`'s inline byte budget: default 256 KiB, clamped to
/// [1, 1 MiB] (the reference's `bounded_bytes`, main.rs:2971). Bigger
/// reads belong to the chunked download lane.
fn read_max_bytes(params: &Value) -> usize {
    params
        .get("maxBytes")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(256 * 1024)
        .clamp(1, 1024 * 1024)
}

/// Pure resolver for the plugin data directory so the fallback order is unit
/// testable without mutating process environment state (`lookup` abstracts
/// `std::env::var_os`). An env var counts as set only when present and
/// non-blank after trimming. Fallback order, first available wins:
///
/// 1. `DBX_PLUGIN_DATA_DIR` — host-injected explicit override (future
///    integration point).
/// 2. `DBX_DATA_DIR` → `<DBX_DATA_DIR>/plugin-data/<plugin-id>` (portable/web
///    host mode; `plugin-data/` avoids the installer-managed registration
///    tree).
/// 3. Platform standard user data dir: macOS `$HOME/Library/Application
///    Support`, other unix `${XDG_DATA_HOME:-$HOME/.local/share}`, Windows
///    `%APPDATA%`.
/// 4. `std::env::temp_dir()` — last resort so this function never fails.
fn resolve_plugin_data_dir(lookup: impl Fn(&str) -> Option<OsString>) -> PathBuf {
    let env = |key: &str| {
        lookup(key).filter(|value| !value.to_string_lossy().trim().is_empty())
    };
    if let Some(dir) = env("DBX_PLUGIN_DATA_DIR") {
        return PathBuf::from(dir);
    }
    if let Some(dbx_data_dir) = env("DBX_DATA_DIR") {
        return PathBuf::from(dbx_data_dir)
            .join("plugin-data")
            .join("io.github.mukhsin.remote-workspace");
    }
    let platform_base = if cfg!(windows) {
        env("APPDATA").map(PathBuf::from)
    } else {
        env("HOME").map(|home| {
            let home = PathBuf::from(home);
            if cfg!(target_os = "macos") {
                home.join("Library").join("Application Support")
            } else {
                env("XDG_DATA_HOME")
                    .map_or_else(|| home.join(".local").join("share"), PathBuf::from)
            }
        })
    };
    platform_base
        .map(|base| {
            base.join("dbx-plugin-data")
                .join("io.github.mukhsin.remote-workspace")
        })
        .unwrap_or_else(|| {
            std::env::temp_dir()
                .join("dbx-plugin-data")
                .join("io.github.mukhsin.remote-workspace")
        })
}

fn plugin_data_dir() -> PathBuf {
    // Closure (not the generic `var_os` fn item) so the HRTB bound unifies.
    let requested = resolve_plugin_data_dir(|key| std::env::var_os(key));
    // Docker deployments may provide a read-only or not-yet-mounted DBX data
    // directory. Keep startup viable by falling back to the OS temp
    // directory; the warning makes the loss of persistence explicit to the
    // host logs.
    match prepare_plugin_data_dir(&requested) {
        Ok(data_dir) => data_dir,
        Err(request_error) => {
            let fallback = std::env::temp_dir()
                .join("dbx-plugin-data")
                .join("io.github.mukhsin.remote-workspace");
            match prepare_plugin_data_dir(&fallback) {
                Ok(data_dir) => {
                    eprintln!(
                        "[remote-workspace] data directory {} is unavailable: {request_error}; \
                         using temporary directory {}",
                        requested.display(),
                        data_dir.display()
                    );
                    data_dir
                }
                Err(fallback_error) => {
                    eprintln!(
                        "[remote-workspace] failed to prepare data directories {} ({request_error}) \
                         and {} ({fallback_error})",
                        requested.display(),
                        fallback.display()
                    );
                    requested
                }
            }
        }
    }
}

fn prepare_plugin_data_dir(data_dir: &std::path::Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(data_dir)
        .map_err(|error| format!("{}: {error}", data_dir.display()))?;
    let probe = data_dir.join(format!(".dbx-plugin-write-test-{}", std::process::id()));
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .map_err(|error| format!("{} is not writable: {error}", data_dir.display()))?;
    std::fs::remove_file(&probe)
        .map_err(|error| format!("failed to remove write probe {}: {error}", probe.display()))?;
    // The env vars are the plugin's only path inputs; resolve symlinks and `..`
    // once at the boundary so every store path below it is canonical.
    std::fs::canonicalize(data_dir).map_err(|error| format!("{}: {error}", data_dir.display()))
}

fn main() -> std::io::Result<()> {
    let plugin = Plugin::new().map_err(std::io::Error::other)?;
    PluginServer::new(
        PluginMetadata::new("io.github.mukhsin.remote-workspace", env!("CARGO_PKG_VERSION"))
            .with_capability("connections")
            .with_capability("events"),
        plugin,
    )
    .transport(PluginTransport::Framed)
    .serve()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup_from<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |key: &str| {
            pairs
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| OsString::from(*value))
        }
    }

    #[test]
    fn plugin_data_dir_env_var_takes_priority() {
        let dir = resolve_plugin_data_dir(lookup_from(&[
            ("DBX_PLUGIN_DATA_DIR", "/tmp/explicit-plugin-data"),
            ("DBX_DATA_DIR", "/tmp/unused-dbx-data"),
            ("HOME", "/Users/unused"),
        ]));
        assert_eq!(dir, PathBuf::from("/tmp/explicit-plugin-data"));
    }

    #[test]
    fn blank_env_values_are_treated_as_unset() {
        // A blank DBX_PLUGIN_DATA_DIR must not win; DBX_DATA_DIR still applies.
        let dir = resolve_plugin_data_dir(lookup_from(&[
            ("DBX_PLUGIN_DATA_DIR", "   "),
            ("DBX_DATA_DIR", "/tmp/dbx-root"),
            ("HOME", "/Users/unused"),
        ]));
        assert_eq!(
            dir,
            PathBuf::from("/tmp/dbx-root")
                .join("plugin-data")
                .join("io.github.mukhsin.remote-workspace")
        );
    }

    #[test]
    fn dbx_data_dir_maps_into_plugin_data_tree() {
        let dir = resolve_plugin_data_dir(lookup_from(&[
            ("DBX_DATA_DIR", "/tmp/dbx-root"),
            ("HOME", "/Users/unused"),
        ]));
        assert_eq!(
            dir,
            PathBuf::from("/tmp/dbx-root")
                .join("plugin-data")
                .join("io.github.mukhsin.remote-workspace")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_home_falls_back_to_application_support() {
        let dir = resolve_plugin_data_dir(lookup_from(&[("HOME", "/Users/tester")]));
        assert_eq!(
            dir,
            PathBuf::from("/Users/tester")
                .join("Library/Application Support")
                .join("dbx-plugin-data")
                .join("io.github.mukhsin.remote-workspace")
        );
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn unix_xdg_data_home_is_preferred_over_local_share() {
        let with_xdg = resolve_plugin_data_dir(lookup_from(&[
            ("XDG_DATA_HOME", "/xdg/data"),
            ("HOME", "/Users/tester"),
        ]));
        assert_eq!(
            with_xdg,
            PathBuf::from("/xdg/data/dbx-plugin-data/io.github.mukhsin.remote-workspace")
        );
        let without_xdg = resolve_plugin_data_dir(lookup_from(&[("HOME", "/Users/tester")]));
        assert_eq!(
            without_xdg,
            PathBuf::from("/Users/tester/.local/share/dbx-plugin-data/io.github.mukhsin.remote-workspace")
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_falls_back_to_appdata() {
        let dir = resolve_plugin_data_dir(lookup_from(&[(
            "APPDATA",
            r"C:\Users\tester\AppData\Roaming",
        )]));
        assert_eq!(
            dir,
            PathBuf::from(r"C:\Users\tester\AppData\Roaming")
                .join("dbx-plugin-data")
                .join("io.github.mukhsin.remote-workspace")
        );
    }

    #[test]
    fn all_sources_missing_falls_back_to_temp_dir() {
        let dir = resolve_plugin_data_dir(lookup_from(&[]));
        assert_eq!(
            dir,
            std::env::temp_dir()
                .join("dbx-plugin-data")
                .join("io.github.mukhsin.remote-workspace")
        );
    }

    #[test]
    fn dispatch_rejects_unknown_methods_and_missing_params() {
        let plugin = test_plugin();
        let (emitter, _) = test_emitter();
        let error = plugin
            .dispatch("ssh/terminal/open", json!({}), &emitter)
            .unwrap_err();
        assert_eq!(error.code, -32601);
        assert!(error.message.contains("ssh/terminal/open"));

        let error = plugin
            .dispatch("ssh/connect", json!({}), &emitter)
            .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("connectionId"));

        // M2 arms parse before any SSH work: missing params are -32602.
        let error = plugin
            .dispatch("sftp/list", json!({ "path": "/" }), &emitter)
            .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("connectionId"));
        let error = plugin
            .dispatch(
                "sftp/upload/start",
                json!({ "connectionId": "c", "remotePath": "/x" }),
                &emitter,
            )
            .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("size"));
    }

    #[test]
    fn dispatch_parses_and_stores_a_connection() {
        let plugin = test_plugin();
        let (emitter, _) = test_emitter();
        let result = plugin
            .dispatch(
                "connection/connect",
                json!({
                    "connection": {
                        "id": "conn-1",
                        "host": "127.0.0.1",
                        "port": 22,
                        "username": "ops",
                        "external_config": { "auth_method": "password" },
                        "connection_secrets": { "password": "secret" },
                    }
                }),
                &emitter,
            )
            .expect("connect must register the profile");
        assert_eq!(result["success"], true);
        let status = plugin
            .dispatch("ssh/status", json!({}), &emitter)
            .expect("status lists rows");
        let rows = status["sessions"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["connectionId"], "conn-1");
        assert_eq!(rows[0]["state"], "closed");
        assert!(!status.to_string().contains("secret"));
    }

    /// A plugin wired to throwaway directories, no live sessions.
    fn test_plugin() -> Plugin {
        let store = tempfile::tempdir().expect("temp store");
        let runtime = Runtime::new().unwrap();
        let sessions = Arc::new(SessionManager::new(store.path().to_path_buf()));
        Plugin {
            runtime,
            sessions,
            sftp: Arc::new(SftpClient::new()),
            transfer_dir: store.path().join("transfers"),
            engine_once: OnceLock::new(),
        }
    }

    /// The SDK's test emitter writes every event into the returned sink;
    /// tests assert on its bytes.
    fn test_emitter() -> (PluginEmitter, Arc<std::sync::Mutex<Vec<u8>>>) {
        let sink = Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
        let emitter = PluginEmitter::for_tests(
            Arc::new(std::sync::Mutex::new(Box::new(SinkClone(sink.clone()))
                as Box<dyn std::io::Write + Send>)),
            PluginTransport::Framed,
        );
        (emitter, sink)
    }

    /// Writes into a shared byte sink; `Box<dyn Write>` needs one owner, so
    /// the clone shares the Arc.
    struct SinkClone(Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for SinkClone {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("sink").extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn sftp_read_budget_defaults_to_256_kib_and_clamps() {
        assert_eq!(read_max_bytes(&json!({})), 256 * 1024);
        assert_eq!(read_max_bytes(&json!({ "maxBytes": 10 })), 10);
        assert_eq!(read_max_bytes(&json!({ "maxBytes": 0 })), 1);
        assert_eq!(
            read_max_bytes(&json!({ "maxBytes": 8 * 1024 * 1024 })),
            1024 * 1024,
            "bigger reads belong to the chunked download lane"
        );
    }

    #[test]
    fn unknown_binary_channels_are_method_not_found() {
        let plugin = test_plugin();
        let (emitter, _sink) = test_emitter();
        let error = plugin
            .handle_binary("sftp/download/none", vec![], &emitter)
            .unwrap_err();
        assert_eq!(error.code, -32601);
        assert!(error.message.contains("Unknown binary channel"));
    }

    #[test]
    fn upload_frame_to_an_unknown_task_mirrors_an_error_event() {
        let plugin = test_plugin();
        let (emitter, sink) = test_emitter();
        let error = plugin
            .handle_binary(
                "sftp/upload/no-such-task",
                0u64.to_be_bytes().to_vec(),
                &emitter,
            )
            .unwrap_err();
        assert!(error.message.contains("Upload task was not found"));
        let bytes = sink.lock().expect("sink").clone();
        let text = String::from_utf8(bytes).expect("framed json");
        assert!(
            text.contains("sftp/upload/error") && text.contains("no-such-task"),
            "the workbench learns of the failure immediately: {text}"
        );
    }
}
