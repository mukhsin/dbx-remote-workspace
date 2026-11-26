// DBX Remote Workspace sidecar, M1 foundation: SSH connection manager with
// strict host-key verification.
//
// The data-dir resolution is extracted from jinpy666/dbx-plugin-ssh
// backend/src/main.rs (MIT, Copyright (c) 2026 jinpy.he). Modified from
// original: the plugin-id suffix and the write-probe name are ours, and the
// MCP/local-shell/telnet/serial/vnc/rdp boot branches are cut.

mod model;
mod security;
mod sessions;
mod sftp;
mod ssh;

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::Arc;

use dbx_plugin_sdk::{
    PluginEmitter, PluginError, PluginHandler, PluginMetadata, PluginServer, PluginTransport,
    RequestContext,
};
use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::model::ConnectionProfile;
use crate::sessions::lifecycle;
use crate::sessions::manager::SessionManager;

/// M1 dispatch: one arm per RPC method. The manifest declares the
/// connection provider's capabilities test/connect/disconnect, and the
/// workbench drives the live session through ssh/connect, ssh/disconnect,
/// ssh/status (REQUIREMENTS.md section 6.1); every unknown method falls
/// through to method_not_found so the manifest and the dispatch can never
/// drift silently.
struct Plugin {
    runtime: Runtime,
    sessions: Arc<SessionManager>,
}

impl Plugin {
    fn new() -> Result<Self, String> {
        let data_dir = plugin_data_dir();
        let runtime =
            Runtime::new().map_err(|error| format!("Failed to create async runtime: {error}"))?;
        let sessions = Arc::new(SessionManager::new(data_dir));
        Ok(Self { runtime, sessions })
    }

    fn dispatch(&self, method: &str, params: Value) -> Result<Value, PluginError> {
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
                self.runtime
                    .block_on(self.sessions.disconnect(&connection_id))
                    .map_err(to_plugin_error)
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
        _emitter: &PluginEmitter,
    ) -> Result<Value, PluginError> {
        self.dispatch(method, params)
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
        let plugin = Plugin {
            runtime: Runtime::new().unwrap(),
            sessions: Arc::new(SessionManager::new(std::env::temp_dir())),
        };
        let error = plugin.dispatch("ssh/terminal/open", json!({})).unwrap_err();
        assert_eq!(error.code, -32601);
        assert!(error.message.contains("ssh/terminal/open"));

        let error = plugin.dispatch("ssh/connect", json!({})).unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("connectionId"));
    }

    #[test]
    fn dispatch_parses_and_stores_a_connection() {
        let plugin = Plugin {
            runtime: Runtime::new().unwrap(),
            sessions: Arc::new(SessionManager::new(std::env::temp_dir())),
        };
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
            )
            .expect("connect must register the profile");
        assert_eq!(result["success"], true);
        let status = plugin.dispatch("ssh/status", json!({})).expect("status lists rows");
        let rows = status["sessions"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["connectionId"], "conn-1");
        assert_eq!(rows[0]["state"], "closed");
        assert!(!status.to_string().contains("secret"));
    }
}
