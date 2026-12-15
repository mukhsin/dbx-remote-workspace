// DBX Remote Workspace sidecar, M1 foundation: SSH connection manager with
// strict host-key verification.
//
// The data-dir resolution is extracted from jinpy666/dbx-plugin-ssh
// backend/src/main.rs (MIT, Copyright (c) 2026 jinpy.he). Modified from
// original: the plugin-id suffix and the write-probe name are ours, and the
// MCP/local-shell/telnet/serial/vnc/rdp boot branches are cut.

mod local;
mod logs;
mod model;
mod security;
mod sessions;
mod sftp;
mod ssh;

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use dbx_plugin_sdk::{
    PluginEmitter, PluginError, PluginHandler, PluginMetadata, PluginServer, PluginTransport,
    RequestContext,
};
use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::local::LocalGateway;
use crate::logs::entry::Level;
use crate::logs::filter::{Condition, FilterSet, Join};
use crate::logs::parser::{CustomParser, Parser};
use crate::logs::reader;
use crate::logs::search::{
    self, ExportCursor, ExportRequest, ParseCache, RemoteFile, SearchRequest, Sort,
};
use crate::logs::tail::{self, TailRegistry, TailRequest};
use crate::logs::time::parse_time;
use crate::model::ConnectionProfile;
use crate::security::path_validation::normalize_remote_path;
use crate::sessions::lifecycle;
use crate::sessions::manager::SessionManager;
use crate::sftp::{SftpClient, TransferEngine, TransferEvents};

