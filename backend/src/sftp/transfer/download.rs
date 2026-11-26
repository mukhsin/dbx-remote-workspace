// Download pull lane, extracted from jinpy666/dbx-plugin-ssh backend/src/
// ssh.rs (MIT, Copyright (c) 2026 jinpy.he): start_download (ssh.rs:8565,
// plain lane), download_chunk with its offset continuity guard, throttled
// progress and binary data frames (ssh.rs:10185-10396), the reusable read
// handle with channel-error invalidation (read_highlevel_chunk
// ssh.rs:10463-10510) and complete_download (ssh.rs:10701-10837). Modified
// from original: the gzip/lzpack prep lane, the multistream read-ahead
// window, the single-step prefetch, the rate limiter, the latin-1 raw byte
// lane, the tree flavor and the local-sink (`saveToLocal`) staging are cut
// with those lanes — this milestone's download is browser-mode only, so the
// chunk bytes go straight to the frontend and `sftp/download/finish` is a
// completeness check plus terminal event.

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};
use uuid::Uuid;

use crate::security::path_validation::normalize_remote_path;
use crate::sftp::client::{is_channel_level_sftp_error, sftp_error};

use super::events::{download_progress_payload, remote_file_name};
use super::registry::{DownloadState, TransferEngine};
use super::throttle::ProgressThrottle;
use super::{ensure_transfer_size, TRANSFER_CHUNK_SIZE, TRANSFER_PROGRESS_EVENT};

impl TransferEngine {
    /// `sftp/download/start`: stats the remote file, validates the size and
    /// resume offset, and registers the task. One stat round trip; the
    /// chunk reads reuse one open file handle.
    pub(crate) async fn start_download(
        &self,
        connection_id: &str,
        remote_path: &str,
        offset: u64,
    ) -> Result<Value, String> {
        let remote_path = normalize_remote_path(remote_path)?;
        let session = self.client.session(&self.sessions, connection_id).await?;
        let size = session
            .sftp
            .lock()
            .await
            .metadata(remote_path.clone())
            .await
            .map_err(sftp_error)?
            .size
            .unwrap_or(0);
        drop(session);
        ensure_transfer_size(size)?;
        // Resume support: the caller already holds the first `offset` bytes
        // locally and re-attaches mid-stream. Size-only identity check (a
        // changed file with the same size would splice mismatched content);
        // documented as best-effort, exactly as in the reference.
        if offset > size {
            return Err(format!(
                "Resume offset {offset} is beyond the remote file size {size}"
            ));
        }
        let file_name = remote_file_name(&remote_path, "download");
        let task_id = Uuid::new_v4().to_string();
        self.downloads().insert(
            task_id.clone(),
            DownloadState {
                connection_id: connection_id.to_string(),
                remote_path,
                file_name: file_name.clone(),
                size,
                next_offset: offset,
                read_handle: Arc::new(tokio::sync::Mutex::new(None)),
                progress_throttle: ProgressThrottle::default(),
            },
        );
        self.events
            .event(
                TRANSFER_PROGRESS_EVENT,
                download_progress_payload(
                    &task_id,
                    connection_id,
                    Some(&file_name),
                    offset,
                    size,
                    if offset > 0 { "running" } else { "queued" },
                ),
            )
            .map_err(|error| format!("Failed to emit download start: {error}"))?;
        Ok(json!({
            "taskId": task_id,
            "fileName": file_name,
            "size": size,
            "chunkSize": TRANSFER_CHUNK_SIZE,
            "resumeOffset": offset,
        }))
    }

