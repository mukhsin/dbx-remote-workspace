// Task registries and the transfer engine container, extracted from
// jinpy666/dbx-plugin-ssh backend/src/ssh.rs (MIT, Copyright (c) 2026
// jinpy.he): the uploads / finishing_uploads / downloads registries and
// their state shapes, transfer_status (ssh.rs:11076-11181) and
// cancel_transfer (ssh.rs:10554-10699). Modified from original: the
// compression, sudo-staging, multistream, tree and local-sink fields of the
// reference states are cut with those lanes; the reference's session_id keys
// become connection ids (M2 decision #1); terminal answers that the
// reference served from its persistent transfer history are served from an
// in-memory ring (30 s retention, 200 entries — the reference workbench's
// own terminal retention values) because the history lane is not taken;
// the per-session transfer depth limit is cut (the workbench owns upload
// concurrency, and this milestone's contract has no depth parameter).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::{json, Value};

use crate::sessions::manager::SessionManager;
use crate::sftp::client::SftpClient;
use crate::sftp::operations::remote_transfer_paths;

use super::events::{
    download_progress_payload, remote_file_name, upload_cancel_error, upload_progress_payload,
    TransferEvents, UploadPhase,
};
use super::spool::{remove_upload_meta, sweep_stale_transfer_temps};

/// How long a terminal task payload stays answerable through
/// `sftp/transfer/status` after its registry entry is gone. Matches the
/// reference workbench's own terminal retention (plan decision #7).
const TERMINAL_RETENTION_MS: u128 = 30_000;

/// How many terminal payloads the ring keeps at most.
const TERMINAL_RING_CAP: usize = 200;

/// One upload still buffering chunks into its local spool file. The spool
/// plus the sidecar meta are the resumable state: both survive a sidecar
/// restart and are re-opened by `open_resume_spool`.
pub(crate) struct UploadState {
    pub(crate) connection_id: String,
    pub(crate) remote_path: String,
    pub(crate) expected_size: u64,
    pub(crate) received: u64,
    pub(crate) local_path: PathBuf,
    pub(crate) file: std::fs::File,
    pub(crate) progress_throttle: super::throttle::ProgressThrottle,
}

/// One upload whose spool is complete and whose bytes are being pushed to
/// the remote in a background task (`finish_upload` spawned it). The shared
/// counters are how the cancel RPC reaches into the running push loop.
pub(crate) struct FinishingUpload {
    pub(crate) connection_id: String,
    pub(crate) remote_path: String,
    pub(crate) size: u64,
    pub(crate) transferred: Arc<AtomicU64>,
    pub(crate) cancelled: Arc<AtomicBool>,
    pub(crate) cancel_reason: Arc<Mutex<Option<String>>>,
}

/// One download being served chunk-by-chunk to the workbench (browser mode:
/// the bytes live on the frontend, there is no local sink). The read handle
/// slot reuses one open SFTP file across chunks so every chunk after the
/// first skips two round trips. Cloned per chunk request (the reference's
/// read-side snapshot) so the network leg runs without holding the
/// registry lock; the registry is re-checked before the progress step.
#[derive(Clone)]
pub(crate) struct DownloadState {
    pub(crate) connection_id: String,
    pub(crate) remote_path: String,
    pub(crate) file_name: String,
    pub(crate) size: u64,
    pub(crate) next_offset: u64,
    pub(crate) read_handle:
        Arc<tokio::sync::Mutex<Option<russh_sftp::client::fs::File>>>,
    pub(crate) progress_throttle: super::throttle::ProgressThrottle,
}

/// The chunked transfer engine: task registries plus the SFTP session
/// source and the event sink. U4 constructs one per plugin
/// (`TransferEngine::new`) and registers it on `Plugin`; every RPC method
/// of the M2 transfer table is a method on this type.
pub(crate) struct TransferEngine {
    pub(crate) sessions: Arc<SessionManager>,
    /// Shared with the `sftp/*` RPC methods (U4 owns one instance on
    /// `Plugin`), so upload pushes and downloads reuse the same
    /// per-connection SFTP session cache instead of opening parallel
    /// channels.
    pub(crate) client: Arc<SftpClient>,
    pub(crate) transfer_dir: PathBuf,
    /// Outbound event sink handed over at construction (U4 wires the real
    /// emitter; tests record through a fake).
    pub(super) events: Arc<dyn TransferEvents>,
    uploads: Mutex<HashMap<String, UploadState>>,
    finishing: Mutex<HashMap<String, FinishingUpload>>,
    downloads: Mutex<HashMap<String, DownloadState>>,
    /// Terminal payloads (completed/failed/cancelled), newest last, so the
    /// completion watchdog can still observe an outcome after the live
    /// registry entries are dropped.
    terminal: Mutex<Vec<(std::time::Instant, String, Value)>>,
}