/// M1 dispatch: one arm per RPC method. The manifest declares the
/// connection provider's capabilities test/connect/disconnect and the
/// workbench "Files, Logs, and Editor tabs"; the dispatch drives the live
/// session through ssh/connect, ssh/disconnect, ssh/status (REQUIREMENTS.md
/// section 6), the M2 sftp/* file-manager surface and its chunked transfer
/// lanes, and the M4 log explorer: logs/open, logs/read, logs/search,
/// logs/tail/start, logs/tail/stop, logs/export (REQUIREMENTS.md section 6,
/// with export recorded there as a new method beyond the section 6 list).
/// Every unknown method falls through to method_not_found so the manifest
/// and the dispatch can never drift silently.
struct Plugin {
    runtime: Runtime,
    sessions: Arc<SessionManager>,
    /// SFTP session cache shared by the sftp/* methods, the logs/* engines,
    /// and the transfer engine, so a connection holds one SFTP channel, not
    /// parallel ones.
    sftp: Arc<SftpClient>,
    /// Spool/meta directory of the transfer engine under the data dir.
    transfer_dir: PathBuf,
    /// Built on first use: the SDK hands the event emitter per request, so
    /// the engine (which owns its event sink for background tasks) is
    /// constructed from the first request's emitter clone.
    engine_once: OnceLock<Arc<TransferEngine>>,
    /// Live tail streams keyed by streamId; ssh/connection disconnect stops
    /// a whole connection through the `{connectionId}:` prefix cascade.
    tails: Arc<TailRegistry>,
    /// Bounded parsed-file cache shared by logs/open and logs/search so one
    /// file parses once across both methods (NFR-2.7).
    logs_cache: Arc<Mutex<ParseCache>>,
    /// M5 local lane: the workbench's local pane and the saveFile sink.
    /// Local ops never touch SSH sessions, so this gateway holds no
    /// connection state; its env lookup is injectable for tests.
    local: LocalGateway,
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
            tails: Arc::new(TailRegistry::new()),
            logs_cache: Arc::new(Mutex::new(ParseCache::new())),
            local: LocalGateway::new(data_dir.clone()),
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
            // M5 U1 local lane (PLAN_M5.md): the workbench's local pane on
            // Desktop. Dispatched at the same level as "ping" — no
            // connectionId, no session lookup.
            "local/capabilities" => Ok(self.local.capabilities()),
            "local/home" => self
                .local
                .home()
                .map(|path| json!({ "path": path }))
                .map_err(to_plugin_error),
            "local/roots" => {
                let entries = self.local.roots();
                let entries = serde_json::to_value(entries)
                    .map_err(|error| PluginError::new(-32603, error.to_string()))?;
                Ok(json!({ "entries": entries }))
            }
            "local/list" => {
                let path = required_string(&params, "path")?;
                let entries = self.local.list(&path).map_err(to_plugin_error)?;
                let entries = serde_json::to_value(entries)
                    .map_err(|error| PluginError::new(-32603, error.to_string()))?;
                Ok(json!({ "entries": entries }))
            }
            "local/mkdir" => {
                let path = required_string(&params, "path")?;
                self.local.mkdir(&path).map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            "local/rename" => {
                let source = required_string(&params, "sourcePath")?;
                let target = required_string(&params, "targetPath")?;
                self.local
                    .rename(&source, &target)
                    .map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            "local/delete" => {
                let path = required_string(&params, "path")?;
                let recursive = params
                    .get("recursive")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.local
                    .delete(&path, recursive)
                    .map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            "local/saveFile" => {
                let name = required_string(&params, "name")?;
                let data_base64 = required_string(&params, "dataBase64")?;
                let path = self
                    .local
                    .save_file(&name, &data_base64)
                    .map_err(to_plugin_error)?;
                Ok(json!({ "path": path, "success": true }))
            }
            "local/read" => {
                let path = required_string(&params, "path")?;
                let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
                let length = params.get("length").and_then(Value::as_u64);
                let data = self
                    .local
                    .read_file(&path, offset, length)
                    .map_err(to_plugin_error)?;
                Ok(json!({
                    "dataBase64": BASE64_STANDARD.encode(&data),
                    "size": data.len(),
                }))
            }
            "connection/test" => {
                let profile =
                    ConnectionProfile::from_lifecycle_params(&params).map_err(to_plugin_error)?;
                self.runtime
                    .block_on(lifecycle::test_connection(&self.sessions, &profile))
                    .map_err(to_plugin_error)?;
                Ok(json!({
                    "success": true,
                    "message": "SSH handshake, host-key verification, and authentication succeeded",
                }))
            }
            "connection/connect" => {
                let profile =
                    ConnectionProfile::from_lifecycle_params(&params).map_err(to_plugin_error)?;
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
                // Decision 10: a connection's tail streams die with it,
                // before the transport can strand their polls.
                self.tails.stop_prefix(connection_id);
                self.runtime
                    .block_on(self.sessions.drop_connection(connection_id))
                    .map_err(to_plugin_error)?;
                // The connection is gone for good: drop its cached SFTP
                // session so a recycled id never serves a dead channel.
                self.runtime.block_on(self.sftp.invalidate(connection_id));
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
                // Stop the streams before the transport vanishes under them.
                self.tails.stop_prefix(&connection_id);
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
                Ok(self.runtime.block_on(self.sessions.status(connection_id)))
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
                    .block_on(
                        self.sftp
                            .rename(&self.sessions, &connection_id, &source, &target),
                    )
                    .map_err(to_plugin_error)?;
                Ok(json!({ "success": true }))
            }
            "sftp/delete" => {
                let connection_id = required_string(&params, "connectionId")?;
                let path = required_string(&params, "path")?;
                let recursive = params
                    .get("recursive")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.runtime
                    .block_on(
                        self.sftp
                            .delete(&self.sessions, &connection_id, &path, recursive),
                    )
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
                    .block_on(self.sftp.read(
                        &self.sessions,
                        &connection_id,
                        &path,
                        offset,
                        max_bytes,
                    ))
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
                    .block_on(self.sftp.write_base64(
                        &self.sessions,
                        &connection_id,
                        &path,
                        &data_base64,
                    ))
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
                    .block_on(self.engine(emitter).start_upload(
                        &connection_id,
                        &remote_path,
                        size,
                        resume_task_id,
                    ))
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
                    .block_on(self.engine(emitter).start_download(
                        &connection_id,
                        &remote_path,
                        offset,
                    ))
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
                    .block_on(
                        self.engine(emitter)
                            .cancel_transfer(&task_id, reason.as_deref()),
                    )
                    .map_err(to_plugin_error)
            }
            "sftp/transfer/status" => {
                let task_id = required_string(&params, "taskId")?;
                self.engine(emitter)
                    .transfer_status(&task_id)
                    .map_err(to_plugin_error)
            }
            // M4 log explorer surface (PLAN_M4.md U6). Every `file` is an
            // absolute remote path normalized at the boundary (decision 1);
            // open and search share the parse cache so one file parses once
            // across both methods; tail payload rides the binary channel
            // logs/tail/<streamId> with control events on logs/tail/event
            // (decision 6); export continues from the caller-echoed cursor
            // (decision 8).
            "logs/open" => {
                let connection_id = required_string(&params, "connectionId")?;
                let file = log_file(&params)?;
                let (forced, custom) = log_parser(&params)?;
                let summary = self.runtime.block_on(async {
                    let lease = self
                        .sftp
                        .session(&self.sessions, &connection_id)
                        .await
                        .map_err(to_plugin_error)?;
                    let source = RemoteFile {
                        lease: &lease,
                        path: &file,
                    };
                    // Key the parse by the file's current fingerprint: an
                    // edited file (editor save, appender) must re-parse, not
                    // serve the cached one.
                    let key = match tail::stat_identity(&lease, &file).await {
                        Ok(identity) => {
                            search::parse_cache_key(&file, Some((identity.size, identity.mtime)))
                        }
                        Err(_) => search::parse_cache_key(&file, None),
                    };
                    search::open(&source, &self.logs_cache, &key, forced, custom.as_ref())
                        .await
                        .map_err(to_plugin_error)
                })?;
                Ok(json!({
                    "parser": summary.parser.as_str(),
                    "entries": summary.entries,
                    "continuationLines": summary.continuation_lines,
                }))
            }
            "logs/read" => {
                let connection_id = required_string(&params, "connectionId")?;
                let file = log_file(&params)?;
                let offset = optional_u64(&params, "offset", 0);
                let max_bytes = read_max_bytes(&params);
                let (data, at_eof, file_size) = self.runtime.block_on(async {
                    let lease = self
                        .sftp
                        .session(&self.sessions, &connection_id)
                        .await
                        .map_err(to_plugin_error)?;
                    // REQUIREMENTS section 6 pins fileSize in the read
                    // response, so the driver can check a chunk union
                    // against the file without a separate stat.
                    let file_size = tail::stat_identity(&lease, &file)
                        .await
                        .map_err(to_plugin_error)?
                        .size;
                    let (data, at_eof) = reader::read_chunk(&lease, &file, offset, max_bytes)
                        .await
                        .map_err(to_plugin_error)?;
                    Ok((data, at_eof, file_size))
                })?;
                let next_offset = offset + data.len() as u64;
                Ok(json!({
                    "dataBase64": BASE64_STANDARD.encode(data),
                    "nextOffset": next_offset,
                    "fileSize": file_size,
                    "truncated": !at_eof,
                }))
            }
            "logs/search" => {
                let connection_id = required_string(&params, "connectionId")?;
                let file = log_file(&params)?;
                let (forced, custom) = log_parser(&params)?;
                let filter = log_filter(&params)?;
                let page = optional_u64(&params, "page", 1) as usize;
                let page_size =
                    optional_u64(&params, "pageSize", crate::logs::DEFAULT_PAGE_SIZE as u64)
                        as usize;
                let sort = log_sort(&params)?;
                let context = optional_u64(&params, "context", 0) as usize;
                let outcome = self.runtime.block_on(async {
                    let lease = self
                        .sftp
                        .session(&self.sessions, &connection_id)
                        .await
                        .map_err(to_plugin_error)?;
                    let source = RemoteFile {
                        lease: &lease,
                        path: &file,
                    };
                    let key = match tail::stat_identity(&lease, &file).await {
                        Ok(identity) => {
                            search::parse_cache_key(&file, Some((identity.size, identity.mtime)))
                        }
                        Err(_) => search::parse_cache_key(&file, None),
                    };
                    search::search(
                        &source,
                        &self.logs_cache,
                        &key,
                        SearchRequest {
                            forced,
                            custom: custom.as_ref(),
                            filter: &filter,
                            page,
                            page_size,
                            sort,
                            context,
                        },
                    )
                    .await
                    .map_err(to_plugin_error)
                })?;
                let mut page = serde_json::to_value(outcome.page)
                    .map_err(|error| PluginError::new(-32603, error.to_string()))?;
                page["parser"] = json!(outcome.parser.as_str());
                Ok(page)
            }
            "logs/tail/start" => {
                let connection_id = required_string(&params, "connectionId")?;
                let file = log_file(&params)?;
                let last_n = params
                    .get("lastN")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize);
                // Fail a dead connection or a missing file here with typed
                // errors instead of handing back a streamId that dies on its
                // first poll; the engine's error event stays for mid-stream
                // races (E2E S27 wants a clean synchronous failure).
                self.runtime.block_on(async {
                    let lease = self
                        .sftp
                        .session(&self.sessions, &connection_id)
                        .await
                        .map_err(to_plugin_error)?;
                    tail::stat_identity(&lease, &file)
                        .await
                        .map_err(to_plugin_error)
                        .map(|_| ())
                })?;
                let stream_id = tail_stream_id(&connection_id, &file);
                let stop = self.tails.register(&stream_id);
                self.runtime.spawn(tail::run_tail(
                    Arc::clone(&self.sftp),
                    Arc::clone(&self.sessions),
                    emitter.clone(),
                    TailRequest::new(stream_id.clone(), file, last_n),
                    stop,
                ));
                Ok(json!({ "streamId": stream_id }))
            }
            "logs/tail/stop" => {
                let stream_id = required_string(&params, "streamId")?;
                if !self.tails.stop(&stream_id) {
                    return Err(PluginError::new(
                        -32000,
                        format!("Tail stream was not found: {stream_id}"),
                    ));
                }
                Ok(json!({ "success": true }))
            }
            "logs/export" => {
                let connection_id = required_string(&params, "connectionId")?;
                let file = log_file(&params)?;
                let (forced, custom) = log_parser(&params)?;
                let filter = log_filter(&params)?;
                let cursor = params.get("cursor").unwrap_or(&Value::Null);
                let cursor = ExportCursor {
                    line: optional_u64(cursor, "line", 0),
                    offset: optional_u64(cursor, "offset", 0),
                };
                let chunk = self.runtime.block_on(async {
                    let lease = self
                        .sftp
                        .session(&self.sessions, &connection_id)
                        .await
                        .map_err(to_plugin_error)?;
                    let source = RemoteFile {
                        lease: &lease,
                        path: &file,
                    };
                    let parser = search::resolve_parser(&source, forced, custom.as_ref())
                        .await
                        .map_err(to_plugin_error)?;
                    search::export_chunk(
                        &source,
                        ExportRequest {
                            parser: &parser,
                            filter: &filter,
                            cursor,
                        },
                    )
                    .await
                    .map_err(to_plugin_error)
                })?;
                Ok(json!({
                    "lines": chunk.lines,
                    "nextLine": chunk.next_line,
                    "nextOffset": chunk.next_offset,
                    "eof": chunk.eof,
                }))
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
        if let Some(stream_id) = channel.strip_prefix(tail::TAIL_CHANNEL_PREFIX) {
            // Tail channels are sidecar-to-UI only (decision 6): the frames
            // an inbound message would carry are a UI-side protocol error,
            // answered on the event lane the stream already uses.
            let _ = emitter.event(
                tail::TAIL_EVENT_METHOD,
                json!({
                    "streamId": stream_id,
                    "type": "error",
                    "message": "logs/tail channels are sidecar-to-UI; inbound frames are rejected",
                }),
            );
            return Err(PluginError::new(
                -32601,
                format!("logs/tail channels do not accept inbound frames: {channel}"),
            ));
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

/// `sftp/read` and `logs/read`'s inline byte budget: default 256 KiB,
/// clamped to [1, 1 MiB] (the reference's `bounded_bytes`, main.rs:2971).
/// Bigger reads belong to the chunked download lane.
fn read_max_bytes(params: &Value) -> usize {
    params
        .get("maxBytes")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(256 * 1024)
        .clamp(1, 1024 * 1024)
}

/// The logs methods' `file` param, validated and normalized at the RPC
/// boundary (PLAN_M4 decision 1: absolute remote paths only).
fn log_file(params: &Value) -> Result<String, PluginError> {
    let raw = required_string(params, "file")?;
    normalize_remote_path(&raw).map_err(|message| PluginError::new(-32602, message))
}

/// The logs methods' `parser` override plus the optional custom-parser
/// chain: an absent `parser` means auto-detect (which picks up
/// `customPattern` when present, FR-4.17), "custom" runs the custom parser
/// alone and requires `customPattern`.
fn log_parser(params: &Value) -> Result<(Option<Parser>, Option<CustomParser>), PluginError> {
    let custom = params
        .get("customPattern")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|pattern| !pattern.is_empty())
        .map(|pattern| {
            CustomParser::new(pattern).map_err(|message| PluginError::new(-32602, message))
        })
        .transpose()?;
    let forced = match params.get("parser").and_then(Value::as_str) {
        None | Some("") => None,
        Some("log4j") => Some(Parser::Log4j),
        Some("json") => Some(Parser::JsonLines),
        Some("plain") => Some(Parser::PlainText),
        Some("custom") => {
            let custom = custom.clone().ok_or_else(|| {
                PluginError::new(-32602, "parser \"custom\" requires customPattern")
            })?;
            Some(Parser::Custom(custom))
        }
        Some(other) => return Err(PluginError::new(-32602, format!("Unknown parser: {other}"))),
    };
    Ok((forced, custom))
}

/// One trimmed, non-blank string field of the filter object.
fn filter_text(filter: &Value, key: &str) -> Option<String> {
    filter
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

/// The search/export `filter` object: keyword (multi-word AND), regex,
/// structured level, tz-aware time bounds, joined AND/OR (FR-4.6). Invalid
/// regexes and times are clean parse errors (E2E S27), raised before any
/// SSH work.
fn log_filter(params: &Value) -> Result<FilterSet, PluginError> {
    let filter = params.get("filter").unwrap_or(&Value::Null);
    let join = match filter.get("join").and_then(Value::as_str) {
        None | Some("") | Some("and") => Join::And,
        Some("or") => Join::Or,
        Some(other) => {
            return Err(PluginError::new(
                -32602,
                format!("Unknown filter join: {other}"),
            ))
        }
    };
    let mut conditions = Vec::new();
    if let Some(keyword) = filter_text(filter, "keyword") {
        conditions.push(Condition::Keyword(keyword));
    }
    if let Some(regex) = filter_text(filter, "regex") {
        conditions.push(Condition::Regex(regex));
    }
    if let Some(level) = filter_text(filter, "level") {
        let level = Level::from_token(&level)
            .ok_or_else(|| PluginError::new(-32602, format!("Unknown log level: {level}")))?;
        conditions.push(Condition::Level(level));
    }
    for (key, build) in [
        (
            "timeFrom",
            Condition::TimeFrom as fn(crate::logs::time::TimeKey) -> Condition,
        ),
        (
            "timeTo",
            Condition::TimeTo as fn(crate::logs::time::TimeKey) -> Condition,
        ),
    ] {
        if let Some(text) = filter_text(filter, key) {
            let time = parse_time(&text).ok_or_else(|| {
                PluginError::new(-32602, format!("Unparsable filter {key}: {text}"))
            })?;
            conditions.push(build(time));
        }
    }
    // Regex compile errors surface here as clean -32602s.
    FilterSet::compile(join, conditions).map_err(|message| PluginError::new(-32602, message))
}

fn log_sort(params: &Value) -> Result<Sort, PluginError> {
    match params.get("sort").and_then(Value::as_str) {
        None | Some("") | Some("asc") => Ok(Sort::Asc),
        Some("desc") => Ok(Sort::Desc),
        Some(other) => Err(PluginError::new(-32602, format!("Unknown sort: {other}"))),
    }
}

/// Decision 10 stream id: `{connectionId}:{file}:{millis}`, so the stop
/// cascade can drop a whole connection by its `{connectionId}:` prefix.
fn tail_stream_id(connection_id: &str, file: &str) -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    format!("{connection_id}:{file}:{millis}")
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
    let env = |key: &str| lookup(key).filter(|value| !value.to_string_lossy().trim().is_empty());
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
        PluginMetadata::new(
            "io.github.mukhsin.remote-workspace",
            env!("CARGO_PKG_VERSION"),
        )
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
            PathBuf::from(
                "/Users/tester/.local/share/dbx-plugin-data/io.github.mukhsin.remote-workspace"
            )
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

        // M4 logs arms are ordinary methods: unknown names stay -32601 and
        // param problems are -32602 before any SSH work.
        let error = plugin
            .dispatch("logs/browse", json!({}), &emitter)
            .unwrap_err();
        assert_eq!(error.code, -32601);
        assert!(error.message.contains("logs/browse"));
        let error = plugin
            .dispatch("logs/read", json!({ "connectionId": "c" }), &emitter)
            .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("file"));
        let error = plugin
            .dispatch(
                "logs/open",
                json!({ "connectionId": "c", "file": "../etc/passwd" }),
                &emitter,
            )
            .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains(".."));
    }

    #[test]
    fn logs_filter_and_parser_params_are_validated_before_any_ssh() {
        let plugin = test_plugin();
        let (emitter, _) = test_emitter();
        let base = json!({ "connectionId": "c", "file": "/tmp/a.log" });

        let rejects = [
            (
                json!({ "filter": { "regex": "(" } }),
                "invalid regular expression",
            ),
            (
                json!({ "filter": { "level": "ERR" } }),
                "Unknown log level: ERR",
            ),
            (
                json!({ "filter": { "join": "xor" } }),
                "Unknown filter join: xor",
            ),
            (
                json!({ "filter": { "timeFrom": "yesterday" } }),
                "Unparsable filter timeFrom",
            ),
            (json!({ "parser": "csv" }), "Unknown parser: csv"),
            (json!({ "parser": "custom" }), "requires customPattern"),
            (
                json!({ "customPattern": "(" }),
                "invalid regular expression",
            ),
            (json!({ "sort": "sideways" }), "Unknown sort: sideways"),
        ];
        for (extra, expected) in rejects {
            let mut params = base.clone();
            params
                .as_object_mut()
                .expect("object")
                .extend(extra.as_object().expect("object").clone());
            let error = plugin
                .dispatch("logs/search", params, &emitter)
                .unwrap_err();
            assert_eq!(error.code, -32602, "{expected}: {}", error.message);
            assert!(
                error.message.contains(expected),
                "{expected}: {}",
                error.message
            );
        }
    }

    #[test]
    fn logs_arms_fail_cleanly_on_an_unknown_connection() {
        let plugin = test_plugin();
        let (emitter, _) = test_emitter();
        for method in ["logs/open", "logs/read", "logs/search", "logs/export"] {
            let error = plugin
                .dispatch(
                    method,
                    json!({ "connectionId": "ghost", "file": "/tmp/a.log" }),
                    &emitter,
                )
                .unwrap_err();
            assert!(
                error.message.contains("No active SSH session"),
                "{method}: {}",
                error.message
            );
        }
        // tail/start answers the same way instead of returning a streamId
        // whose task dies on its first poll (E2E S27).
        let error = plugin
            .dispatch(
                "logs/tail/start",
                json!({ "connectionId": "ghost", "file": "/tmp/a.log" }),
                &emitter,
            )
            .unwrap_err();
        assert!(error.message.contains("No active SSH session"));
        assert_eq!(
            plugin.tails.len(),
            0,
            "nothing registered for a failed start"
        );
    }

    #[test]
    fn tail_stop_on_an_unknown_stream_is_a_clean_error() {
        let plugin = test_plugin();
        let (emitter, _) = test_emitter();
        let error = plugin
            .dispatch(
                "logs/tail/stop",
                json!({ "streamId": "conn:/a.log:1" }),
                &emitter,
            )
            .unwrap_err();
        assert!(error.message.contains("Tail stream was not found"));
    }

    #[test]
    fn tail_stream_ids_carry_connection_file_and_millis() {
        let id = tail_stream_id("conn-1", "/tmp/a.log");
        let parts: Vec<&str> = id.split(':').collect();
        assert_eq!(parts[0], "conn-1");
        assert_eq!(parts[1], "/tmp/a.log");
        assert!(parts[2].parse::<u64>().is_ok(), "millis suffix: {id}");
        // The stop cascade keys on the connection prefix (decision 10).
        assert!(id.starts_with("conn-1:"));
    }

    #[test]
    fn disconnect_stops_the_registered_tail_streams() {
        let plugin = test_plugin();
        let (emitter, _) = test_emitter();
        let _ = plugin.tails.register("conn-1:/a.log:11");
        let _ = plugin.tails.register("conn-1:/b.log:12");
        let _ = plugin.tails.register("conn-2:/a.log:13");
        plugin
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
        plugin
            .dispatch(
                "connection/disconnect",
                json!({ "connection": { "id": "conn-1" } }),
                &emitter,
            )
            .expect("disconnect");
        assert_eq!(
            plugin.tails.len(),
            1,
            "conn-1 streams stopped, conn-2 untouched"
        );

        // ssh/disconnect stops the streams even when the session itself is
        // already gone; the cascade runs before the manager can fail.
        let _ = plugin.tails.register("conn-9:/a.log:99");
        let _ = plugin.dispatch(
            "ssh/disconnect",
            json!({ "connectionId": "conn-9" }),
            &emitter,
        );
        assert!(
            !plugin.tails.stop("conn-9:/a.log:99"),
            "conn-9's stream was already stopped by the cascade"
        );
    }

    #[test]
    fn inbound_frame_on_a_tail_channel_mirrors_an_error_event() {
        let plugin = test_plugin();
        let (emitter, sink) = test_emitter();
        let error = plugin
            .handle_binary("logs/tail/conn-1:/tmp/a.log:5", vec![0u8; 10], &emitter)
            .unwrap_err();
        assert_eq!(error.code, -32601);
        assert!(error.message.contains("do not accept inbound frames"));
        let bytes = sink.lock().expect("sink").clone();
        // Framed transport prefixes every JSON frame with kind + length
        // bytes, so decode lossily and assert on the payload text.
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            text.contains("logs/tail/event") && text.contains("conn-1:/tmp/a.log:5"),
            "the workbench learns of the protocol error immediately: {text}"
        );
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
            tails: Arc::new(TailRegistry::new()),
            logs_cache: Arc::new(Mutex::new(ParseCache::new())),
            local: LocalGateway::new(store.path().to_path_buf()),
        }
    }

    /// The SDK's test emitter writes every event into the returned sink;
    /// tests assert on its bytes.
    fn test_emitter() -> (PluginEmitter, Arc<std::sync::Mutex<Vec<u8>>>) {
        let sink = Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
        let emitter = PluginEmitter::for_tests(
            Arc::new(std::sync::Mutex::new(
                Box::new(SinkClone(sink.clone())) as Box<dyn std::io::Write + Send>
            )),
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

    /// A plugin bound to the live container env, its own SFTP cache so the
    /// env's own client stays free for setup and cleanup.
    fn plugin_with(sessions: Arc<SessionManager>) -> Plugin {
        let store = tempfile::tempdir().expect("temp store");
        Plugin {
            runtime: Runtime::new().unwrap(),
            sessions,
            sftp: Arc::new(SftpClient::new()),
            transfer_dir: store.path().join("transfers"),
            engine_once: OnceLock::new(),
            tails: Arc::new(TailRegistry::new()),
            logs_cache: Arc::new(Mutex::new(ParseCache::new())),
            local: LocalGateway::new(store.path().to_path_buf()),
        }
    }

    // `#[ignore]` integration test against the live M2 SSH test container
    // (docs/E2E_M2.md environment step). Run with `cargo test -- --ignored`
    // from `backend/` while the container is up. It drives the M4 dispatch
    // arms end to end over one seeded file: open auto-detect counts, bounded
    // read paging, the search envelope, and one export chunk — the same wire
    // the E2E driver (docs/E2E_M4.md) runs against the real samples. Sync on
    // purpose: dispatch block_ons the plugin's own runtime, so the container
    // helpers run on an explicit outer runtime and never wrap a dispatch.
    #[test]
    #[ignore]
    fn logs_dispatch_open_read_search_export_roundtrip() {
        use crate::sftp::container_env::{
            cleanup, env_with_key, mkdirs, unique_work_root, CONNECTION_ID,
        };

        let runtime = Runtime::new().expect("test runtime");
        let env = runtime.block_on(env_with_key()).expect("container env");
        let plugin = plugin_with(Arc::clone(&env.sessions));
        let (emitter, _sink) = test_emitter();
        let root = unique_work_root("u6");
        runtime.block_on(mkdirs(&env, &root)).expect("work root");
        let file = format!("{root}/host.log");
        let body = "2026-01-01 12:00:00,000 ERROR com.x.A - boom\n\tat com.x.A.run(A.java:1)\n\
                    2026-01-01 12:00:01,000 INFO com.x.B - fine\n";
        runtime
            .block_on(
                env.client
                    .write(&env.sessions, CONNECTION_ID, &file, body.as_bytes()),
            )
            .expect("seed log");

        let opened = plugin
            .dispatch(
                "logs/open",
                json!({ "connectionId": CONNECTION_ID, "file": file }),
                &emitter,
            )
            .expect("open");
        assert_eq!(opened["parser"], "log4j");
        assert_eq!(opened["entries"], 2);
        assert_eq!(opened["continuationLines"], 1);

        let read = plugin
            .dispatch(
                "logs/read",
                json!({ "connectionId": CONNECTION_ID, "file": file, "offset": 0, "maxBytes": 16 }),
                &emitter,
            )
            .expect("read");
        let data = BASE64_STANDARD
            .decode(read["dataBase64"].as_str().expect("base64"))
            .expect("decode");
        assert_eq!(data, &body.as_bytes()[..16], "read is bounded by maxBytes");
        assert_eq!(read["nextOffset"], 16);
        assert_eq!(read["truncated"], true);
        assert_eq!(
            read["fileSize"],
            body.len() as u64,
            "read carries the file size"
        );

        let found = plugin
            .dispatch(
                "logs/search",
                json!({
                    "connectionId": CONNECTION_ID,
                    "file": file,
                    "filter": { "level": "ERROR" },
                    "page": 1,
                    "pageSize": 10,
                    "sort": "asc",
                }),
                &emitter,
            )
            .expect("search");
        assert_eq!(
            found["parser"], "log4j",
            "search shares the open parse cache"
        );
        assert_eq!(found["total"], 1);
        assert_eq!(found["page"], 1);
        assert_eq!(found["pageSize"], 10);
        assert_eq!(found["truncated"], false);
        let entries = found["entries"].as_array().expect("entries");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["level"], "ERROR");
        assert!(
            entries[0]["raw"]
                .as_str()
                .expect("raw")
                .contains("A.java:1"),
            "the continuation rides its entry"
        );

        let exported = plugin
            .dispatch(
                "logs/export",
                json!({
                    "connectionId": CONNECTION_ID,
                    "file": file,
                    "filter": { "level": "ERROR" },
                }),
                &emitter,
            )
            .expect("export");
        assert_eq!(exported["eof"], true);
        let lines = exported["lines"].as_array().expect("lines");
        assert_eq!(
            lines.len(),
            2,
            "the ERROR entry rides with its continuation"
        );
        assert_eq!(exported["nextLine"], 2);

        let missing_tail = plugin.dispatch(
            "logs/tail/start",
            json!({ "connectionId": CONNECTION_ID, "file": format!("{root}/no-such.log") }),
            &emitter,
        );
        assert!(
            missing_tail.is_err(),
            "tail on a missing file fails the RPC itself"
        );

        runtime.block_on(cleanup(&env, &root));
    }
}