    /// `sftp/download/next`: serves one chunk. The answer is the JSON
    /// envelope plus a binary event `sftp/download/<taskId>` carrying
    /// `[offset BE | data]` — the frontend assembles the file from those
    /// frames, ordered by the SDK's per-channel lane.
    pub(crate) async fn next_chunk(&self, task_id: &str, offset: u64) -> Result<Value, String> {
        let download = {
            self.downloads()
                .get(task_id)
                .cloned()
                .ok_or("Download task was not found")?
        };
        if offset != download.next_offset {
            // Offset mismatch (resume skip / out-of-order retry): the chunk
            // is refused so stale bytes can never cross a resume jump.
            return Err(format!(
                "Download offset mismatch: expected {}, received {offset}",
                download.next_offset
            ));
        }
        let remaining = download.size.saturating_sub(offset);
        let requested = remaining.min(TRANSFER_CHUNK_SIZE as u64) as usize;
        let chunk = self
            .read_download_chunk(&download, offset, requested)
            .await?;
        let length = chunk.len();
        let next_offset = offset.saturating_add(length as u64);
        let mut payload = Vec::with_capacity(8 + length);
        payload.extend_from_slice(&offset.to_be_bytes());
        payload.extend_from_slice(&chunk);
        self.events
            .binary(&format!("sftp/download/{task_id}"), &payload)
            .map_err(|error| format!("Failed to emit download chunk: {error}"))?;
        // Progress throttle: the final chunk always emits; the registry
        // re-check catches a task that changed while the chunk was in
        // flight (cancel/finish removing or rewinding it).
        let emit_progress = {
            let mut downloads = self.downloads();
            let current = downloads
                .get_mut(task_id)
                .ok_or("Download task was not found")?;
            if current.next_offset != offset {
                return Err("Download task changed while a chunk was in flight".to_string());
            }
            current.next_offset = next_offset;
            current
                .progress_throttle
                .should_emit(download.size > 0 && next_offset >= download.size)
        };
        if emit_progress {
            self.events
                .event(
                    TRANSFER_PROGRESS_EVENT,
                    download_progress_payload(
                        task_id,
                        &download.connection_id,
                        None,
                        next_offset,
                        download.size,
                        "running",
                    ),
                )
                .map_err(|error| format!("Failed to emit download progress: {error}"))?;
        }
        Ok(json!({
            "taskId": task_id,
            "offset": offset,
            "length": length,
            "eof": next_offset >= download.size,
            "fileName": download.file_name,
        }))
    }