impl TransferEngine {
    pub(crate) fn new(
        sessions: Arc<SessionManager>,
        client: Arc<SftpClient>,
        transfer_dir: PathBuf,
        events: Arc<dyn TransferEvents>,
    ) -> Self {
        // Mirror the reference constructor: the transfer directory exists
        // before the first task, and the previous lifecycle's orphan temp
        // files are swept at startup.
        let _ = std::fs::create_dir_all(&transfer_dir);
        sweep_stale_transfer_temps(&transfer_dir);
        Self {
            sessions,
            client,
            transfer_dir,
            events,
            uploads: Mutex::new(HashMap::new()),
            finishing: Mutex::new(HashMap::new()),
            downloads: Mutex::new(HashMap::new()),
            terminal: Mutex::new(Vec::new()),
        }
    }

    /// Poison recovery mirrors the SDK's writer-lock policy: the registries
    /// hold no invariant a panic can break (entries are plain state), so a
    /// poisoned lock is recovered instead of leaving a sidecar that answers
    /// nothing. `pub(super)`: the upload/download lanes share the locks.
    pub(super) fn uploads(&self) -> MutexGuard<'_, HashMap<String, UploadState>> {
        self.uploads.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn finishing(&self) -> MutexGuard<'_, HashMap<String, FinishingUpload>> {
        self.finishing.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn downloads(&self) -> MutexGuard<'_, HashMap<String, DownloadState>> {
        self.downloads.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn terminal(&self) -> MutexGuard<'_, Vec<(std::time::Instant, String, Value)>> {
        self.terminal.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Remembers one terminal task payload for the completion watchdog.
    /// Best-effort bookkeeping: the progress event is the primary signal,
    /// so a failure here would only lose the status fallback.
    pub(crate) fn record_terminal(&self, task_id: &str, payload: &Value) {
        let mut terminal = self.terminal();
        let now = std::time::Instant::now();
        terminal.retain(|(at, _, _)| {
            now.duration_since(*at).as_millis() < TERMINAL_RETENTION_MS
        });
        terminal.push((now, task_id.to_string(), payload.clone()));
        if terminal.len() > TERMINAL_RING_CAP {
            let excess = terminal.len() - TERMINAL_RING_CAP;
            terminal.drain(0..excess);
        }
    }

    /// `sftp/transfer/status`: the completion watchdog's poll face. Live
    /// registries win over the terminal ring; an unknown id errors, which
    /// the workbench treats as "not terminal yet, keep waiting".
    pub(crate) fn transfer_status(&self, task_id: &str) -> Result<Value, String> {
        if let Some(upload) = self.uploads().get(task_id) {
            return Ok(upload_progress_payload(
                task_id,
                &upload.connection_id,
                Some(&remote_file_name(&upload.remote_path, "upload")),
                upload.received,
                upload.expected_size,
                UploadPhase::Staging,
                "running",
            ));
        }
        if let Some(upload) = self.finishing().get(task_id) {
            // The cancel flag is visible before the push loop reaches its
            // next chunk boundary, so the watchdog sees the cancellation
            // while the entry still exists.
            let status = if upload.cancelled.load(Ordering::Acquire) {
                "cancelled"
            } else {
                "running"
            };
            return Ok(upload_progress_payload(
                task_id,
                &upload.connection_id,
                Some(&remote_file_name(&upload.remote_path, "upload")),
                upload.transferred.load(Ordering::Acquire),
                upload.size,
                UploadPhase::Uploading,
                status,
            ));
        }
        if let Some(download) = self.downloads().get(task_id) {
            return Ok(download_progress_payload(
                task_id,
                &download.connection_id,
                None,
                download.next_offset,
                download.size,
                "running",
            ));
        }
        if let Some((_, _, task)) = self
            .terminal()
            .iter()
            .rev()
            .find(|(_, id, _)| id == task_id)
        {
            return Ok(task.clone());
        }
        Err("Transfer task was not found".to_string())
    }

