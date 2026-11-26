// Transfer progress payload shapes and the emit seam, extracted from
// jinpy666/dbx-plugin-ssh backend/src/ssh.rs (MIT, Copyright (c) 2026
// jinpy.he): upload_progress_payload (ssh.rs:1784-1810), UploadPhase
// (ssh.rs:1764-1779) and upload_cancel_error (ssh.rs:1815-1821); the
// download payloads mirror the reference's inline json! shapes (start
// ssh.rs:8834, chunk ssh.rs:10319, cancel 10688, complete 10824). Modified
// from original: the compression field of every payload is cut with the
// compression channel, the `compressing` phase is cut with it, and payloads
// carry `connectionId` where the reference carried `sessionId` (M2 decision
// #1: one SSH session per connection, registry keyed by connection id).
// The reference took `&PluginEmitter` per call; this engine takes an emit
// seam (`TransferEvents`) at construction so the dispatch layer (U4) hands
// in the real emitter and tests record events through a fake.

use dbx_plugin_sdk::PluginEmitter;
use serde_json::{json, Value};

/// Outbound event surface of the transfer engine: JSON events and binary
/// channel frames, exactly the two shapes `PluginEmitter` sends across the
/// bridge. Errors surface as plain strings (the plugin error message) so
/// the engine stays free of SDK error plumbing.
pub(crate) trait TransferEvents: Send + Sync + 'static {
    fn event(&self, method: &str, params: Value) -> Result<(), String>;
    fn binary(&self, channel: &str, data: &[u8]) -> Result<(), String>;
}

/// The real bridge sink (U4 wires this). `PluginEmitter` is clonable and its
/// writes are serialized internally, so one clone per engine is enough.
impl TransferEvents for PluginEmitter {
    fn event(&self, method: &str, params: Value) -> Result<(), String> {
        PluginEmitter::event(self, method, params).map_err(|error| error.message)
    }

    fn binary(&self, channel: &str, data: &[u8]) -> Result<(), String> {
        PluginEmitter::binary(self, channel, data).map_err(|error| error.message)
    }
}

/// Upload progress phase: `staging` = bytes buffered into the local spool
/// file, `uploading` = bytes actually pushed to the SFTP server. The two
/// counters restart independently, and the workbench needs the marker to
/// keep its progress bar and speed estimate honest (issue #60; the
/// reference's `compressing` phase is cut with the compression channel).
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum UploadPhase {
    Staging,
    Uploading,
}

impl UploadPhase {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            UploadPhase::Staging => "staging",
            UploadPhase::Uploading => "uploading",
        }
    }
}

/// The file name a transfer event displays: the last path segment, falling
/// back to `default` when the path ends in `/` or has none.
pub(crate) fn remote_file_name(path: &str, default: &str) -> String {
    path.rsplit('/')
        .next()
        .filter(|value| !value.is_empty())
        .unwrap_or(default)
        .to_string()
}

/// Shared shape of every upload progress event; `fileName` is only present
/// on task-start / terminal events (the workbench keeps the name it already
/// displayed for per-chunk events).
#[allow(clippy::too_many_arguments)]
pub(crate) fn upload_progress_payload(
    task_id: &str,
    connection_id: &str,
    file_name: Option<&str>,
    transferred: u64,
    size: u64,
    phase: UploadPhase,
    status: &str,
) -> Value {
    let mut payload = json!({
        "taskId": task_id,
        "connectionId": connection_id,
        "direction": "upload",
        "transferred": transferred,
        "size": size,
        "phase": phase.as_str(),
        "status": status,
    });
    if let Some(file_name) = file_name {
        payload["fileName"] = json!(file_name);
    }
    payload
}

/// Shared shape of every download progress event. Like the reference, the
/// per-chunk event carries no `fileName` and no `phase`; start, cancel and
/// terminal events name the file.
pub(crate) fn download_progress_payload(
    task_id: &str,
    connection_id: &str,
    file_name: Option<&str>,
    transferred: u64,
    size: u64,
    status: &str,
) -> Value {
    let mut payload = json!({
        "taskId": task_id,
        "connectionId": connection_id,
        "direction": "download",
        "transferred": transferred,
        "size": size,
        "status": status,
    });
    if let Some(file_name) = file_name {
        payload["fileName"] = json!(file_name);
    }
    payload
}

/// Error text for a cancelled upload. The optional reason slug comes from
/// the workbench so "Upload cancelled by user" reads differently from an
/// error-triggered cleanup ("Upload cancelled (ack-timeout)").
pub(crate) fn upload_cancel_error(reason: Option<&str>) -> String {
    match reason.map(str::trim).filter(|value| !value.is_empty()) {
        Some("user") => "Upload cancelled by user".to_string(),
        Some(reason) => format!("Upload cancelled ({reason})"),
        None => "Upload cancelled".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_payloads_shape_the_reference_wire_fields() {
        let start = upload_progress_payload(
            "t1",
            "conn-1",
            Some("file.bin"),
            0,
            100,
            UploadPhase::Staging,
            "queued",
        );
        assert_eq!(start["taskId"], "t1");
        assert_eq!(start["connectionId"], "conn-1");
        assert_eq!(start["direction"], "upload");
        assert_eq!(start["phase"], "staging");
        assert_eq!(start["status"], "queued");
        assert_eq!(start["fileName"], "file.bin");
        // Per-chunk events carry no fileName (the workbench keeps its own).
        let chunk = upload_progress_payload(
            "t1",
            "conn-1",
            None,
            100,
            100,
            UploadPhase::Uploading,
            "running",
        );
        assert!(chunk.get("fileName").is_none());
        assert_eq!(chunk["phase"], "uploading");
    }

    #[test]
    fn download_payloads_carry_the_file_name_only_where_present() {
        let start = download_progress_payload("t2", "conn-1", Some("a.log"), 0, 10, "queued");
        assert_eq!(start["direction"], "download");
        assert_eq!(start["fileName"], "a.log");
        let chunk = download_progress_payload("t2", "conn-1", None, 10, 10, "running");
        assert!(chunk.get("fileName").is_none());
        assert!(chunk.get("phase").is_none());
    }

    #[test]
    fn cancel_error_names_the_reason_slug() {
        assert_eq!(
            upload_cancel_error(Some("user")),
            "Upload cancelled by user"
        );
        assert_eq!(
            upload_cancel_error(Some("ack-timeout")),
            "Upload cancelled (ack-timeout)"
        );
        assert_eq!(upload_cancel_error(None), "Upload cancelled");
        assert_eq!(upload_cancel_error(Some("  ")), "Upload cancelled");
    }

    #[test]
    fn remote_file_name_takes_the_last_segment_with_a_default() {
        assert_eq!(remote_file_name("/tmp/e2e/a.bin", "upload"), "a.bin");
        assert_eq!(remote_file_name("/tmp/e2e/", "upload"), "upload");
        assert_eq!(remote_file_name("/", "download"), "download");
    }
}