    /// One chunk read with handle reuse: the first chunk opens the remote
    /// file and the slot keeps the handle so later chunks skip the OPEN and
    /// CLOSE round trips. A failed read drops the handle (next chunk
    /// rebuilds it lazily); a channel-level error additionally invalidates
    /// the SFTP client cache, because reusing a dead channel would fail
    /// every later SFTP call on the connection.
    async fn read_download_chunk(
        &self,
        download: &DownloadState,
        offset: u64,
        requested: usize,
    ) -> Result<Vec<u8>, String> {
        let read_result: Result<Vec<u8>, String> = async {
            let session = self
                .client
                .session(&self.sessions, &download.connection_id)
                .await?;
            let mut handle_slot = download.read_handle.lock().await;
            if handle_slot.is_none() {
                let opened = session
                    .sftp
                    .lock()
                    .await
                    .open(download.remote_path.clone())
                    .await
                    .map_err(sftp_error)?;
                *handle_slot = Some(opened);
            }
            let source = handle_slot.as_mut().expect("handle just ensured");
            source
                .seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|error| format!("SFTP download seek failed: {error}"))?;
            let mut chunk = vec![0_u8; requested];
            let length = source
                .read(&mut chunk)
                .await
                .map_err(|error| format!("SFTP download failed: {error}"))?;
            chunk.truncate(length);
            Ok(chunk)
        }
        .await;
        match read_result {
            Ok(chunk) => Ok(chunk),
            Err(error) => {
                *download.read_handle.lock().await = None;
                if is_channel_level_sftp_error(&error) {
                    self.client.invalidate(&download.connection_id).await;
                }
                Err(error)
            }
        }
    }

    /// `sftp/download/finish`: the task must be fully drained — an
    /// incomplete download is an error and stays failed (browser mode has
    /// nothing to finalize locally; the workbench holds the bytes).
    pub(crate) async fn complete_download(&self, task_id: &str) -> Result<Value, String> {
        let download = self
            .downloads()
            .remove(task_id)
            .ok_or("Download task was not found")?;
        if download.next_offset < download.size {
            let error = format!(
                "Download is incomplete: received {} of {} bytes",
                download.next_offset, download.size
            );
            // The task dies here without reaching the completed path, so
            // the failure is recorded explicitly (the watchdog's terminal
            // row).
            let mut failed = download_progress_payload(
                task_id,
                &download.connection_id,
                Some(&download.file_name),
                download.next_offset,
                download.size,
                "failed",
            );
            failed["error"] = json!(error);
            self.record_terminal(task_id, &failed);
            return Err(error);
        }
        let task = download_progress_payload(
            task_id,
            &download.connection_id,
            Some(&download.file_name),
            download.size,
            download.size,
            "completed",
        );
        self.record_terminal(task_id, &task);
        self.events
            .event(TRANSFER_PROGRESS_EVENT, task)
            .map_err(|error| format!("Failed to emit download completion: {error}"))?;
        Ok(json!({ "success": true, "taskId": task_id }))
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::{test_engine, TestEngine};
    use super::*;

    fn download_state(size: u64, next_offset: u64) -> DownloadState {
        DownloadState {
            connection_id: "conn-1".to_string(),
            remote_path: "/remote/file.bin".to_string(),
            file_name: "file.bin".to_string(),
            size,
            next_offset,
            read_handle: Arc::new(tokio::sync::Mutex::new(None)),
            progress_throttle: ProgressThrottle::default(),
        }
    }

    #[tokio::test]
    async fn next_rejects_unknown_tasks_and_offset_skips() {
        let TestEngine { engine, .. } = &test_engine();
        let error = engine
            .next_chunk("no-such", 0)
            .await
            .expect_err("unknown task");
        assert_eq!(error, "Download task was not found");
        engine
            .downloads()
            .insert("t-1".to_string(), download_state(16, 8));
        let error = engine
            .next_chunk("t-1", 0)
            .await
            .expect_err("rewind refused before any IO");
        assert!(error.contains("expected 8, received 0"), "{error}");
        let error = engine
            .next_chunk("t-1", 12)
            .await
            .expect_err("gap refused before any IO");
        assert!(error.contains("expected 8, received 12"), "{error}");
    }

    #[tokio::test]
    async fn complete_requires_the_full_stream_and_records_terminal() {
        let TestEngine { engine, events, .. } = test_engine();
        engine
            .downloads()
            .insert("t-half".to_string(), download_state(16, 8));
        let error = engine
            .complete_download("t-half")
            .await
            .expect_err("incomplete finish");
        assert_eq!(error, "Download is incomplete: received 8 of 16 bytes");
        assert!(
            engine.downloads().get("t-half").is_none(),
            "task left the registry"
        );
        let status = engine.transfer_status("t-half").expect("terminal row");
        assert_eq!(status["status"], "failed");
        assert_eq!(status["error"], error);

        engine
            .downloads()
            .insert("t-full".to_string(), download_state(16, 16));
        let finished = engine
            .complete_download("t-full")
            .await
            .expect("full finish");
        assert_eq!(finished["success"], true);
        assert_eq!(finished["taskId"], "t-full");
        let status = engine.transfer_status("t-full").expect("terminal row");
        assert_eq!(status["status"], "completed");
        assert_eq!(status["transferred"], 16);
        assert_eq!(status["fileName"], "file.bin");
        assert!(
            events
                .progress()
                .iter()
                .any(|event| event["taskId"] == "t-full" && event["status"] == "completed"),
            "completion event emitted"
        );
    }

    #[tokio::test]
    async fn cancel_of_a_download_reports_cancelled_with_progress() {
        let TestEngine { engine, events, .. } = test_engine();
        engine
            .downloads()
            .insert("t-dl".to_string(), download_state(16, 8));
        let cancelled = engine
            .cancel_transfer("t-dl", Some("ack-timeout"))
            .await
            .expect("cancel");
        assert_eq!(cancelled["success"], true);
        assert!(
            engine.downloads().get("t-dl").is_none(),
            "task left the registry"
        );
        let status = engine.transfer_status("t-dl").expect("terminal row");
        assert_eq!(status["status"], "cancelled");
        assert_eq!(status["transferred"], 8);
        assert_eq!(status["fileName"], "file.bin");
        assert!(
            events
                .progress()
                .iter()
                .any(|event| event["taskId"] == "t-dl" && event["status"] == "cancelled"),
            "cancel emits its event"
        );
    }
}