    /// `sftp/transfer/cancel`: removes the task from whichever registry
    /// holds it, reclaims its local assets (upload spool + meta), flags a
    /// running push so its loop exits at the next chunk boundary, and
    /// best-effort removes the remote staging file early (the loop would
    /// otherwise keep it alive for up to one chunk period after the RPC
    /// returned — the #60 race the reference closes). Never touches a
    /// `.backup`: a cancel can race the commit chain's
    /// target→backup→target round trip, and deleting the backup would break
    /// its rollback.
    pub(crate) async fn cancel_transfer(
        &self,
        task_id: &str,
        reason: Option<&str>,
    ) -> Result<Value, String> {
        let upload = self.uploads().remove(task_id);
        let download = self.downloads().remove(task_id);
        let finishing = self.finishing().get_mut(task_id).map(|upload| {
            upload.cancelled.store(true, Ordering::Release);
            if let Ok(mut slot) = upload.cancel_reason.lock() {
                if slot.is_none() {
                    *slot = reason.map(str::to_string);
                }
            }
            let mut task = upload_progress_payload(
                task_id,
                &upload.connection_id,
                Some(&remote_file_name(&upload.remote_path, "upload")),
                upload.transferred.load(Ordering::Acquire),
                upload.size,
                UploadPhase::Uploading,
                "cancelled",
            );
            task["error"] = json!(upload_cancel_error(reason));
            (
                task,
                upload.connection_id.clone(),
                upload.remote_path.clone(),
            )
        });
        if let Some(upload) = upload.as_ref() {
            let _ = std::fs::remove_file(&upload.local_path);
            remove_upload_meta(&self.transfer_dir, task_id);
        }
        if upload.is_none() && download.is_none() && finishing.is_none() {
            return Err("Transfer task was not found".to_string());
        }
        if let Some((_, connection_id, remote_path)) = finishing.as_ref() {
            if let Ok((temporary, _backup)) = remote_transfer_paths(remote_path, task_id) {
                match self.client.session(&self.sessions, connection_id).await {
                    Ok(session) => {
                        if let Err(error) =
                            session.sftp.lock().await.remove_file(temporary).await
                        {
                            eprintln!(
                                "[sftp] cancel cleanup: remote temp not removed: {error}"
                            );
                        }
                    }
                    Err(error) => {
                        eprintln!("[sftp] cancel cleanup: session unavailable: {error}")
                    }
                }
            }
        }
        let finishing = finishing.map(|(task, _, _)| task);
        let task = upload
            .as_ref()
            .map(|upload| {
                let mut task = upload_progress_payload(
                    task_id,
                    &upload.connection_id,
                    Some(&remote_file_name(&upload.remote_path, "upload")),
                    upload.received,
                    upload.expected_size,
                    UploadPhase::Staging,
                    "cancelled",
                );
                task["error"] = json!(upload_cancel_error(reason));
                task
            })
            .or_else(|| {
                download.as_ref().map(|download| {
                    download_progress_payload(
                        task_id,
                        &download.connection_id,
                        Some(&download.file_name),
                        download.next_offset,
                        download.size,
                        "cancelled",
                    )
                })
            })
            .or(finishing)
            .expect("a transfer was present");
        eprintln!(
            "[sftp] transfer {task_id} cancelled (reason={})",
            reason.unwrap_or("unspecified")
        );
        self.record_terminal(task_id, &task);
        self.events
            .event("sftp/transfer/progress", task)
            .map_err(|error| format!("Failed to emit cancel event: {error}"))?;
        Ok(json!({ "success": true }))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::test_support::{test_engine, TestEngine};
    use super::*;

    #[test]
    fn terminal_ring_answers_status_and_caps_at_two_hundred_entries() {
        let TestEngine { engine, .. } = &test_engine();
        for index in 0..250 {
            engine.record_terminal(
                &format!("task-{index}"),
                &json!({ "taskId": format!("task-{index}"), "status": "completed" }),
            );
        }
        // The ring keeps the newest TERMINAL_RING_CAP entries; older ids
        // fall off the front.
        assert!(engine.transfer_status("task-249").is_ok());
        assert!(engine.transfer_status("task-60").is_ok());
        assert!(engine.transfer_status("task-0").is_err());
        let status = engine.transfer_status("task-249").expect("newest kept");
        assert_eq!(status["status"], "completed");
    }

    #[test]
    fn status_prefers_live_registries_over_the_terminal_ring() {
        let TestEngine { engine, .. } = &test_engine();
        engine.record_terminal("t-live", &json!({ "taskId": "t-live", "status": "completed" }));
        // A live download entry must shadow the stale terminal record.
        engine.downloads().insert(
            "t-live".to_string(),
            DownloadState {
                connection_id: "conn-1".to_string(),
                remote_path: "/remote/a.bin".to_string(),
                file_name: "a.bin".to_string(),
                size: 16,
                next_offset: 8,
                read_handle: Arc::new(tokio::sync::Mutex::new(None)),
                progress_throttle: super::super::throttle::ProgressThrottle::default(),
            },
        );
        let status = engine.transfer_status("t-live").expect("live wins");
        assert_eq!(status["status"], "running");
        assert_eq!(status["transferred"], 8);
    }

    #[tokio::test]
    async fn cancel_of_an_unknown_task_is_an_error() {
        let TestEngine { engine, .. } = &test_engine();
        let error = engine
            .cancel_transfer("no-such", Some("user"))
            .await
            .expect_err("unknown task must be refused");
        assert_eq!(error, "Transfer task was not found");
    }
}
